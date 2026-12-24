import { describe, expect, it, vi } from 'vitest';
import type {
  DecodedTile,
  PyramidLevel,
  SlideSource,
  TileCacheLike,
  TileRequest,
} from '../../src/core/types';
import { WebGLTileRenderer } from '../../src/renderer/tileRenderer';

interface RecordedDraw {
  tileRect: number[];
  uvRect: number[];
  blendEnabled: boolean;
  blendSrc: number;
  blendDst: number;
  boundTexture: object | null;
}

interface TexUploadRecord {
  internalFormat: number;
  width: number;
  height: number;
  format: number;
  type: number;
}

function createMockWebGL2() {
  let nextTexId = 1;
  const allocatedTextures = new Set<object>();
  const deletedTextures: object[] = [];
  const uploads: TexUploadRecord[] = [];
  const draws: RecordedDraw[] = [];
  const uniformsByName = new Map<object, string>();
  const uniformValues = new Map<string, number[]>();

  let currentBlendEnabled = false;
  let currentBlendSrc = 0;
  let currentBlendDst = 0;
  let currentBoundTexture: object | null = null;
  let currentProgram: object | null = null;

  const gl = {
    // Constants
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    UNSIGNED_SHORT: 0x1403,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    UNPACK_ALIGNMENT: 0x0cf5,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    RGB: 0x1907,
    RGB8: 0x8051,
    RED: 0x1903,
    R8: 0x8229,
    RED_INTEGER: 0x8d94,
    R16UI: 0x8234,
    R32F: 0x822e,
    COLOR_BUFFER_BIT: 0x4000,
    BLEND: 0x0be2,
    ONE: 1,
    TRIANGLES: 0x0004,

    // Shaders & Programs
    createShader: vi.fn((type: number) => ({ type })),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    getShaderInfoLog: vi.fn(() => ''),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({ id: Math.random() })),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    getProgramInfoLog: vi.fn(() => ''),
    deleteProgram: vi.fn(),
    useProgram: vi.fn((prog: object | null) => {
      currentProgram = prog;
    }),

    // VAO / VBO
    createVertexArray: vi.fn(() => ({ vao: true })),
    bindVertexArray: vi.fn(),
    deleteVertexArray: vi.fn(),
    createBuffer: vi.fn(() => ({ buf: true })),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    deleteBuffer: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),

    // Uniforms
    getUniformLocation: vi.fn((_prog: object, name: string) => {
      const loc = { name, prog: currentProgram };
      uniformsByName.set(loc, name);
      return loc;
    }),
    uniform1i: vi.fn((loc: object | null, v: number) => {
      if (loc) uniformValues.set(uniformsByName.get(loc) ?? '', [v]);
    }),
    uniform1f: vi.fn((loc: object | null, v: number) => {
      if (loc) uniformValues.set(uniformsByName.get(loc) ?? '', [v]);
    }),
    uniform2f: vi.fn((loc: object | null, x: number, y: number) => {
      if (loc) uniformValues.set(uniformsByName.get(loc) ?? '', [x, y]);
    }),
    uniform3f: vi.fn((loc: object | null, x: number, y: number, z: number) => {
      if (loc) uniformValues.set(uniformsByName.get(loc) ?? '', [x, y, z]);
    }),
    uniform4f: vi.fn((loc: object | null, x: number, y: number, z: number, w: number) => {
      if (loc) uniformValues.set(uniformsByName.get(loc) ?? '', [x, y, z, w]);
    }),

    // Textures
    createTexture: vi.fn(() => {
      const tex = { id: nextTexId++ };
      allocatedTextures.add(tex);
      return tex;
    }),
    deleteTexture: vi.fn((tex: object | null) => {
      if (tex) {
        allocatedTextures.delete(tex);
        deletedTextures.push(tex);
      }
    }),
    activeTexture: vi.fn(),
    bindTexture: vi.fn((_target: number, tex: object | null) => {
      currentBoundTexture = tex;
    }),
    texParameteri: vi.fn(),
    pixelStorei: vi.fn(),
    texImage2D: vi.fn(
      (
        _target: number,
        _level: number,
        internalFormat: number,
        width: number,
        height: number,
        _border: number,
        format: number,
        type: number
      ) => {
        uploads.push({ internalFormat, width, height, format, type });
      }
    ),

    // State & Drawing
    viewport: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(),
    enable: vi.fn((cap: number) => {
      if (cap === 0x0be2) currentBlendEnabled = true;
    }),
    disable: vi.fn((cap: number) => {
      if (cap === 0x0be2) currentBlendEnabled = false;
    }),
    blendFunc: vi.fn((src: number, dst: number) => {
      currentBlendSrc = src;
      currentBlendDst = dst;
    }),
    drawArrays: vi.fn(() => {
      draws.push({
        tileRect: [...(uniformValues.get('u_tileRect') ?? [])],
        uvRect: [...(uniformValues.get('u_uvRect') ?? [0, 0, 1, 1])],
        blendEnabled: currentBlendEnabled,
        blendSrc: currentBlendSrc,
        blendDst: currentBlendDst,
        boundTexture: currentBoundTexture,
      });
    }),
    getExtension: vi.fn(() => null),
  };

    return {
      gl: gl as unknown as WebGL2RenderingContext,
      spies: gl,
      allocatedTextures,
      deletedTextures,
      uploads,
      draws,
      uniformValues,
      resetDraws() {
        draws.length = 0;
      },
    };
}

