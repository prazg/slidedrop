import { describe, expect, it, vi } from 'vitest';
import {
  MAX_FLAT_TIFF_DIM,
  OmeTiffAdapter,
} from '../../src/adapters/ome-tiff/OmeTiffSlideSource';
import { Pool, getDecoder } from 'geotiff';
import {
  JP2K_TIFF_COMPRESSIONS,
  ZSTD_TIFF_COMPRESSION,
  registerOpenJpegDecoders,
} from '../../src/adapters/ome-tiff/openjpegDecoder';
import {
  createOpenSlideWasmAdapter,
  type OpenSlideBackend,
  type OpenSlideHandle,
} from '../../src/adapters/openslide/OpenSlideWasmSlideSource';
import { SlideLoadError } from '../../src/core/errors';
import { SlideSourceRegistry } from '../../src/core/registry';
import type { DatasetEntry, VirtualFile } from '../../src/core/types';
import { createVirtualFile } from '../../src/core/vfs';
import {
  buildTiff,
  createAkoyaQptiff,
  createFlatHugeTiffHeader,
  createOmeTiffUint16,
  createTiledRgbPyramidalTiff,
  createXeniumMorphologyFocusFiles,
} from '../helpers/tiffBuilder';

function makeLazyVirtualFile(
  name: string,
  bytes: Uint8Array<ArrayBuffer>,
  relPath?: string
): { vf: VirtualFile; arrayBufferSpy: ReturnType<typeof vi.fn> } {
  const file = new File([bytes], name, { type: 'image/tiff' });
  const arrayBufferSpy = vi.fn(async () => {
    throw new Error('file.arrayBuffer() must NEVER be called for TIFF streaming');
  });
  Object.defineProperty(file, 'arrayBuffer', {
    value: arrayBufferSpy,
    configurable: true,
  });
  const vf = createVirtualFile(file, relPath ?? name);
  return { vf, arrayBufferSpy };
}

function makeSingleEntry(name: string, vf: VirtualFile): DatasetEntry {
  return {
    id: `entry-${name}`,
    label: name,
    kind: 'single-slide',
    primaryFile: vf,
    files: [vf],
    priority: 80,
  };
}

