import { describe, expect, it } from 'vitest';
import * as fflate from 'fflate';
import * as zarr from 'zarrita';
import {
  LocalZarrStore,
  registerZarrCodecs,
} from '../../src/adapters/ome-zarr/localStore';
import {
  OmeZarrAdapter,
  OmeZarrSlideSource,
} from '../../src/adapters/ome-zarr/OmeZarrSlideSource';
import { createVirtualDirectoryFromFiles, createVirtualFile } from '../../src/core/vfs';
import type { DatasetEntry } from '../../src/core/types';
import {
  buildCompressedOmeZarrDirectory,
  buildOmeZarrV04Directory,
  buildOmeZarrV05Directory,
  buildRgbOmeZarrWithOmeroDirectory,
} from '../helpers/zarrDicomBuilder';

describe('LocalZarrStore & registerZarrCodecs', () => {
  it('reads relative keys cleanly and returns undefined for missing keys', async () => {
    const dir = buildOmeZarrV04Directory();
    const store = new LocalZarrStore(dir);

    const zattrs = await store.get('/.zattrs');
    expect(zattrs).toBeInstanceOf(Uint8Array);
    expect(JSON.parse(new TextDecoder().decode(zattrs))).toHaveProperty('multiscales');

    const missing = await store.get('/does/not/exist');
    expect(missing).toBeUndefined();
  });

  it('registers gzip codec and decodes compressed chunks offline', async () => {
    registerZarrCodecs();
    const gzipEntry = zarr.registry.get('numcodecs.gzip');
    expect(gzipEntry).toBeDefined();
    const zstdEntry = zarr.registry.get('zstd');
    expect(zstdEntry).toBeDefined();
    const bloscEntry = zarr.registry.get('blosc');
    expect(bloscEntry).toBeDefined();

    const raw = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const compressed = fflate.gzipSync(raw);
    const GzipCodec = await gzipEntry!();
    const codec = GzipCodec.fromConfig({ level: 1 }, {
      dataType: 'uint8',
      shape: [8],
      codecs: [],
      fillValue: 0,
    });
    const decoded = await codec.decode(compressed);
    expect(new Uint8Array(decoded)).toEqual(raw);
  });
});