function createFakeTileCache(): TileCacheLike & {
  abortForSlide: ReturnType<typeof vi.fn>;
  getOrFetch: ReturnType<typeof vi.fn>;
} {
  const store = new Map<string, DecodedTile>();
  const abortForSlide = vi.fn();
  const getOrFetch = vi.fn(
    (
      _slideId: string,
      _req: TileRequest,
      fetcher: (signal: AbortSignal) => Promise<DecodedTile>,
      externalSignal?: AbortSignal
    ) => {
      const controller = new AbortController();
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort();
        } else {
          externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
        }
      }
      return fetcher(controller.signal);
    }
  );
  return {
    get: (k) => store.get(k),
    set: (k, v) => {
      store.set(k, v);
    },
    getOrFetch,
    abortForSlide,
    evictForSlide: vi.fn(),
    clear: vi.fn(() => store.clear()),
    getStats: () => ({ bytes: 0, entries: store.size, activeRequests: 0 }),
  };
}

function makeLevels(tileSize = 64): PyramidLevel[] {
  return [
    { level: 0, width: tileSize * 2, height: tileSize * 2, tileWidth: tileSize, tileHeight: tileSize, downsample: 1, cols: 2, rows: 2 },
    { level: 1, width: tileSize, height: tileSize, tileWidth: tileSize, tileHeight: tileSize, downsample: 2, cols: 1, rows: 1 },
  ];
}

function makeRgbaTile(size = 64): DecodedTile {
  return {
    width: size,
    height: size,
    channels: 4,
    dtype: 'uint8',
    data: new Uint8Array(size * size * 4),
    byteLength: size * size * 4,
  };
}

