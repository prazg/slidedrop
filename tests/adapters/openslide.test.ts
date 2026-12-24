import { describe, expect, it, vi } from 'vitest';
import {
  OpenSlideWasmAdapter,
  createOpenSlideWasmAdapter,
  type OpenSlideBackend,
  type OpenSlideHandle,
} from '../../src/adapters/openslide/OpenSlideWasmSlideSource';
import { SlideLoadError } from '../../src/core/errors';
import type { DatasetEntry, VirtualFile } from '../../src/core/types';

function makeVirtualFile(path: string, content = 'stub'): VirtualFile {
  const name = path.split('/').pop() ?? path;
  const encoded = new TextEncoder().encode(content);
  const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(encoded.byteLength);
  bytes.set(encoded);
  const file = new File([bytes], name);

  return {
    name,
    path,
    size: file.size,
    async slice(start: number, end: number): Promise<ArrayBuffer> {
      return file.slice(start, end).arrayBuffer();
    },
    async getFile(): Promise<File> {
      return file;
    },
  };
}

function makeMockHandle(): {
  handle: OpenSlideHandle;
  readRegionMock: ReturnType<typeof vi.fn>;
  closeMock: ReturnType<typeof vi.fn>;
} {
  const props = new Map<string, string>([
    ['openslide.vendor', 'mirax'],
    ['openslide.mpp-x', '0.2425'],
    ['openslide.mpp-y', '0.2428'],
    ['openslide.objective-power', '40'],
  ]);

  const readRegionMock = vi.fn(
    async (_x: number, _y: number, _level: number, width: number, height: number) => {
      const rgba = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = 12;
        rgba[i + 1] = 34;
        rgba[i + 2] = 56;
        rgba[i + 3] = 255;
      }
      return rgba;
    }
  );
  const closeMock = vi.fn(async () => {});

  const handle: OpenSlideHandle = {
    getLevelCount: vi.fn(async () => 3),
    getLevelDimensions: vi.fn(async (level: number): Promise<[number, number]> => {
      if (level === 0) return [4096, 4096];
      if (level === 1) return [2048, 2048];
      return [1024, 1024];
    }),
    getLevelDownsample: vi.fn(async (level: number) => {
      if (level === 0) return 1;
      if (level === 1) return 2;
      return 4;
    }),
    getPropertyNames: vi.fn(async () => Array.from(props.keys())),
    getPropertyValue: vi.fn(async (name: string) => props.get(name) ?? null),
    getAssociatedImageNames: vi.fn(async () => ['macro', 'label']),
    getAssociatedImageDimensions: vi.fn(async (name: string): Promise<[number, number] | null> => {
      if (name === 'macro') return [640, 480];
      if (name === 'label') return [320, 240];
      return null;
    }),
    readAssociatedImage: vi.fn(async (name: string) => {
      if (name === 'macro') {
        return { width: 2, height: 2, data: new Uint8ClampedArray(16).fill(255) };
      }
      return null;
    }),
    readRegion: readRegionMock,
    close: closeMock,
  };

  return { handle, readRegionMock, closeMock };
}