describe('openjpegDecoder', () => {
  it('exposes JP2K compression codes and registers safely in Node/jsdom without Worker', () => {
    expect(JP2K_TIFF_COMPRESSIONS).toEqual([33003, 33005, 34712]);
    expect(() => registerOpenJpegDecoders('./')).not.toThrow();
  });

  it('spawns a classic same-origin worker at assets/wasm/openjpeg-worker.js (no module or blob URL)', async () => {
    const workerCalls: Array<{ url: string | URL; options?: WorkerOptions }> = [];
    const postMessageSpy = vi.fn();

    class MockWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      onmessageerror: ((event: MessageEvent) => void) | null = null;
      terminate = vi.fn();
      constructor(url: string | URL, options?: WorkerOptions) {
        workerCalls.push({ url, options });
      }
      postMessage(msg: { id: number }, transfer?: Transferable[]) {
        postMessageSpy(msg, transfer);
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              id: msg.id,
              ok: true,
              buffer: new Uint8Array([10, 20, 30]).buffer,
              width: 1,
              height: 1,
              componentCount: 3,
              bitsPerSample: 8,
            },
          } as MessageEvent);
        });
      }
    }

    const origWorker = globalThis.Worker;
    vi.stubGlobal('Worker', MockWorker);
    try {
      registerOpenJpegDecoders('https://example.github.io/slidedrop/');
      const decoder = await getDecoder(34712, {
        tileWidth: 1,
        tileHeight: 1,
        predictor: 1,
        bitsPerSample: [8, 8, 8],
        planarConfiguration: 1,
        samplesPerPixel: 3,
      });
      const out = await decoder.decodeBlock(new Uint8Array([0xff, 0x4f]).buffer);
      expect(new Uint8Array(out)).toEqual(new Uint8Array([10, 20, 30]));
      expect(workerCalls).toHaveLength(1);
      expect(String(workerCalls[0].url)).toBe(
        'https://example.github.io/slidedrop/assets/wasm/openjpeg-worker.js'
      );
      expect(workerCalls[0].options).toBeUndefined();
      expect(postMessageSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal('Worker', origWorker);
    }
  });

  it('terminates and replaces a failed worker slot after onerror', async () => {
    vi.resetModules();
    const instances: Array<{
      terminate: ReturnType<typeof vi.fn>;
      onerror: ((event: ErrorEvent) => void) | null;
      onmessage: ((event: MessageEvent) => void) | null;
    }> = [];
    let callNum = 0;

    class FlakyMockWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      onmessageerror: ((event: MessageEvent) => void) | null = null;
      terminate = vi.fn();
      private readonly idx: number;

      constructor() {
        this.idx = callNum++;
        instances.push(this);
      }

      postMessage(msg: { id: number }) {
        queueMicrotask(() => {
          if (this.idx === 0) {
            this.onerror?.({ message: 'simulated worker crash' } as ErrorEvent);
          } else {
            this.onmessage?.({
              data: {
                id: msg.id,
                ok: true,
                buffer: new Uint8Array([42, 43, 44]).buffer,
                width: 1,
                height: 1,
                componentCount: 3,
                bitsPerSample: 8,
              },
            } as MessageEvent);
          }
        });
      }
    }

    const origWorker = globalThis.Worker;
    vi.stubGlobal('Worker', FlakyMockWorker);
    try {
      const { getDecoder: freshGetDecoder } = await import('geotiff');
      const { registerOpenJpegDecoders: freshRegister } = await import(
        '../../src/adapters/ome-tiff/openjpegDecoder'
      );
      freshRegister('https://example.github.io/slidedrop/');
      const decoder = await freshGetDecoder(34712, {
        tileWidth: 1,
        tileHeight: 1,
        predictor: 1,
        bitsPerSample: [8, 8, 8],
        planarConfiguration: 1,
        samplesPerPixel: 3,
      });

      await expect(decoder.decodeBlock(new Uint8Array([0xff, 0x4f]).buffer)).rejects.toThrow(
        'simulated worker crash'
      );
      expect(instances).toHaveLength(1);
      expect(instances[0].terminate).toHaveBeenCalledTimes(1);

      const recovered = await decoder.decodeBlock(new Uint8Array([0xff, 0x4f]).buffer);
      expect(instances).toHaveLength(2);
      expect(new Uint8Array(recovered)).toEqual(new Uint8Array([42, 43, 44]));
    } finally {
      if (origWorker === undefined) {
        delete (globalThis as { Worker?: unknown }).Worker;
      } else {
        vi.stubGlobal('Worker', origWorker);
      }
    }
  });

  it('registers CSP-safe pure-JS fzstd decoder for compression 50000 (bypasses Pool worker) and decodes a Zstd frame', async () => {
    registerOpenJpegDecoders('./');
    expect(ZSTD_TIFF_COMPRESSION).toBe(50000);

    // Valid RFC 8878 Zstd frame containing a single raw (uncompressed) block: [10, 20, 30, 40, 50]
    const payload = new Uint8Array([10, 20, 30, 40, 50]);
    const blockHeader = (payload.length << 3) | 1; // last_block=1, block_type=0 (raw)
    const frame = new Uint8Array(4 + 1 + 1 + 3 + payload.length);
    frame.set([0x28, 0xb5, 0x2f, 0xfd], 0); // Zstd magic
    frame[4] = 0x20; // Single_Segment_Flag=1, 1-byte FCS
    frame[5] = payload.length;
    frame[6] = blockHeader & 0xff;
    frame[7] = (blockHeader >> 8) & 0xff;
    frame[8] = (blockHeader >> 16) & 0xff;
    frame.set(payload, 9);

    const decoderParams = {
      tileWidth: payload.length,
      tileHeight: 1,
      predictor: 1,
      bitsPerSample: 8,
      planarConfiguration: 1,
    };

    const decoder = await getDecoder(50000, decoderParams);
    const decoded = await decoder.decodeBlock(frame.buffer);
    expect(new Uint8Array(decoded)).toEqual(payload);

    // Verify Pool skips its built-in worker (which would use zstddec data: URL WASM)
    const workerPostSpy = vi.fn();
    const pool = new Pool(1, () => ({
      addEventListener: vi.fn(),
      postMessage: workerPostSpy,
      terminate: vi.fn(),
    }) as unknown as Worker);
    const bound = pool.bindParameters(50000, decoderParams);
    const pooledDecoded = await bound.decode(frame.slice().buffer);
    expect(new Uint8Array(pooledDecoded)).toEqual(payload);
    expect(workerPostSpy).not.toHaveBeenCalled();
    await pool.destroy();
  });
});

