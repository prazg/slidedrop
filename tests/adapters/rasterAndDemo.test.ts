import { describe, expect, it, vi } from 'vitest';
import {
  StandardRasterAdapter,
  StandardRasterSlideSource,
  createStandardRasterAdapter,
  type RasterDecoderFn,
} from '../../src/adapters/raster/StandardRasterSlideSource';
import { createSyntheticDemoSource } from '../../src/adapters/synthetic/SyntheticDemoSlideSource';
import { createVirtualFile } from '../../src/core/vfs';
import type { DatasetEntry } from '../../src/core/types';

describe('StandardRasterAdapter', () => {
  it('exposes expected metadata and rejects non-raster files', async () => {
    expect(StandardRasterAdapter.engine).toBe('raster');
    expect(StandardRasterAdapter.priority).toBe(20);

    const tif = createVirtualFile(new File([new Uint8Array([1, 2])], 'slide.ome.tif'), 'slide.ome.tif');
    expect(
      await StandardRasterAdapter.canOpen({
        id: 't',
        label: 'slide.ome.tif',
        kind: 'single-slide',
        primaryFile: tif,
        files: [tif],
        priority: 10,
      })
    ).toBe(false);
  });

  it('builds a tiled 256x256 mipmap pyramid with injected decoder and reads extraMetadata calibration', async () => {
    const width = 600;
    const height = 400;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const ptr = (y * width + x) * 4;
        rgba[ptr] = x & 0xff;
        rgba[ptr + 1] = y & 0xff;
        rgba[ptr + 2] = 128;
        rgba[ptr + 3] = 255;
      }
    }

    const decoder = vi.fn<RasterDecoderFn>(async () => ({ width, height, rgba }));
    const adapter = createStandardRasterAdapter(decoder);

    const png = createVirtualFile(
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'tissue_hires_image.png'),
      'visium/spatial/tissue_hires_image.png'
    );
    const entry: DatasetEntry = {
      id: 'visium-img',
      label: 'tissue_hires_image.png',
      kind: 'visium-run',
      primaryFile: png,
      files: [png],
      extraMetadata: { mppX: '1.75', mppY: '1.75', calibrationSource: 'Visium scalefactors' },
      priority: 20,
    };

    expect(await adapter.canOpen(entry)).toBe(true);
    const source = await adapter.open(entry);
    expect(source).toBeInstanceOf(StandardRasterSlideSource);
    expect(decoder).toHaveBeenCalledTimes(1);
    expect(source.metadata.width).toBe(600);
    expect(source.metadata.height).toBe(400);
    expect(source.metadata.mppX).toBeCloseTo(1.75, 5);
    expect(source.metadata.mppY).toBeCloseTo(1.75, 5);
    expect(source.metadata.calibrationSource).toBe('Visium scalefactors');
    expect(source.metadata.levels.length).toBeGreaterThanOrEqual(2);
    expect(source.metadata.levels[0].tileWidth).toBe(256);
    expect(source.metadata.levels[0].cols).toBe(3);
    expect(source.metadata.levels[0].rows).toBe(2);

    // Edge tile (col=2, row=1) -> width = 600 - 512 = 88, height = 400 - 256 = 144
    const edgeTile = await source.getTile({ level: 0, col: 2, row: 1 });
    expect(edgeTile.width).toBe(88);
    expect(edgeTile.height).toBe(144);
    expect(edgeTile.channels).toBe(4);
    expect(edgeTile.dtype).toBe('uint8');
    const ed = edgeTile.data as Uint8Array;
    expect(ed[0]).toBe(512 & 0xff); // x=512
    expect(ed[1]).toBe(256 & 0xff); // y=256
    expect(ed[2]).toBe(128);
    expect(ed[3]).toBe(255);

    const coarse = await source.getTile({ level: source.metadata.levels.length - 1, col: 0, row: 0 });
    expect(coarse.width).toBeLessThanOrEqual(256);
    expect(coarse.height).toBeLessThanOrEqual(256);

    const thumb = await source.getThumbnail(128);
    expect(thumb).not.toBeNull();

    await source.close();
  });
});