describe('OpenSlideWasmAdapter', () => {
  it('registers engine openslide-wasm at priority 70', () => {
    expect(OpenSlideWasmAdapter.engine).toBe('openslide-wasm');
    expect(OpenSlideWasmAdapter.priority).toBe(70);
  });

  it('routes dicom-wsi only when crossOriginIsolated is true', async () => {
    const dicomEntry: DatasetEntry = {
      id: 'dcm-1',
      label: 'slide.dcm',
      kind: 'dicom-wsi',
      files: [makeVirtualFile('slide.dcm')],
      priority: 50,
    };

    const nonIsolated = createOpenSlideWasmAdapter(undefined, () => false);
    const isolated = createOpenSlideWasmAdapter(undefined, () => true);

    expect(await nonIsolated.canOpen(dicomEntry)).toBe(false);
    expect(await isolated.canOpen(dicomEntry)).toBe(true);
  });

  it('throws COI_REQUIRED_FOR_OPENSLIDE when opening .ndpi without COI', async () => {
    const ndpiFile = makeVirtualFile('scan.ndpi');
    const entry: DatasetEntry = {
      id: 'ndpi-1',
      label: 'scan.ndpi',
      kind: 'single-slide',
      primaryFile: ndpiFile,
      files: [ndpiFile],
      priority: 70,
    };

    const adapter = createOpenSlideWasmAdapter(undefined, () => false);
    expect(await adapter.canOpen(entry)).toBe(true);

    await expect(adapter.open(entry)).rejects.toMatchObject({
      name: 'SlideLoadError',
      code: 'COI_REQUIRED_FOR_OPENSLIDE',
    } satisfies Partial<SlideLoadError>);
  });

  it('opens MIRAX with companion files, translates tile coords to level-0, extracts MPP & associated images, and closes cleanly', async () => {
    const { handle, readRegionMock, closeMock } = makeMockHandle();
    const openFilesMock = vi.fn<OpenSlideBackend['openFiles']>(async () => handle);
    const disposeMock = vi.fn(async () => {});
    const backend: OpenSlideBackend = {
      openFiles: openFilesMock,
      dispose: disposeMock,
    };

    const mrxsFile = makeVirtualFile('case01.mrxs');
    const iniFile = makeVirtualFile('case01/Slidedat.ini');
    const datFile = makeVirtualFile('case01/Data0000.dat');

    const entry: DatasetEntry = {
      id: 'mrxs-1',
      label: 'case01.mrxs',
      kind: 'mirax',
      primaryFile: mrxsFile,
      files: [iniFile, datFile, mrxsFile],
      priority: 70,
    };

    const adapter = createOpenSlideWasmAdapter(async () => backend, () => true);
    expect(await adapter.canOpen(entry)).toBe(true);

    const source = await adapter.open(entry);

    expect(openFilesMock).toHaveBeenCalledTimes(1);
    const [passedFiles, primaryFileName] = openFilesMock.mock.calls[0] as [File[], string];
    expect(primaryFileName).toBe('case01.mrxs');
    expect(passedFiles.map((f) => f.name)).toEqual([
      'case01.mrxs',
      'Slidedat.ini',
      'Data0000.dat',
    ]);

    expect(source.engine).toBe('openslide-wasm');
    expect(source.metadata.mppX).toBeCloseTo(0.2425, 6);
    expect(source.metadata.mppY).toBeCloseTo(0.2428, 6);
    expect(source.metadata.calibrationSource).toBe('OpenSlide');
    expect(source.metadata.formatLabel).toContain('MIRAX');
    expect(source.metadata.properties['openslide.objective-power']).toBe('40');
    expect(source.metadata.associatedImages).toEqual([
      { name: 'macro', width: 640, height: 480 },
      { name: 'label', width: 320, height: 240 },
    ]);

    const level1 = source.metadata.levels[1];
    const tile = await source.getTile({ level: 1, col: 2, row: 3 });

    expect(readRegionMock).toHaveBeenCalledWith(
      Math.round(2 * level1.tileWidth * level1.downsample),
      Math.round(3 * level1.tileHeight * level1.downsample),
      1,
      level1.tileWidth,
      level1.tileHeight
    );
    expect(tile.channels).toBe(4);
    expect(tile.dtype).toBe('uint8');
    expect(tile.width).toBe(level1.tileWidth);
    expect(tile.height).toBe(level1.tileHeight);
    expect(tile.byteLength).toBe(level1.tileWidth * level1.tileHeight * 4);
    expect(tile.data).toBeInstanceOf(Uint8Array);
    const bytes = tile.data as Uint8Array;
    expect(Array.from(bytes.slice(0, 4))).toEqual([12, 34, 56, 255]);

    await source.close();
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(disposeMock).toHaveBeenCalledTimes(1);
  });

  it('clamps edge tiles and rejects aborted tile requests', async () => {
    const { handle, readRegionMock } = makeMockHandle();
    handle.getLevelDimensions = vi.fn(async (level: number): Promise<[number, number]> => {
      if (level === 0) return [1200, 1000];
      if (level === 1) return [600, 500];
      return [300, 250];
    });
    const backend: OpenSlideBackend = {
      openFiles: vi.fn(async () => handle),
    };

    const svsFile = makeVirtualFile('edge.svs');
    const adapter = createOpenSlideWasmAdapter(async () => backend, () => true);
    const source = await adapter.open({
      id: 'svs-1',
      label: 'edge.svs',
      kind: 'single-slide',
      primaryFile: svsFile,
      files: [svsFile],
      priority: 70,
    });

    const level1 = source.metadata.levels[1];
    const edgeCol = level1.cols - 1;
    const edgeRow = level1.rows - 1;
    const expectedWidth = level1.width - edgeCol * level1.tileWidth;
    const expectedHeight = level1.height - edgeRow * level1.tileHeight;

    const edgeTile = await source.getTile({ level: 1, col: edgeCol, row: edgeRow });
    expect(edgeTile.width).toBe(expectedWidth);
    expect(edgeTile.height).toBe(expectedHeight);
    expect(readRegionMock).toHaveBeenCalledWith(
      Math.round(edgeCol * level1.tileWidth * level1.downsample),
      Math.round(edgeRow * level1.tileHeight * level1.downsample),
      1,
      expectedWidth,
      expectedHeight
    );

    const controller = new AbortController();
    controller.abort();
    await expect(
      source.getTile({ level: 0, col: 0, row: 0 }, controller.signal)
    ).rejects.toMatchObject({
      name: 'SlideLoadError',
      code: 'ABORTED',
    });

    await source.close();
  });

  it('forwards AbortSignal to handle.readRegion and maps mid-queue AbortError to SlideLoadError ABORTED', async () => {
    const { handle, readRegionMock } = makeMockHandle();
    const backend: OpenSlideBackend = {
      openFiles: vi.fn(async () => handle),
    };
    const svsFile = makeVirtualFile('signal.svs');
    const adapter = createOpenSlideWasmAdapter(async () => backend, () => true);
    const source = await adapter.open({
      id: 'svs-sig',
      label: 'signal.svs',
      kind: 'single-slide',
      primaryFile: svsFile,
      files: [svsFile],
      priority: 70,
    });

    const controller = new AbortController();
    await source.getTile({ level: 0, col: 1, row: 2 }, controller.signal);
    const level0 = source.metadata.levels[0];
    expect(readRegionMock).toHaveBeenCalledWith(
      1 * level0.tileWidth,
      2 * level0.tileHeight,
      0,
      level0.tileWidth,
      level0.tileHeight,
      controller.signal
    );

    const abortErr = new Error('cancelled');
    abortErr.name = 'AbortError';
    readRegionMock.mockRejectedValueOnce(abortErr);

    const midController = new AbortController();
    await expect(
      source.getTile({ level: 0, col: 0, row: 0 }, midController.signal)
    ).rejects.toMatchObject({
      name: 'SlideLoadError',
      code: 'ABORTED',
    });

    await source.close();
  });

  it('prefers embedded thumbnail associated image and never reads a 16384x16384 single-level plane whole', async () => {
    // 1. Embedded 'thumbnail' associated image short-circuits readRegion.
    const { handle: thumbHandle, readRegionMock: thumbReadRegion } = makeMockHandle();
    thumbHandle.getAssociatedImageNames = vi.fn(async () => ['thumbnail', 'macro']);
    thumbHandle.readAssociatedImage = vi.fn(async (name: string) => {
      if (name === 'thumbnail') {
        return { width: 4, height: 3, data: new Uint8ClampedArray(4 * 3 * 4).fill(128) };
      }
      return null;
    });

    const svsFile = makeVirtualFile('thumb.svs');
    const adapterWithThumb = createOpenSlideWasmAdapter(
      async () => ({ openFiles: vi.fn(async () => thumbHandle) }),
      () => true
    );
    const thumbSource = await adapterWithThumb.open({
      id: 'svs-thumb',
      label: 'thumb.svs',
      kind: 'single-slide',
      primaryFile: svsFile,
      files: [svsFile],
      priority: 70,
    });

    const embedded = await thumbSource.getThumbnail(512);
    expect(thumbReadRegion).not.toHaveBeenCalled();
    expect(embedded).not.toBeNull();
    if (embedded && 'width' in embedded && 'byteLength' in embedded) {
      expect(embedded.width).toBe(4);
      expect(embedded.height).toBe(3);
      expect(embedded.byteLength).toBe(4 * 3 * 4);
    }
    await thumbSource.close();

    // 2. Massive 16384x16384 single-level slide with no embedded thumbnail reads a capped centered region.
    const { handle: hugeHandle, readRegionMock: hugeReadRegion } = makeMockHandle();
    hugeHandle.getLevelCount = vi.fn(async () => 1);
    hugeHandle.getLevelDimensions = vi.fn(async (): Promise<[number, number]> => [16384, 16384]);
    hugeHandle.getLevelDownsample = vi.fn(async () => 1);
    hugeHandle.getAssociatedImageNames = vi.fn(async () => []);

    const hugeFile = makeVirtualFile('huge.svs');
    const adapterHuge = createOpenSlideWasmAdapter(
      async () => ({ openFiles: vi.fn(async () => hugeHandle) }),
      () => true
    );
    const hugeSource = await adapterHuge.open({
      id: 'svs-huge',
      label: 'huge.svs',
      kind: 'single-slide',
      primaryFile: hugeFile,
      files: [hugeFile],
      priority: 70,
    });

    const capped = await hugeSource.getThumbnail(512);
    expect(hugeReadRegion).toHaveBeenCalledTimes(1);
    expect(hugeReadRegion).toHaveBeenCalledWith(7936, 7936, 0, 512, 512);
    expect(capped).not.toBeNull();
    if (capped && 'width' in capped && 'byteLength' in capped) {
      expect(capped.width).toBe(512);
      expect(capped.height).toBe(512);
      expect(capped.byteLength).toBe(512 * 512 * 4);
    }
    await hugeSource.close();
  });

  it('initializes default backend with workerCount=1 and caches fetched openslide.wasm across opens', async () => {
    vi.resetModules();
    const initCalls: Array<{ workerCount?: number; wasmBinary?: ArrayBuffer }> = [];
    const mockNativeSlide = {
      levelCount: 1,
      levelDimensions: [{ width: 64, height: 64 }],
      levelDownsamples: [1],
      properties: new Map<string, string>([['openslide.vendor', 'hamamatsu']]),
      associatedImageNames: [] as string[],
      getAssociatedImageDimensions: vi.fn(async () => ({ width: 0, height: 0 })),
      readAssociatedImage: vi.fn(async () => ({ width: 0, height: 0, data: new Uint8ClampedArray(0) })),
      readRegion: vi.fn(async () => ({ width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) })),
      close: vi.fn(async () => {}),
    };
    const fakeInstance = {
      open: vi.fn(async () => mockNativeSlide),
      terminate: vi.fn(),
    };
    const initMock = vi.fn(async (opts: { workerCount?: number; wasmBinary?: ArrayBuffer }) => {
      initCalls.push(opts);
      return fakeInstance;
    });

    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => wasmBytes.slice().buffer,
    }));
    const origCoi = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
    Object.defineProperty(globalThis, 'crossOriginIsolated', { value: true, configurable: true });
    vi.stubGlobal('fetch', fetchMock);
    vi.doMock('@computationalpathologygroup/openslide-js', () => ({
      OpenSlide: { initialize: initMock },
    }));

    try {
      const { OpenSlideWasmAdapter: freshAdapter } = await import(
        '../../src/adapters/openslide/OpenSlideWasmSlideSource'
      );
      const vf = makeVirtualFile('cache.ndpi');
      const entry: DatasetEntry = {
        id: 'ndpi-cache',
        label: 'cache.ndpi',
        kind: 'single-slide',
        primaryFile: vf,
        files: [vf],
        priority: 70,
      };
      const s1 = await freshAdapter.open(entry);
      const s2 = await freshAdapter.open(entry);
      await s1.close();
      await s2.close();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(initCalls).toHaveLength(2);
      expect(initCalls[0].workerCount).toBe(1);
      expect(initCalls[1].workerCount).toBe(1);
      expect(initCalls[0].wasmBinary).not.toBe(initCalls[1].wasmBinary);
      expect(initCalls[0].wasmBinary?.byteLength).toBe(wasmBytes.byteLength);
      expect(initCalls[1].wasmBinary?.byteLength).toBe(wasmBytes.byteLength);
    } finally {
      vi.doUnmock('@computationalpathologygroup/openslide-js');
      vi.unstubAllGlobals();
      if (origCoi) Object.defineProperty(globalThis, 'crossOriginIsolated', origCoi);
      else delete (globalThis as { crossOriginIsolated?: unknown }).crossOriginIsolated;
    }
  });
});