describe('OmeZarrAdapter', () => {
  it('opens OME-NGFF v0.4 TCZYX uint16 store, parses omero & MPP, reads clamped tiles and histogram', async () => {
    const dir = buildOmeZarrV04Directory();
    const entry: DatasetEntry = {
      id: 'zarr-v04',
      label: 'sample.ome.zarr',
      kind: 'ome-zarr',
      files: await dir.listFiles(),
      directory: dir,
      priority: 90,
    };

    expect(OmeZarrAdapter.engine).toBe('ome-zarr');
    expect(OmeZarrAdapter.priority).toBe(90);
    expect(await OmeZarrAdapter.canOpen(entry)).toBe(true);

    const source = await OmeZarrAdapter.open(entry);
    expect(source).toBeInstanceOf(OmeZarrSlideSource);
    expect(source.metadata.width).toBe(20);
    expect(source.metadata.height).toBe(16);
    expect(source.metadata.sizeZ).toBe(2);
    expect(source.metadata.sizeT).toBe(1);
    expect(source.metadata.dtype).toBe('uint16');
    expect(source.metadata.renderMode).toBe('fluorescence');
    expect(source.metadata.mppX).toBeCloseTo(0.25, 5);
    expect(source.metadata.mppY).toBeCloseTo(0.25, 5);
    expect(source.metadata.levels).toHaveLength(2);
    expect(source.metadata.channels.map((c) => c.name)).toEqual(['DAPI', 'FITC', 'Cy5']);
    expect(source.metadata.channels[0].defaultColor).toEqual([59, 130, 246]);
    expect(source.metadata.channels[0].defaultRange).toEqual([100, 2500]);

    // Tile (level 0, col 1, row 1, channel 2, z 1) -> x in [10, 20), y in [8, 16)
    const tile = await source.getTile({ level: 0, col: 1, row: 1, channel: 2, z: 1, t: 0 });
    expect(tile.width).toBe(10);
    expect(tile.height).toBe(8);
    expect(tile.channels).toBe(1);
    expect(tile.dtype).toBe('uint16');
    const data = tile.data as Uint16Array;
    // Pixel (0, 0) in tile -> global (x=10, y=8), level=0, t=0, c=2, z=1
    expect(data[0]).toBe(0 * 10000 + 0 * 5000 + 2 * 1000 + 1 * 200 + 8 * 5 + 10);
    // Pixel (9, 7) in tile -> global (x=19, y=15)
    expect(data[7 * 10 + 9]).toBe(0 * 10000 + 0 * 5000 + 2 * 1000 + 1 * 200 + 15 * 5 + 19);

    const hist = await source.sampleChannelHistogram!(1, 0);
    expect(hist.bins).toBeInstanceOf(Uint32Array);
    expect(hist.bins.length).toBe(256);
    expect(hist.min).toBeLessThan(hist.max);
    expect(hist.p01).toBeGreaterThanOrEqual(hist.min);
    expect(hist.p998).toBeLessThanOrEqual(hist.max);

    const thumb = await source.getThumbnail(16);
    expect(thumb).not.toBeNull();

    await source.close();
  });

  it('opens bioformats2raw nested OME-NGFF v0.4 store under 0/', async () => {
    const dir = buildOmeZarrV04Directory({
      rootName: 'bf2raw.zarr',
      nestedSeries: '0',
    });
    const entry: DatasetEntry = {
      id: 'bf2raw',
      label: 'bf2raw.zarr',
      kind: 'ome-zarr',
      files: await dir.listFiles(),
      directory: dir,
      priority: 90,
    };

    expect(await OmeZarrAdapter.canOpen(entry)).toBe(true);
    const source = await OmeZarrAdapter.open(entry);
    expect(source.metadata.width).toBe(20);
    expect(source.metadata.height).toBe(16);
    const tile = await source.getTile({ level: 1, col: 0, row: 0, channel: 1, z: 0, t: 0 });
    expect((tile.data as Uint16Array)[0]).toBe(1 * 10000 + 1 * 1000);
    await source.close();
  });

  it('opens OME-NGFF v0.5 Zarr v3 store (zarr.json attributes.ome.multiscales)', async () => {
    const dir = buildOmeZarrV05Directory();
    const entry: DatasetEntry = {
      id: 'zarr-v05',
      label: 'v05.ome.zarr',
      kind: 'ome-zarr',
      files: await dir.listFiles(),
      directory: dir,
      priority: 90,
    };

    expect(await OmeZarrAdapter.canOpen(entry)).toBe(true);
    const source = await OmeZarrAdapter.open(entry);
    expect(source.metadata.width).toBe(8);
    expect(source.metadata.height).toBe(8);
    expect(source.metadata.dtype).toBe('uint8');
    // 500 nm -> 0.5 um
    expect(source.metadata.mppX).toBeCloseTo(0.5, 5);
    expect(source.metadata.mppY).toBeCloseTo(0.5, 5);
    expect(source.metadata.channels.map((c) => c.name)).toEqual(['Nuclei', 'Membrane']);

    const tile = await source.getTile({ level: 0, col: 0, row: 0, channel: 1 });
    expect((tile.data as Uint8Array)[0]).toBe(100);
    expect((tile.data as Uint8Array)[5]).toBe(105);
    await source.close();
  });

  it('round-trips gzip-compressed OME-Zarr chunks and composites multi-tile getThumbnail()', async () => {
    const dir = await buildCompressedOmeZarrDirectory({
      rootName: 'gzip.ome.zarr',
      compressor: { id: 'gzip', level: 1 },
      compressChunk: (raw) => fflate.gzipSync(raw),
    });
    const entry: DatasetEntry = {
      id: 'zarr-gzip',
      label: 'gzip.ome.zarr',
      kind: 'ome-zarr',
      files: await dir.listFiles(),
      directory: dir,
      priority: 90,
    };

    const source = await OmeZarrAdapter.open(entry);
    const tile11 = await source.getTile({ level: 0, col: 1, row: 1, channel: 0 });
    expect((tile11.data as Uint16Array)[0]).toBe(8 * 5 + 8);
    expect((tile11.data as Uint16Array)[7 * 8 + 7]).toBe(15 * 5 + 15);

    // Multi-tile lowest level thumbnail must cover full 16x16 extent, not just tile (0,0)
    const thumb = await source.getThumbnail(16);
    expect(thumb).not.toBeNull();
    expect(thumb!.width).toBe(16);
    expect(thumb!.height).toBe(16);
    const thumbTile = thumb as import('../../src/core/types').DecodedTile;
    const thumbData = thumbTile.data as Uint16Array;
    expect(thumbData[15 * 16 + 15]).toBe(15 * 5 + 15);
    await source.close();
  });

  it('round-trips zstd-compressed OME-Zarr chunks via fzstd through OmeZarrAdapter.open()', async () => {
    const Zstd = (await import('numcodecs/zstd')).default;
    const encoder = Zstd.fromConfig({ id: 'zstd', level: 1 });
    const dir = await buildCompressedOmeZarrDirectory({
      rootName: 'zstd.ome.zarr',
      compressor: { id: 'zstd', level: 1 },
      compressChunk: (raw) => encoder.encode(raw),
    });
    const entry: DatasetEntry = {
      id: 'zarr-zstd',
      label: 'zstd.ome.zarr',
      kind: 'ome-zarr',
      files: await dir.listFiles(),
      directory: dir,
      priority: 90,
    };

    const source = await OmeZarrAdapter.open(entry);
    const tile10 = await source.getTile({ level: 0, col: 1, row: 0, channel: 0 });
    expect((tile10.data as Uint16Array)[0]).toBe(0 * 5 + 8);
    expect((tile10.data as Uint16Array)[3 * 8 + 4]).toBe(3 * 5 + 12);
    await source.close();
  });

  it('round-trips blosc-compressed OME-Zarr chunks via targeted numcodecs/blosc through OmeZarrAdapter.open()', async () => {
    const Blosc = (await import('numcodecs/blosc')).default;
    const encoder = Blosc.fromConfig({ id: 'blosc', cname: 'lz4', clevel: 1, shuffle: 1 });
    const dir = await buildCompressedOmeZarrDirectory({
      rootName: 'blosc.ome.zarr',
      compressor: { id: 'blosc', cname: 'lz4', clevel: 1, shuffle: 1 },
      compressChunk: (raw) => encoder.encode(raw),
    });
    const entry: DatasetEntry = {
      id: 'zarr-blosc',
      label: 'blosc.ome.zarr',
      kind: 'ome-zarr',
      files: await dir.listFiles(),
      directory: dir,
      priority: 90,
    };

    const source = await OmeZarrAdapter.open(entry);
    const tile01 = await source.getTile({ level: 0, col: 0, row: 1, channel: 0 });
    expect((tile01.data as Uint16Array)[0]).toBe(8 * 5 + 0);
    expect((tile01.data as Uint16Array)[7 * 8 + 7]).toBe(15 * 5 + 7);
    await source.close();
  });

  it('classifies RGB uint8 OME-Zarr with omero metadata as brightfield for color rdefs or RGB labels', async () => {
    const dirColor = buildRgbOmeZarrWithOmeroDirectory({
      rootName: 'he-color.ome.zarr',
      labels: ['Stain 1', 'Stain 2', 'Stain 3'],
      rdefsModel: 'color',
    });
    const sColor = await OmeZarrAdapter.open({
      id: 'he-color',
      label: 'he-color.ome.zarr',
      kind: 'ome-zarr',
      files: await dirColor.listFiles(),
      directory: dirColor,
      priority: 90,
    });
    expect(sColor.metadata.renderMode).toBe('brightfield');
    const rgbTile = await sColor.getTile({ level: 0, col: 0, row: 0 });
    expect(rgbTile.channels).toBe(3);
    expect(Array.from((rgbTile.data as Uint8Array).slice(0, 3))).toEqual([220, 150, 190]);
    await sColor.close();

    const dirLabels = buildRgbOmeZarrWithOmeroDirectory({
      rootName: 'he-rgb.ome.zarr',
      labels: ['Red', 'Green', 'Blue'],
    });
    const sLabels = await OmeZarrAdapter.open({
      id: 'he-rgb',
      label: 'he-rgb.ome.zarr',
      kind: 'ome-zarr',
      files: await dirLabels.listFiles(),
      directory: dirLabels,
      priority: 90,
    });
    expect(sLabels.metadata.renderMode).toBe('brightfield');
    await sLabels.close();

    const dirFluo = buildRgbOmeZarrWithOmeroDirectory({
      rootName: 'fluo-3ch.ome.zarr',
      labels: ['DAPI', 'FITC', 'Cy5'],
    });
    const sFluo = await OmeZarrAdapter.open({
      id: 'fluo-3ch',
      label: 'fluo-3ch.ome.zarr',
      kind: 'ome-zarr',
      files: await dirFluo.listFiles(),
      directory: dirFluo,
      priority: 90,
    });
    expect(sFluo.metadata.renderMode).toBe('fluorescence');
    await sFluo.close();
  });

  it('returns false in canOpen for unrelated directory', async () => {
    const dummy = createVirtualFile(new File([new Uint8Array([1, 2, 3])], 'notes.txt'), 'dir/notes.txt');
    const dir = createVirtualDirectoryFromFiles('dir', [dummy]);
    const entry: DatasetEntry = {
      id: 'non-zarr',
      label: 'dir',
      kind: 'single-slide',
      files: [dummy],
      directory: dir,
      priority: 10,
    };
    expect(await OmeZarrAdapter.canOpen(entry)).toBe(false);
  });
});