function makeUint16Tile(size = 64): DecodedTile {
  return {
    width: size,
    height: size,
    channels: 1,
    dtype: 'uint16',
    data: new Uint16Array(size * size),
    byteLength: size * size * 2,
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

function makeSlide(
  id: string,
  renderMode: 'brightfield' | 'fluorescence',
  dtype: 'uint8' | 'uint16',
  getTile: (req: TileRequest, signal?: AbortSignal) => Promise<DecodedTile>,
  tileSize = 64
): SlideSource {
  const levels = makeLevels(tileSize);
  return {
    id,
    engine: 'synthetic',
    metadata: {
      name: id,
      formatLabel: 'Test',
      width: levels[0].width,
      height: levels[0].height,
      levels,
      renderMode,
      dtype,
      channels:
        renderMode === 'fluorescence'
          ? [
              { index: 0, name: 'DAPI', defaultColor: [0, 120, 255] },
              { index: 1, name: 'CD3', defaultColor: [0, 255, 120] },
            ]
          : [],
      sizeZ: 1,
      sizeT: 1,
      associatedImages: [],
      properties: {},
    },
    getTile,
    getThumbnail: async () => null,
    close: async () => {},
  };
}

describe('WebGLTileRenderer', () => {
  it('Review Focus #5: aborts stale requests, frees all VRAM on slide switch, ignores late tiles, and disposes cleanly to 0 bytes', async () => {
    const mock = createMockWebGL2();
    const cache = createFakeTileCache();
    const canvas = document.createElement('canvas');
    const renderer = new WebGLTileRenderer(canvas, cache, { gl: mock.gl });

    const deferredA = new Map<string, ReturnType<typeof makeDeferred<DecodedTile>>>();
    const signalsA: AbortSignal[] = [];

    const slideA = makeSlide('slide-a', 'brightfield', 'uint8', (req, signal) => {
      if (signal) signalsA.push(signal);
      const key = `${req.level}:${req.col}:${req.row}`;
      if (req.level === 1 && req.col === 0 && req.row === 0) {
        return Promise.resolve(makeRgbaTile(64));
      }
      const d = makeDeferred<DecodedTile>();
      deferredA.set(key, d);
      return d.promise;
    });

    const slideB = makeSlide('slide-b', 'brightfield', 'uint8', () => Promise.resolve(makeRgbaTile(64)));

    renderer.resize(128, 128, 1);
    renderer.setSlide(slideA);

    // First render at coarse level 1 to allocate a real texture for slide-a
    renderer.setCamera({ centerX: 64, centerY: 64, zoom: 0.5, rotationRad: 0 });
    renderer.render();
    await flushMicrotasks();
    renderer.render();

    const statsBeforeSwitch = renderer.getGpuStats();
    expect(statsBeforeSwitch.textureCount).toBe(1);
    expect(statsBeforeSwitch.gpuBytes).toBe(64 * 64 * 4);
    expect(mock.allocatedTextures.size).toBe(1);

    // Now zoom to level 0 so pending requests for slide-a are in flight
    renderer.setCamera({ centerX: 64, centerY: 64, zoom: 1.0, rotationRad: 0 });
    renderer.render();
    expect(renderer.getGpuStats().pendingRequests).toBeGreaterThan(0);

    const pendingSignals = signalsA.slice(1); // skip resolved level-1 signal
    expect(pendingSignals.length).toBeGreaterThan(0);
    expect(pendingSignals.every((s) => !s.aborted)).toBe(true);

    const createsBeforeSwitch = mock.spies.createTexture.mock.calls.length;
    const uploadsBeforeSwitch = mock.uploads.length;

    // Immediately switch to slide-b while slide-a level-0 tiles are still pending
    renderer.setSlide(slideB);

    expect(cache.abortForSlide).toHaveBeenCalledWith('slide-a');
    expect(pendingSignals.every((s) => s.aborted)).toBe(true);
    expect(mock.spies.deleteTexture).toHaveBeenCalledTimes(1);
    expect(mock.allocatedTextures.size).toBe(0);
    expect(renderer.getGpuStats()).toEqual({
      textureCount: 0,
      gpuBytes: 0,
      pendingRequests: 0,
    });

    // Late resolution of slide-a's pending tiles must NOT allocate or upload textures
    for (const d of deferredA.values()) {
      d.resolve(makeRgbaTile(64));
    }
    await flushMicrotasks();

    expect(mock.spies.createTexture.mock.calls.length).toBe(createsBeforeSwitch);
    expect(mock.uploads.length).toBe(uploadsBeforeSwitch);
    expect(renderer.getGpuStats().textureCount).toBe(0);
    expect(renderer.getGpuStats().gpuBytes).toBe(0);

    // Load a texture for slide-b then dispose -> drops cleanly to 0
    renderer.setCamera({ centerX: 64, centerY: 64, zoom: 0.5, rotationRad: 0 });
    renderer.render();
    await flushMicrotasks();
    expect(renderer.getGpuStats().textureCount).toBe(1);

    renderer.dispose();
    expect(cache.abortForSlide).toHaveBeenCalledWith('slide-b');
    expect(mock.allocatedTextures.size).toBe(0);
    expect(renderer.getGpuStats()).toEqual({
      textureCount: 0,
      gpuBytes: 0,
      pendingRequests: 0,
    });
  });

  it('evicts oldest GPU textures via LRU when panning loads tiles beyond maxGpuBytes', async () => {
    const mock = createMockWebGL2();
    const cache = createFakeTileCache();
    const canvas = document.createElement('canvas');
    // Each 64x64 RGBA8 tile is 16,384 bytes -> cap at 2 tiles (32,768 bytes)
    const maxGpuBytes = 64 * 64 * 4 * 2;
    const renderer = new WebGLTileRenderer(canvas, cache, { gl: mock.gl, maxGpuBytes });

    const slide = makeSlide('lru-slide', 'brightfield', 'uint8', () => Promise.resolve(makeRgbaTile(64)));
    renderer.resize(64, 64, 1);
    renderer.setSlide(slide);

    const centers: Array<[number, number]> = [
      [32, 32],
      [96, 32],
      [32, 96],
      [96, 96],
    ];
    for (const [cx, cy] of centers) {
      renderer.setCamera({ centerX: cx, centerY: cy, zoom: 1.0, rotationRad: 0 });
      renderer.render();
      await flushMicrotasks();
    }

    const stats = renderer.getGpuStats();
    expect(stats.gpuBytes).toBeLessThanOrEqual(maxGpuBytes);
    expect(stats.textureCount).toBe(2);
    expect(mock.spies.deleteTexture).toHaveBeenCalledTimes(2);
    expect(mock.allocatedTextures.size).toBe(2);
  });

  it('renders cached level-1 parent tile as fallback while level-0 tiles are pending (and clips UV sub-rects for fluorescence)', async () => {
    const mock = createMockWebGL2();
    const cache = createFakeTileCache();
    const canvas = document.createElement('canvas');
    const renderer = new WebGLTileRenderer(canvas, cache, { gl: mock.gl });

    const pendingLevel0 = new Map<string, ReturnType<typeof makeDeferred<DecodedTile>>>();
    const slide = makeSlide('fallback-slide', 'fluorescence', 'uint16', (req) => {
      if (req.level === 1) {
        return Promise.resolve(makeUint16Tile(64));
      }
      const key = `${req.level}:${req.col}:${req.row}:${req.channel}`;
      const d = makeDeferred<DecodedTile>();
      pendingLevel0.set(key, d);
      return d.promise;
    });

    renderer.resize(128, 128, 1);
    renderer.setSlide(slide);
    renderer.setChannelConfigs([
      { index: 0, visible: true, color: [0, 128, 255], min: 0, max: 65535, gamma: 1, opacity: 1 },
      { index: 1, visible: false, color: [0, 255, 128], min: 0, max: 65535, gamma: 1, opacity: 1 },
    ]);

    // Step 1: cache level-1 tile on GPU
    renderer.setCamera({ centerX: 64, centerY: 64, zoom: 0.5, rotationRad: 0 });
    renderer.render();
    await flushMicrotasks();

    // Step 2: zoom into level 0 where all 4 child tiles are still pending
    mock.resetDraws();
    renderer.setCamera({ centerX: 64, centerY: 64, zoom: 1.0, rotationRad: 0 });
    renderer.render();

    // Should fall back to the cached level-1 tile for each missing quadrant without double-brightening
    expect(mock.draws.length).toBe(4);
    const uvRects = mock.draws.map((d) => d.uvRect.map((v) => Number(v.toFixed(2))));
    expect(uvRects).toContainEqual([0, 0, 0.5, 0.5]);
    expect(uvRects).toContainEqual([0.5, 0, 0.5, 0.5]);
    expect(uvRects).toContainEqual([0, 0.5, 0.5, 0.5]);
    expect(uvRects).toContainEqual([0.5, 0.5, 0.5, 0.5]);

    // Step 3: resolve one child tile (0,0) -> it draws full UV [0,0,1,1], remaining 3 use parent fallback
    pendingLevel0.get('0:0:0:0')?.resolve(makeUint16Tile(64));
    await flushMicrotasks();
    mock.resetDraws();
    renderer.render();
    expect(mock.draws.length).toBe(4);
    const fullDraws = mock.draws.filter(
      (d) => d.uvRect[0] === 0 && d.uvRect[1] === 0 && d.uvRect[2] === 1 && d.uvRect[3] === 1
    );
    expect(fullDraws.length).toBe(1);
    expect(fullDraws[0].tileRect).toEqual([0, 0, 64, 64]);
  });

  it('uploads 16-bit uint16 fluorescence tiles as R16UI/RED_INTEGER/UNSIGNED_SHORT and composites with additive ONE,ONE blending', async () => {
    const mock = createMockWebGL2();
    const cache = createFakeTileCache();
    const canvas = document.createElement('canvas');
    const renderer = new WebGLTileRenderer(canvas, cache, { gl: mock.gl });

    const slide = makeSlide('fluo-slide', 'fluorescence', 'uint16', () => Promise.resolve(makeUint16Tile(64)));
    renderer.resize(128, 128, 1);
    renderer.setSlide(slide);
    renderer.setChannelConfigs([
      { index: 0, visible: true, color: [0, 120, 255], min: 100, max: 40000, gamma: 1, opacity: 1 },
      { index: 1, visible: true, color: [0, 255, 120], min: 50, max: 30000, gamma: 1, opacity: 0.8 },
    ]);
    renderer.setCamera({ centerX: 64, centerY: 64, zoom: 0.5, rotationRad: 0 });
    renderer.render();
    await flushMicrotasks();

    expect(mock.uploads.length).toBe(2);
    for (const u of mock.uploads) {
      expect(u.internalFormat).toBe(mock.spies.R16UI);
      expect(u.format).toBe(mock.spies.RED_INTEGER);
      expect(u.type).toBe(mock.spies.UNSIGNED_SHORT);
      expect(u.width).toBe(64);
      expect(u.height).toBe(64);
    }

    // Must use NEAREST filtering for integer R16UI textures
    expect(mock.spies.texParameteri).toHaveBeenCalledWith(
      mock.spies.TEXTURE_2D,
      mock.spies.TEXTURE_MIN_FILTER,
      mock.spies.NEAREST
    );
    expect(mock.spies.texParameteri).toHaveBeenCalledWith(
      mock.spies.TEXTURE_2D,
      mock.spies.TEXTURE_MAG_FILTER,
      mock.spies.NEAREST
    );

    mock.resetDraws();
    renderer.render();
    expect(mock.draws.length).toBe(2);
    expect(mock.spies.enable).toHaveBeenCalledWith(mock.spies.BLEND);
    expect(mock.spies.blendFunc).toHaveBeenCalledWith(mock.spies.ONE, mock.spies.ONE);
    for (const d of mock.draws) {
      expect(d.blendEnabled).toBe(true);
      expect(d.blendSrc).toBe(mock.spies.ONE);
      expect(d.blendDst).toBe(mock.spies.ONE);
    }
  });

  it('aborts stale in-flight fetches on setZIndex and when panning off-screen', async () => {
    const mock = createMockWebGL2();
    const cache = createFakeTileCache();
    const canvas = document.createElement('canvas');
    const renderer = new WebGLTileRenderer(canvas, cache, { gl: mock.gl });

    const requests: Array<{ req: TileRequest; signal?: AbortSignal; deferred: ReturnType<typeof makeDeferred<DecodedTile>> }> = [];
    const slide = makeSlide('z-slide', 'brightfield', 'uint8', (req, signal) => {
      const deferred = makeDeferred<DecodedTile>();
      requests.push({ req, signal, deferred });
      return deferred.promise;
    });

    renderer.resize(64, 64, 1);
    renderer.setSlide(slide);
    renderer.setCamera({ centerX: 32, centerY: 32, zoom: 1.0, rotationRad: 0 });
    renderer.render(); // requests level-0 tile (0,0) at z=0
    expect(requests.length).toBe(1);
    const z0Req = requests[0];

    // Change Z-slice before z=0 finishes -> aborts z=0 request and ignores late resolve
    renderer.setZIndex(1);
    expect(z0Req.signal?.aborted).toBe(true);
    z0Req.deferred.resolve(makeRgbaTile(64));
    await flushMicrotasks();
    expect(renderer.getGpuStats().textureCount).toBe(0);

    // Render tile (0,0) at z=1, then pan off-slide -> aborts off-screen request
    renderer.render();
    expect(requests.length).toBe(2);
    const z1Req = requests[1];
    expect(z1Req.signal?.aborted).toBe(false);

    renderer.setCamera({ centerX: 5000, centerY: 5000, zoom: 1.0, rotationRad: 0 });
    renderer.render();
    expect(z1Req.signal?.aborted).toBe(true);
    expect(renderer.getGpuStats().pendingRequests).toBe(0);
  });

  it('normalizes u_min/u_max for R8 fluorescence and keeps raw values for R32F', async () => {
    const mock = createMockWebGL2();
    const cache = createFakeTileCache();
    const canvas = document.createElement('canvas');
    const renderer = new WebGLTileRenderer(canvas, cache, { gl: mock.gl });

    const r8Slide = makeSlide('r8-slide', 'fluorescence', 'uint8', () =>
      Promise.resolve({
        width: 64,
        height: 64,
        channels: 1,
        dtype: 'uint8',
        data: new Uint8Array(64 * 64),
        byteLength: 64 * 64,
      })
    );

    renderer.resize(128, 128, 1);
    renderer.setSlide(r8Slide);
    renderer.setChannelConfigs([
      { index: 0, visible: true, color: [255, 255, 255], min: 51, max: 204, gamma: 1, opacity: 1 },
    ]);
    renderer.setCamera({ centerX: 64, centerY: 64, zoom: 0.5, rotationRad: 0 });
    renderer.render();
    await flushMicrotasks();
    renderer.render();

    expect(mock.uploads[0].internalFormat).toBe(mock.spies.R8);
    expect(mock.uniformValues.get('u_min')?.[0]).toBeCloseTo(51 / 255, 6);
    expect(mock.uniformValues.get('u_max')?.[0]).toBeCloseTo(204 / 255, 6);

    const r32Slide = makeSlide('r32-slide', 'fluorescence', 'uint8', () =>
      Promise.resolve({
        width: 64,
        height: 64,
        channels: 1,
        dtype: 'float32',
        data: new Float32Array(64 * 64),
        byteLength: 64 * 64 * 4,
      })
    );
    renderer.setSlide(r32Slide);
    renderer.setChannelConfigs([
      { index: 0, visible: true, color: [255, 0, 0], min: -0.5, max: 12.5, gamma: 1, opacity: 1 },
    ]);
    renderer.render();
    await flushMicrotasks();
    renderer.render();

    expect(mock.uploads[1].internalFormat).toBe(mock.spies.R32F);
    expect(mock.uniformValues.get('u_min')?.[0]).toBeCloseTo(-0.5, 6);
    expect(mock.uniformValues.get('u_max')?.[0]).toBeCloseTo(12.5, 6);

    const rgbaFluoSlide = makeSlide('rgba-fluo-slide', 'fluorescence', 'uint8', () =>
      Promise.resolve({
        width: 64,
        height: 64,
        channels: 4,
        dtype: 'uint8',
        data: new Uint8Array(64 * 64 * 4),
        byteLength: 64 * 64 * 4,
      })
    );
    renderer.setSlide(rgbaFluoSlide);
    renderer.setChannelConfigs([
      { index: 0, visible: true, color: [0, 255, 255], min: 51, max: 204, gamma: 1, opacity: 1 },
    ]);
    renderer.render();
    await flushMicrotasks();
    renderer.render();

    expect(mock.uploads[2].internalFormat).toBe(mock.spies.RGBA8);
    expect(mock.uniformValues.get('u_min')?.[0]).toBeCloseTo(51 / 255, 6);
    expect(mock.uniformValues.get('u_max')?.[0]).toBeCloseTo(204 / 255, 6);
  });

  it('skips onTilesUpdated when createTexture fails or data shape is unsupported, and does not infinitely retry permanent fetch failures', async () => {
    const mock = createMockWebGL2();
    const cache = createFakeTileCache();
    const canvas = document.createElement('canvas');
    const onTilesUpdated = vi.fn();
    const renderer = new WebGLTileRenderer(canvas, cache, { gl: mock.gl, onTilesUpdated });

    // 1. gl.createTexture() returns null (e.g., WebGL context loss) -> onTilesUpdated NOT called
    mock.spies.createTexture.mockReturnValueOnce(null as unknown as { id: number });
    const nullTexSlide = makeSlide('null-tex', 'brightfield', 'uint8', () => Promise.resolve(makeRgbaTile(64)));
    renderer.resize(64, 64, 1);
    renderer.setSlide(nullTexSlide);
    renderer.setCamera({ centerX: 32, centerY: 32, zoom: 1.0, rotationRad: 0 });
    renderer.render();
    await flushMicrotasks();
    expect(onTilesUpdated).not.toHaveBeenCalled();
    expect(renderer.getGpuStats().textureCount).toBe(0);

    // 2. Unsupported tile data shape -> recorded in failedTiles, no onTilesUpdated, no retry on next render
    const badGetTile = vi.fn(() =>
      Promise.resolve({
        width: 64,
        height: 64,
        channels: 1 as const,
        dtype: 'uint8' as const,
        data: 'invalid-payload' as unknown as Uint8Array,
        byteLength: 64 * 64,
      })
    );
    const badSlide = makeSlide('bad-data', 'brightfield', 'uint8', badGetTile);
    renderer.setSlide(badSlide);
    renderer.render();
    await flushMicrotasks();
    expect(badGetTile).toHaveBeenCalledTimes(1);
    expect(onTilesUpdated).not.toHaveBeenCalled();

    renderer.render();
    await flushMicrotasks();
    expect(badGetTile).toHaveBeenCalledTimes(1);

    // 3. Permanent decode/IO error -> recorded in failedTiles until setZIndex/setSlide clears it
    const failGetTile = vi.fn(() => Promise.reject(new Error('corrupt tile')));
    const failSlide = makeSlide('fail-slide', 'brightfield', 'uint8', failGetTile);
    renderer.setSlide(failSlide);
    renderer.render();
    await flushMicrotasks();
    expect(failGetTile).toHaveBeenCalledTimes(1);

    renderer.render();
    await flushMicrotasks();
    expect(failGetTile).toHaveBeenCalledTimes(1);

    // Switching Z clears failedTiles so the new Z-slice fetches cleanly
    renderer.setZIndex(1);
    renderer.render();
    await flushMicrotasks();
    expect(failGetTile).toHaveBeenCalledTimes(2);
  });

  it('expands 1-channel uint16 brightfield tiles to RGBA8 instead of uploading integer R16UI', async () => {
    const mock = createMockWebGL2();
    const cache = createFakeTileCache();
    const canvas = document.createElement('canvas');
    const renderer = new WebGLTileRenderer(canvas, cache, { gl: mock.gl });

    const data = new Uint16Array(64 * 64);
    data.fill(0xab00); // >> 8 = 0xab (171)
    const bf16Slide = makeSlide('bf16', 'brightfield', 'uint16', () =>
      Promise.resolve({
        width: 64,
        height: 64,
        channels: 1,
        dtype: 'uint16',
        data,
        byteLength: data.byteLength,
      })
    );

    renderer.resize(128, 128, 1);
    renderer.setSlide(bf16Slide);
    renderer.setCamera({ centerX: 64, centerY: 64, zoom: 0.5, rotationRad: 0 });
    renderer.render();
    await flushMicrotasks();

    expect(mock.uploads.length).toBe(1);
    expect(mock.uploads[0].internalFormat).toBe(mock.spies.RGBA8);
    expect(mock.uploads[0].format).toBe(mock.spies.RGBA);
    expect(mock.uploads[0].type).toBe(mock.spies.UNSIGNED_BYTE);
    expect(renderer.getGpuStats().gpuBytes).toBe(64 * 64 * 4);
  });

  it('enforces 3-tier priority eviction (off-screen before fallback before target) and prevents self-eviction/thrashing with onTilesUpdated render loops at 2.5x tileBytes', async () => {
    const canvas = document.createElement('canvas');
    const tileBytes = 64 * 64 * 4;

    // Part A: Tier 1 (off-screen) evicted before Tier 2 (fallback parent) when a new target arrives
    const tierMock = createMockWebGL2();
    const tierRenderer = new WebGLTileRenderer(canvas, createFakeTileCache(), {
      gl: tierMock.gl,
      maxGpuBytes: tileBytes * 2,
    });
    const tierDeferred = new Map<string, ReturnType<typeof makeDeferred<DecodedTile>>>();
    const tierSlide = makeSlide('tier-slide', 'brightfield', 'uint8', (req) => {
      if (req.level === 1 || (req.level === 0 && req.col === 1 && req.row === 1)) {
        return Promise.resolve(makeRgbaTile(64));
      }
      const d = makeDeferred<DecodedTile>();
      tierDeferred.set(`${req.col}:${req.row}`, d);
      return d.promise;
    });
    tierRenderer.resize(64, 64, 1);
    tierRenderer.setSlide(tierSlide);
    // Load parent level-1 tile (tex #0)
    tierRenderer.setCamera({ centerX: 64, centerY: 64, zoom: 0.5, rotationRad: 0 });
    tierRenderer.render();
    await flushMicrotasks();
    const parentTexA = tierMock.spies.createTexture.mock.results[0].value as object;

    // Load off-screen level-0 tile (1,1) (tex #1)
    tierRenderer.setCamera({ centerX: 96, centerY: 96, zoom: 1.0, rotationRad: 0 });
    tierRenderer.render();
    await flushMicrotasks();
    const offscreenTex = tierMock.spies.createTexture.mock.results[1].value as object;

    // Pan to (0,0) where (1,1) is off-screen and level-1 parent is drawn as fallback
    tierRenderer.setCamera({ centerX: 32, centerY: 32, zoom: 1.0, rotationRad: 0 });
    tierRenderer.render();
    tierDeferred.get('0:0')?.resolve(makeRgbaTile(64));
    await flushMicrotasks();

    expect(tierMock.deletedTextures).toContain(offscreenTex);
    expect(tierMock.deletedTextures).not.toContain(parentTexA);
    expect(tierRenderer.getGpuStats().gpuBytes).toBe(tileBytes * 2);

    // Part B: Regression for Fix Round 2 — onTilesUpdated triggers render() between arrivals
    // with non-integer-multiple maxGpuBytes = Math.floor(2.5 * tileBytes), 4 visible tiles + 1 fallback parent.
    const thrashMock = createMockWebGL2();
    const nonMultipleMax = Math.floor(2.5 * tileBytes);
    const thrashDeferred = new Map<string, ReturnType<typeof makeDeferred<DecodedTile>>>();
    const thrashGetTile = vi.fn((req: TileRequest) => {
      if (req.level === 1) {
        return Promise.resolve(makeRgbaTile(64));
      }
      const key = `${req.col}:${req.row}`;
      const d = makeDeferred<DecodedTile>();
      thrashDeferred.set(key, d);
      return d.promise;
    });
    let thrashRenderer!: WebGLTileRenderer;
    const onTilesUpdated = vi.fn(() => {
      thrashRenderer.render();
    });
    thrashRenderer = new WebGLTileRenderer(canvas, createFakeTileCache(), {
      gl: thrashMock.gl,
      maxGpuBytes: nonMultipleMax,
      onTilesUpdated,
    });
    const thrashSlide = makeSlide('thrash-2p5', 'brightfield', 'uint8', thrashGetTile);

    // Cache level-1 fallback parent first
    thrashRenderer.resize(128, 128, 1);
    thrashRenderer.setSlide(thrashSlide);
    thrashRenderer.setCamera({ centerX: 64, centerY: 64, zoom: 0.5, rotationRad: 0 });
    thrashRenderer.render();
    await flushMicrotasks();
    const parentTexB = thrashMock.spies.createTexture.mock.results[0].value as object;

    // Zoom to level-0 where 4 tiles are visible; budget allows at most 2 target tiles
    thrashRenderer.setCamera({ centerX: 64, centerY: 64, zoom: 1.0, rotationRad: 0 });
    thrashRenderer.render();
    expect(thrashDeferred.size).toBe(2);

    const orderedKeys = Array.from(thrashDeferred.keys());
    // Resolve first target tile -> triggers onTilesUpdated() -> render(), zero self-eviction
    thrashDeferred.get(orderedKeys[0])?.resolve(makeRgbaTile(64));
    await flushMicrotasks();
    const firstTargetTex = thrashMock.spies.createTexture.mock.results[1].value as object;
    expect(thrashMock.deletedTextures).not.toContain(firstTargetTex);
    expect(thrashRenderer.getGpuStats().gpuBytes).toBeLessThanOrEqual(nonMultipleMax);

    // Resolve second target tile -> Tier 2 evicts fallback parent instead of either target tile!
    thrashDeferred.get(orderedKeys[1])?.resolve(makeRgbaTile(64));
    await flushMicrotasks();
    const secondTargetTex = thrashMock.spies.createTexture.mock.results[2].value as object;
    expect(thrashMock.deletedTextures).toContain(parentTexB);
    expect(thrashMock.deletedTextures).not.toContain(firstTargetTex);
    expect(thrashMock.deletedTextures).not.toContain(secondTargetTex);
    expect(thrashRenderer.getGpuStats().textureCount).toBe(2);
    expect(thrashRenderer.getGpuStats().gpuBytes).toBe(tileBytes * 2);
    expect(thrashRenderer.getGpuStats().gpuBytes).toBeLessThanOrEqual(nonMultipleMax);

    // Subsequent renders must NOT schedule additional requests (zero thrash loop)
    const totalCalls = thrashGetTile.mock.calls.length;
    const totalUpdates = onTilesUpdated.mock.calls.length;
    expect(totalCalls).toBe(3); // 1 parent + 2 target tiles
    thrashRenderer.render();
    await flushMicrotasks();
    expect(thrashGetTile.mock.calls.length).toBe(totalCalls);
    expect(onTilesUpdated.mock.calls.length).toBe(totalUpdates);

    // Part C: Tile budget exceeding maxGpuBytes is skipped upfront without fetching, allocating, or retrying
    const tinyMock = createMockWebGL2();
    const tinyGetTile = vi.fn(() => Promise.resolve(makeRgbaTile(64)));
    const tinyOnUpdated = vi.fn();
    const tinyRenderer = new WebGLTileRenderer(canvas, createFakeTileCache(), {
      gl: tinyMock.gl,
      maxGpuBytes: 1024,
      onTilesUpdated: tinyOnUpdated,
    });
    tinyRenderer.resize(64, 64, 1);
    tinyRenderer.setSlide(makeSlide('oversized-tile', 'brightfield', 'uint8', tinyGetTile));
    tinyRenderer.setCamera({ centerX: 32, centerY: 32, zoom: 1.0, rotationRad: 0 });
    tinyRenderer.render();
    await flushMicrotasks();
    tinyRenderer.render();
    await flushMicrotasks();
    expect(tinyGetTile).not.toHaveBeenCalled();
    expect(tinyMock.spies.createTexture).not.toHaveBeenCalled();
    expect(tinyOnUpdated).not.toHaveBeenCalled();
  });
});