describe('OmeTiffAdapter.canOpen', () => {
  it('matches TIFF extensions, xenium-morphology-focus, and TIFF/BigTIFF magic bytes', async () => {
    const tiffMagic = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
    const bigTiffMagic = new Uint8Array([0x4d, 0x4d, 0x00, 0x2b, 0x00, 0x08, 0x00, 0x00]);
    const pngMagic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    expect(await OmeTiffAdapter.canOpen(makeSingleEntry('a.svs', makeLazyVirtualFile('a.svs', pngMagic).vf))).toBe(true);
    expect(await OmeTiffAdapter.canOpen(makeSingleEntry('a.qptiff', makeLazyVirtualFile('a.qptiff', pngMagic).vf))).toBe(true);
    expect(await OmeTiffAdapter.canOpen(makeSingleEntry('a.ome.tif', makeLazyVirtualFile('a.ome.tif', pngMagic).vf))).toBe(true);
    expect(await OmeTiffAdapter.canOpen(makeSingleEntry('noext', makeLazyVirtualFile('noext', tiffMagic).vf))).toBe(true);
    expect(await OmeTiffAdapter.canOpen(makeSingleEntry('noext2', makeLazyVirtualFile('noext2', bigTiffMagic).vf))).toBe(true);
    expect(await OmeTiffAdapter.canOpen(makeSingleEntry('image.png', makeLazyVirtualFile('image.png', pngMagic).vf))).toBe(false);

    const visiumTif = {
      id: 'vis',
      label: 'visium',
      kind: 'visium-run' as const,
      primaryFile: makeLazyVirtualFile('tissue_hires.tif', tiffMagic).vf,
      files: [],
      priority: 80,
    };
    expect(await OmeTiffAdapter.canOpen(visiumTif)).toBe(true);
  });

  it('routes TIFF-magic .ndpi, .scn, and .bif cleanly to OpenSlideWasmAdapter instead of hijacking them', async () => {
    const tiffMagic = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
    const mockHandle: OpenSlideHandle = {
      getLevelCount: async () => 1,
      getLevelDimensions: async () => [256, 256],
      getLevelDownsample: async () => 1,
      getPropertyNames: async () => ['openslide.vendor'],
      getPropertyValue: async () => 'hamamatsu',
      getAssociatedImageNames: async () => [],
      readAssociatedImage: async () => null,
      readRegion: async (_x, _y, _l, w, h) => new Uint8ClampedArray(w * h * 4),
      close: async () => {},
    };
    const backend: OpenSlideBackend = {
      openFiles: vi.fn(async () => mockHandle),
      dispose: vi.fn(async () => {}),
    };

    const registryNoCoi = new SlideSourceRegistry();
    registryNoCoi.register(OmeTiffAdapter);
    registryNoCoi.register(createOpenSlideWasmAdapter(async () => backend, () => false));

    const registryWithCoi = new SlideSourceRegistry();
    registryWithCoi.register(OmeTiffAdapter);
    registryWithCoi.register(createOpenSlideWasmAdapter(async () => backend, () => true));

    for (const fileName of ['scan.ndpi', 'leica.scn', 'ventana.bif', 'case.mrxs', 'a.vms', 'b.vmu']) {
      const entry = makeSingleEntry(fileName, makeLazyVirtualFile(fileName, tiffMagic).vf);
      expect(await OmeTiffAdapter.canOpen(entry)).toBe(false);
      await expect(registryNoCoi.open(entry)).rejects.toMatchObject({
        code: 'COI_REQUIRED_FOR_OPENSLIDE',
      });
      const opened = await registryWithCoi.open(entry);
      expect(opened.engine).toBe('openslide-wasm');
      await opened.close();
    }
  });
});