describe('createSyntheticDemoSource', () => {
  it('generates he-wsi virtual brightfield 16384x16384 pyramid with macro and realistic H&E pixels', async () => {
    const source = createSyntheticDemoSource('he-wsi');
    expect(source.engine).toBe('synthetic');
    expect(source.metadata.width).toBe(16384);
    expect(source.metadata.height).toBe(16384);
    expect(source.metadata.levels).toHaveLength(7); // levels 0..6
    expect(source.metadata.renderMode).toBe('brightfield');
    expect(source.metadata.dtype).toBe('uint8');
    expect(source.metadata.mppX).toBe(0.25);
    expect(source.metadata.mppY).toBe(0.25);
    expect(source.metadata.calibrationSource).toBe('Synthetic Calibration');
    expect(source.metadata.associatedImages.map((a) => a.name)).toContain('macro');

    // Center tile at high res should show non-uniform pink stroma / purple nuclei colors
    const centerTile = await source.getTile({ level: 0, col: 32, row: 32 });
    expect(centerTile.width).toBe(256);
    expect(centerTile.height).toBe(256);
    expect(centerTile.channels).toBe(4);
    expect(centerTile.dtype).toBe('uint8');
    const data = centerTile.data as Uint8Array;
    const uniqueLuma = new Set<number>();
    for (let i = 0; i < data.length; i += 4) {
      uniqueLuma.add(data[i] + data[i + 1] + data[i + 2]);
    }
    expect(uniqueLuma.size).toBeGreaterThan(20);

    // Deterministic across repeated reads
    const centerTileAgain = await source.getTile({ level: 0, col: 32, row: 32 });
    expect(centerTileAgain.data).toEqual(centerTile.data);

    const thumb = await source.getThumbnail(256);
    expect(thumb).not.toBeNull();
    expect(source.getAssociatedImage).toBeDefined();
    // In jsdom without createImageBitmap, getAssociatedImage returns null cleanly
    const assoc = await source.getAssociatedImage!('macro');
    expect(assoc).toBeNull();

    await source.close();
  });

  it('generates xenium-4ch 16384x16384 uint16 Z-stack fluorescence pyramid with focus peak at z=2 and realistic histograms', async () => {
    const source = createSyntheticDemoSource('xenium-4ch');
    expect(source.engine).toBe('synthetic');
    expect(source.metadata.width).toBe(16384);
    expect(source.metadata.height).toBe(16384);
    expect(source.metadata.sizeZ).toBe(5);
    expect(source.metadata.renderMode).toBe('fluorescence');
    expect(source.metadata.dtype).toBe('uint16');
    expect(source.metadata.mppX).toBe(0.2125);
    expect(source.metadata.mppY).toBe(0.2125);
    expect(source.metadata.channels).toHaveLength(4);
    expect(source.metadata.channels[0].name).toBe('DAPI');
    expect(source.metadata.channels[0].defaultColor).toEqual([59, 130, 246]);
    expect(source.metadata.channels[1].name).toBe('Boundary (ATP1A1/CD45/E-Cad)');
    expect(source.metadata.channels[2].name).toBe('Interior RNA (18S)');
    expect(source.metadata.channels[3].name).toBe('Interior Protein (αSMA/Vim)');

    // Focus check: DAPI (ch 0) at z=2 should have higher peak/contrast than z=0
    const dapiFocus = await source.getTile({ level: 0, col: 32, row: 32, channel: 0, z: 2 });
    const dapiDefocus = await source.getTile({ level: 0, col: 32, row: 32, channel: 0, z: 0 });
    expect(dapiFocus.dtype).toBe('uint16');
    expect(dapiFocus.channels).toBe(1);
    const maxFocus = Math.max(...(dapiFocus.data as Uint16Array));
    const maxDefocus = Math.max(...(dapiDefocus.data as Uint16Array));
    expect(maxFocus).toBeGreaterThan(maxDefocus);

    // Other channels should also have non-trivial signal
    for (const ch of [1, 2, 3]) {
      const t = await source.getTile({ level: 0, col: 32, row: 32, channel: ch, z: 2 });
      const arr = t.data as Uint16Array;
      const min = Math.min(...arr);
      const max = Math.max(...arr);
      expect(max).toBeGreaterThan(min + 5000);

      const hist = await source.sampleChannelHistogram!(ch, 2);
      expect(hist.bins).toBeInstanceOf(Uint32Array);
      expect(hist.bins.length).toBe(256);
      expect(hist.min).toBeGreaterThan(0);
      expect(hist.max).toBeGreaterThan(hist.p998);
      expect(hist.p998).toBeGreaterThan(hist.p01);
    }

    const thumb = await source.getThumbnail(256);
    expect(thumb).not.toBeNull();
    await source.close();
  });
});