describe('Review Focus #1: Flat huge untiled TIFF guard', () => {
  it('immediately rejects a 10,000x10,000 single-strip flat TIFF with FLAT_TIFF_TOO_LARGE and vips hint', async () => {
    expect(MAX_FLAT_TIFF_DIM).toBe(8192);
    const flatBytes = createFlatHugeTiffHeader(10000, 10000);
    const { vf, arrayBufferSpy } = makeLazyVirtualFile('huge_flat.tif', flatBytes);

    let caught: unknown;
    try {
      await OmeTiffAdapter.open(makeSingleEntry('huge_flat.tif', vf));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SlideLoadError);
    const slideErr = caught as SlideLoadError;
    expect(slideErr.code).toBe('FLAT_TIFF_TOO_LARGE');
    expect(slideErr.hint).toContain('vips tiffsave input.tif output.ome.tif --tile --pyramid --compression deflate');
    expect(arrayBufferSpy).not.toHaveBeenCalled();
  });
});

describe('Tiled pyramidal RGB Aperio .svs', () => {
  it('parses MPP, pyramid levels, associated macro/label images, and decodes RGB tiles lazily', async () => {
    const svsBytes = createTiledRgbPyramidalTiff({
      width: 128,
      height: 128,
      tileSize: 64,
      levels: 3,
      includeMacroAndLabel: true,
    });
    const { vf, arrayBufferSpy } = makeLazyVirtualFile('biopsy.svs', svsBytes);
    const source = await OmeTiffAdapter.open(makeSingleEntry('biopsy.svs', vf));

    expect(source.engine).toBe('ome-tiff');
    expect(source.metadata.renderMode).toBe('brightfield');
    expect(source.metadata.width).toBe(128);
    expect(source.metadata.height).toBe(128);
    expect(source.metadata.mppX).toBeCloseTo(0.2525);
    expect(source.metadata.levels).toHaveLength(3);
    expect(source.metadata.levels[0]).toMatchObject({ width: 128, height: 128, cols: 2, rows: 2 });
    expect(source.metadata.levels[2]).toMatchObject({ width: 32, height: 32, cols: 1, rows: 1 });
    expect(source.metadata.associatedImages.map((a) => a.name).sort()).toEqual(['label', 'macro']);

    const tile = await source.getTile({ level: 0, col: 1, row: 0 });
    expect(tile.width).toBe(64);
    expect(tile.height).toBe(64);
    expect(tile.channels).toBe(3);
    expect(tile.dtype).toBe('uint8');
    const data = tile.data as Uint8Array;
    // Pixel (0, 0) of col=1 tile is x=64, y=0 -> R=128, G=0, B=120
    expect(data[0]).toBe(128);
    expect(data[1]).toBe(0);
    expect(data[2]).toBe(120);

    const thumb = await source.getThumbnail(64);
    expect(thumb).not.toBeNull();
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    await source.close();
  });

  it('throws FALLBACK_TO_OPENSLIDE for .svs with unsupported TIFF compression', async () => {
    const badSvs = createTiledRgbPyramidalTiff({
      width: 64,
      height: 64,
      tileSize: 64,
      levels: 2,
      compression: 6, // old-style JPEG unsupported by geotiff
    });
    const { vf } = makeLazyVirtualFile('legacy.svs', badSvs);

    await expect(OmeTiffAdapter.open(makeSingleEntry('legacy.svs', vf))).rejects.toMatchObject({
      code: 'FALLBACK_TO_OPENSLIDE',
    });
  });

  it('routes Aperio 33003 YCbCr JP2K .svs to OpenSlide when COI is enabled, and avoids double YCbCr conversion when non-COI', async () => {
    const ycbcr33003Svs = buildTiff([
      {
        width: 4,
        height: 4,
        bitsPerSample: [8, 8, 8],
        samplesPerPixel: 3,
        photometric: 6, // YCbCr
        compression: 33003, // Aperio YCbCr JP2K
        newSubfileType: 0,
        imageDescription: 'Aperio Image Library v12.0.0\r\n4x4 [4x4]|AppMag = 20|MPP = 0.5',
        tileWidth: 4,
        tileHeight: 4,
        tiles: [new Uint8Array([0xff, 0x4f, 0xff, 0x51])],
      },
    ]);

    const origCoi = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
    const origWorker = globalThis.Worker;

    // 1. crossOriginIsolated === true -> FALLBACK_TO_OPENSLIDE
    Object.defineProperty(globalThis, 'crossOriginIsolated', {
      value: true,
      configurable: true,
    });
    try {
      const { vf } = makeLazyVirtualFile('aperio_ycbcr.svs', ycbcr33003Svs);
      await expect(OmeTiffAdapter.open(makeSingleEntry('aperio_ycbcr.svs', vf))).rejects.toMatchObject({
        code: 'FALLBACK_TO_OPENSLIDE',
      });
    } finally {
      if (origCoi) Object.defineProperty(globalThis, 'crossOriginIsolated', origCoi);
      else delete (globalThis as { crossOriginIsolated?: unknown }).crossOriginIsolated;
    }

    // 2. crossOriginIsolated === false -> OpenJPEG WASM path reads RGB directly (no fromYCbCr double conversion)
    vi.resetModules();
    const expectedRgb = new Uint8Array(4 * 4 * 3);
    for (let i = 0; i < expectedRgb.length; i += 3) {
      expectedRgb[i] = 200;
      expectedRgb[i + 1] = 100;
      expectedRgb[i + 2] = 50;
    }

    class MockOpenJpegWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      onmessageerror: ((event: MessageEvent) => void) | null = null;
      terminate = vi.fn();
      postMessage(msg: { id: number }) {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              id: msg.id,
              ok: true,
              buffer: expectedRgb.slice().buffer,
              width: 4,
              height: 4,
              componentCount: 3,
              bitsPerSample: 8,
            },
          } as MessageEvent);
        });
      }
    }

    Object.defineProperty(globalThis, 'crossOriginIsolated', {
      value: false,
      configurable: true,
    });
    vi.stubGlobal('Worker', MockOpenJpegWorker);
    try {
      const { OmeTiffAdapter: FreshAdapter } = await import(
        '../../src/adapters/ome-tiff/OmeTiffSlideSource'
      );
      const { vf } = makeLazyVirtualFile('aperio_ycbcr.svs', ycbcr33003Svs);
      const source = await FreshAdapter.open(makeSingleEntry('aperio_ycbcr.svs', vf));
      const tile = await source.getTile({ level: 0, col: 0, row: 0 });
      const data = tile.data as Uint8Array;
      // If geotiff's fromYCbCr ran on [200, 100, 50], R would become 200 + 1.402*(50-128) ≈ 91 instead of 200.
      expect(data[0]).toBe(200);
      expect(data[1]).toBe(100);
      expect(data[2]).toBe(50);
      await source.close();
    } finally {
      if (origCoi) Object.defineProperty(globalThis, 'crossOriginIsolated', origCoi);
      else delete (globalThis as { crossOriginIsolated?: unknown }).crossOriginIsolated;
      if (origWorker === undefined) delete (globalThis as { Worker?: unknown }).Worker;
      else vi.stubGlobal('Worker', origWorker);
    }
  });
});

describe('OME-TIFF 16-bit multi-channel pyramids & histograms', () => {
  it('supports OME-TIFF v6 SubIFDs and computes histogram percentiles from lowest-res level', async () => {
    const omeBytes = createOmeTiffUint16({
      width: 128,
      height: 128,
      tileSize: 64,
      levels: 3,
      useSubIfds: true,
      mppX: 0.325,
      mppY: 0.325,
    });
    const { vf, arrayBufferSpy } = makeLazyVirtualFile('sample.ome.tif', omeBytes);
    const source = await OmeTiffAdapter.open(makeSingleEntry('sample.ome.tif', vf));

    expect(source.metadata.renderMode).toBe('fluorescence');
    expect(source.metadata.dtype).toBe('uint16');
    expect(source.metadata.levels).toHaveLength(3);
    expect(source.metadata.channels).toHaveLength(2);
    expect(source.metadata.channels[0].name).toBe('DAPI');
    expect(source.metadata.channels[0].defaultColor).toEqual([0, 0, 255]);
    expect(source.metadata.channels[1].name).toBe('GFP');
    expect(source.metadata.mppX).toBeCloseTo(0.325);

    const tile0 = await source.getTile({ level: 0, col: 0, row: 0, channel: 0 });
    const tile1 = await source.getTile({ level: 0, col: 0, row: 0, channel: 1 });
    expect(tile0.channels).toBe(1);
    expect(tile0.dtype).toBe('uint16');
    const arr0 = tile0.data as Uint16Array;
    const arr1 = tile1.data as Uint16Array;
    expect(arr0[0]).toBe(100);
    expect(arr1[0]).toBe(5100);

    const hist = await source.sampleChannelHistogram!(0, 0);
    expect(hist.bins).toBeInstanceOf(Uint32Array);
    expect(hist.bins.length).toBe(256);
    const totalCount = Array.from(hist.bins).reduce((a, b) => a + b, 0);
    expect(totalCount).toBe(32 * 32); // strictly lowest-res level (32x32)
    expect(hist.min).toBe(100);
    expect(hist.max).toBeGreaterThan(hist.min);
    expect(hist.p01).toBeGreaterThanOrEqual(hist.min);
    expect(hist.p998).toBeLessThanOrEqual(hist.max);
    expect(hist.p998).toBeGreaterThan(hist.p01);
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    await source.close();
  });

  it('supports legacy trailing reduced-resolution IFDs without SubIFDs', async () => {
    const omeBytes = createOmeTiffUint16({
      width: 128,
      height: 128,
      tileSize: 64,
      levels: 3,
      useSubIfds: false,
    });
    const { vf } = makeLazyVirtualFile('legacy.ome.tif', omeBytes);
    const source = await OmeTiffAdapter.open(makeSingleEntry('legacy.ome.tif', vf));

    expect(source.metadata.levels).toHaveLength(3);
    expect(source.metadata.channels).toHaveLength(2);
    const l2Tile = await source.getTile({ level: 2, col: 0, row: 0, channel: 1 });
    expect(l2Tile.width).toBe(32);
    expect(l2Tile.height).toBe(32);
    expect((l2Tile.data as Uint16Array)[0]).toBe(5100);

    await source.close();
  });
});

describe('Review Focus #4: Partial multi-file Xenium morphology_focus stitching', () => {
  it('stitches a partial 2-file subset (0000 + 0002) whose OME-XML declares 4 files and falls back to extraMetadata.pixelSize', async () => {
    const { file0000, file0002 } = createXeniumMorphologyFocusFiles(true);
    const vf0 = makeLazyVirtualFile('morphology_focus_0000.ome.tif', file0000, 'run/morphology_focus/morphology_focus_0000.ome.tif');
    const vf2 = makeLazyVirtualFile('morphology_focus_0002.ome.tif', file0002, 'run/morphology_focus/morphology_focus_0002.ome.tif');

    const entry: DatasetEntry = {
      id: 'xenium-mf',
      label: 'morphology_focus',
      kind: 'xenium-morphology-focus',
      primaryFile: vf0.vf,
      files: [vf2.vf, vf0.vf], // intentionally unsorted order
      extraMetadata: { pixelSize: '0.2125' },
      priority: 90,
    };

    expect(await OmeTiffAdapter.canOpen(entry)).toBe(true);
    const source = await OmeTiffAdapter.open(entry);

    expect(source.metadata.channels).toHaveLength(2);
    expect(source.metadata.channels[0].name).toBe('DAPI');
    expect(source.metadata.channels[0].defaultColor).toEqual([0, 0, 255]);
    expect(source.metadata.channels[1].name).toBe('Interior - RNA');
    expect(source.metadata.channels[1].defaultColor).toEqual([255, 0, 0]);
    expect(source.metadata.mppX).toBeCloseTo(0.2125);
    expect(source.metadata.levels).toHaveLength(2);

    const ch0 = await source.getTile({ level: 0, col: 0, row: 0, channel: 0 });
    const ch1 = await source.getTile({ level: 0, col: 0, row: 0, channel: 1 });
    expect((ch0.data as Uint16Array)[0]).toBe(1111);
    expect((ch1.data as Uint16Array)[0]).toBe(3333);
    expect(vf0.arrayBufferSpy).not.toHaveBeenCalled();
    expect(vf2.arrayBufferSpy).not.toHaveBeenCalled();

    await source.close();
  });

  it('opens primaryFile via single-file path for xenium-run even when entry.files contains multiple TIFFs', async () => {
    const primaryBytes = createOmeTiffUint16({
      width: 64,
      height: 64,
      tileSize: 32,
      levels: 2,
      channels: [
        { name: 'PrimaryCh0', color: 65535 },
        { name: 'PrimaryCh1', color: 16711935 },
      ],
    });
    const { file0000, file0002 } = createXeniumMorphologyFocusFiles(false);

    const primaryVf = makeLazyVirtualFile('morphology.ome.tif', primaryBytes, 'run/morphology.ome.tif');
    const sibling0 = makeLazyVirtualFile(
      'morphology_focus_0000.ome.tif',
      file0000,
      'run/morphology_focus/morphology_focus_0000.ome.tif'
    );
    const sibling2 = makeLazyVirtualFile(
      'morphology_focus_0002.ome.tif',
      file0002,
      'run/morphology_focus/morphology_focus_0002.ome.tif'
    );

    const entry: DatasetEntry = {
      id: 'xenium-run-primary',
      label: 'xenium_run',
      kind: 'xenium-run',
      primaryFile: primaryVf.vf,
      files: [sibling0.vf, sibling2.vf, primaryVf.vf],
      priority: 90,
    };

    const source = await OmeTiffAdapter.open(entry);
    expect(source.metadata.formatLabel).not.toBe('Xenium morphology_focus OME-TIFF');
    expect(source.metadata.channels.map((c) => c.name)).toEqual(['PrimaryCh0', 'PrimaryCh1']);

    const ch0 = await source.getTile({ level: 0, col: 0, row: 0, channel: 0 });
    expect((ch0.data as Uint16Array)[0]).toBe(100);
    expect(primaryVf.arrayBufferSpy).not.toHaveBeenCalled();

    await source.close();
  });

  it('does not alias channel 0 across all SizeC when dropping a single Xenium morphology_focus_0000.ome.tif', async () => {
    const { file0000 } = createXeniumMorphologyFocusFiles(true);
    const vf0 = makeLazyVirtualFile('morphology_focus_0000.ome.tif', file0000);
    const source = await OmeTiffAdapter.open(
      makeSingleEntry('morphology_focus_0000.ome.tif', vf0.vf)
    );

    expect(source.metadata.channels).toHaveLength(1);
    expect(source.metadata.channels[0].name).toBe('DAPI');
    expect(source.metadata.properties.missingFiles).toBe(
      'morphology_focus_0001.ome.tif, morphology_focus_0002.ome.tif, morphology_focus_0003.ome.tif'
    );

    await source.close();
    await expect(source.sampleChannelHistogram!(0, 0)).rejects.toMatchObject({
      code: 'ABORTED',
    });
  });
});

describe('Review Focus #3: Akoya .qptiff 60-IFD lazy parsing', () => {
  it('groups FullResolution biomarker channels, links ReducedResolution pyramid IFDs, and exposes Overview/Thumbnail/Label without decoding tiles', async () => {
    const qptiffBytes = createAkoyaQptiff({
      channels: 19,
      width: 64,
      height: 64,
      tileSize: 32,
      reducedLevels: 2,
    });
    const { vf, arrayBufferSpy } = makeLazyVirtualFile('panel.qptiff', qptiffBytes);
    const source = await OmeTiffAdapter.open(makeSingleEntry('panel.qptiff', vf));

    expect(source.metadata.formatLabel).toBe('Akoya QPTIFF');
    expect(source.metadata.renderMode).toBe('fluorescence');
    expect(source.metadata.channels).toHaveLength(19);
    expect(source.metadata.channels[0]).toMatchObject({
      index: 0,
      name: 'DAPI',
      defaultColor: [0, 128, 255],
    });
    expect(source.metadata.channels[18]).toMatchObject({
      index: 18,
      name: 'Marker_18',
    });
    expect(source.metadata.levels).toHaveLength(3);
    expect(source.metadata.mppX).toBeCloseTo(0.5);
    expect(source.metadata.associatedImages.map((a) => a.name).sort()).toEqual([
      'label',
      'overview',
      'thumbnail',
    ]);

    // Verify lazy per-channel tile routing on both full and reduced levels
    const ch0 = await source.getTile({ level: 0, col: 0, row: 0, channel: 0 });
    const ch18 = await source.getTile({ level: 0, col: 0, row: 0, channel: 18 });
    const ch18Low = await source.getTile({ level: 2, col: 0, row: 0, channel: 18 });
    expect((ch0.data as Uint8Array)[0]).toBe(1);
    expect((ch18.data as Uint8Array)[0]).toBe(19);
    expect((ch18Low.data as Uint8Array)[0]).toBe(19);
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    await source.close();
  });
});
