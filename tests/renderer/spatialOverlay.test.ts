import { describe, expect, it, vi } from 'vitest';
import {
  buildPolygonLineSegments,
  SPATIAL_GENE_PALETTE,
  WebGLSpatialOverlay,
  type SpatialOverlayRenderOptions,
} from '../../src/renderer/spatialOverlay';
import { exportViewportSnapshot } from '../../src/renderer/snapshot';

interface DrawCallRecord {
  mode: number;
  first: number;
  count: number;
  program: object | null;
  uniforms: Map<string, number[]>;
}

interface BufferDataRecord {
  buffer: object | null;
  data: ArrayBufferView | null;
  usage: number;
}

function createMockWebGL2() {
  let nextProgId = 1;
  let nextBufId = 1;
  let nextVaoId = 1;

  const allocatedBuffers = new Set<object>();
  const deletedBuffers: object[] = [];
  const allocatedVaos = new Set<object>();
  const deletedVaos: object[] = [];
  const allocatedPrograms = new Set<object>();
  const deletedPrograms: object[] = [];
  const draws: DrawCallRecord[] = [];
  const bufferUploads: BufferDataRecord[] = [];
  const shaderSources: string[] = [];

  const uniformLocMeta = new Map<object, { name: string; prog: object }>();
  const uniformValuesByProg = new Map<object, Map<string, number[]>>();

  let currentProgram: object | null = null;
  let currentArrayBuffer: object | null = null;
  let currentBlendEnabled = false;
  let currentBlendSrcRgb = 0;
  let currentBlendDstRgb = 0;
  let currentBlendSrcAlpha = 0;
  let currentBlendDstAlpha = 0;

  function setUniform(loc: object | null, values: number[]) {
    if (!loc) return;
    const meta = uniformLocMeta.get(loc);
    if (!meta) return;
    let map = uniformValuesByProg.get(meta.prog);
    if (!map) {
      map = new Map<string, number[]>();
      uniformValuesByProg.set(meta.prog, map);
    }
    map.set(meta.name, values);
  }

  const gl = {
    // Constants
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    COLOR_BUFFER_BIT: 0x4000,
    BLEND: 0x0be2,
    ONE: 1,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    POINTS: 0x0000,
    LINES: 0x0001,

    // Shaders & Programs
    createShader: vi.fn((type: number) => ({ type })),
    shaderSource: vi.fn((_shader: object, src: string) => {
      shaderSources.push(src);
    }),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    getShaderInfoLog: vi.fn(() => ''),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => {
      const prog = { id: nextProgId++ };
      allocatedPrograms.add(prog);
      return prog;
    }),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    getProgramInfoLog: vi.fn(() => ''),
    deleteProgram: vi.fn((prog: object | null) => {
      if (prog) {
        allocatedPrograms.delete(prog);
        deletedPrograms.push(prog);
      }
    }),
    useProgram: vi.fn((prog: object | null) => {
      currentProgram = prog;
    }),

    // VAO / VBO
    createVertexArray: vi.fn(() => {
      const vao = { id: nextVaoId++ };
      allocatedVaos.add(vao);
      return vao;
    }),
    bindVertexArray: vi.fn(),
    deleteVertexArray: vi.fn((vao: object | null) => {
      if (vao) {
        allocatedVaos.delete(vao);
        deletedVaos.push(vao);
      }
    }),
    createBuffer: vi.fn(() => {
      const buf = { id: nextBufId++ };
      allocatedBuffers.add(buf);
      return buf;
    }),
    bindBuffer: vi.fn((_target: number, buf: object | null) => {
      currentArrayBuffer = buf;
    }),
    bufferData: vi.fn((_target: number, data: ArrayBufferView | null, usage: number) => {
      bufferUploads.push({
        buffer: currentArrayBuffer,
        data,
        usage,
      });
    }),
    deleteBuffer: vi.fn((buf: object | null) => {
      if (buf) {
        allocatedBuffers.delete(buf);
        deletedBuffers.push(buf);
      }
    }),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),

    // Uniforms
    getUniformLocation: vi.fn((prog: object, name: string) => {
      const loc = { prog, name };
      uniformLocMeta.set(loc, { name, prog });
      return loc;
    }),
    uniform1i: vi.fn((loc: object | null, v: number) => setUniform(loc, [v])),
    uniform1f: vi.fn((loc: object | null, v: number) => setUniform(loc, [v])),
    uniform2f: vi.fn((loc: object | null, x: number, y: number) => setUniform(loc, [x, y])),
    uniform3f: vi.fn((loc: object | null, x: number, y: number, z: number) => setUniform(loc, [x, y, z])),
    uniform4f: vi.fn((loc: object | null, x: number, y: number, z: number, w: number) =>
      setUniform(loc, [x, y, z, w])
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
      currentBlendSrcRgb = src;
      currentBlendDstRgb = dst;
      currentBlendSrcAlpha = src;
      currentBlendDstAlpha = dst;
    }),
    blendFuncSeparate: vi.fn(
      (srcRgb: number, dstRgb: number, srcAlpha: number, dstAlpha: number) => {
        currentBlendSrcRgb = srcRgb;
        currentBlendDstRgb = dstRgb;
        currentBlendSrcAlpha = srcAlpha;
        currentBlendDstAlpha = dstAlpha;
      }
    ),
    drawArrays: vi.fn((mode: number, first: number, count: number) => {
      const progUniforms = currentProgram ? uniformValuesByProg.get(currentProgram) : undefined;
      const cloned = new Map<string, number[]>();
      if (progUniforms) {
        for (const [k, v] of progUniforms.entries()) {
          cloned.set(k, [...v]);
        }
      }
      draws.push({
        mode,
        first,
        count,
        program: currentProgram,
        uniforms: cloned,
      });
    }),
  };

  return {
    gl: gl as unknown as WebGL2RenderingContext,
    spies: gl,
    allocatedBuffers,
    deletedBuffers,
    allocatedVaos,
    deletedVaos,
    allocatedPrograms,
    deletedPrograms,
    draws,
    bufferUploads,
    shaderSources,
    getBlendState: () => ({
      currentBlendEnabled,
      currentBlendSrcRgb,
      currentBlendDstRgb,
      currentBlendSrcAlpha,
      currentBlendDstAlpha,
    }),
    resetHistory: () => {
      draws.length = 0;
      bufferUploads.length = 0;
    },
  };
}

function makeDefaultOptions(
  overrides: Partial<SpatialOverlayRenderOptions> = {}
): SpatialOverlayRenderOptions {
  return {
    showTranscripts: true,
    showCellBoundaries: true,
    showNucleusBoundaries: true,
    showSpots: true,
    pointSizePx: 6,
    transcriptOpacity: 0.9,
    boundaryOpacity: 0.85,
    spotOpacity: 0.75,
    geneColorMap: new Map<number, [number, number, number]>([
      [0, [255, 0, 128]],
      [1, [0, 255, 200]],
    ]),
    ...overrides,
  };
}

describe('SPATIAL_GENE_PALETTE', () => {
  it('provides 32 distinct RGB tuples within 0..255', () => {
    expect(SPATIAL_GENE_PALETTE).toHaveLength(32);
    const uniqueKeys = new Set<string>();
    for (const [r, g, b] of SPATIAL_GENE_PALETTE) {
      expect(r).toBeGreaterThanOrEqual(0);
      expect(r).toBeLessThanOrEqual(255);
      expect(g).toBeGreaterThanOrEqual(0);
      expect(g).toBeLessThanOrEqual(255);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThanOrEqual(255);
      uniqueKeys.add(`${r},${g},${b}`);
    }
    expect(uniqueKeys.size).toBe(32);
  });
});

describe('buildPolygonLineSegments', () => {
  it('closes a 4-vertex square into 4 line segments (16 floats)', () => {
    const offsets = new Uint32Array([0, 4]);
    const xy = new Float32Array([
      0, 0,
      10, 0,
      10, 20,
      0, 20,
    ]);
    const segs = buildPolygonLineSegments(offsets, xy, 1);
    expect(Array.from(segs)).toEqual([
      0, 0, 10, 0,
      10, 0, 10, 20,
      10, 20, 0, 20,
      0, 20, 0, 0,
    ]);
  });

  it('skips 0-vertex and 1-vertex degenerate polygons cleanly', () => {
    // Poly 0: empty [0,0), Poly 1: 1-vertex [0,1), Poly 2: triangle [1,4), Poly 3: empty [4,4)
    const offsets = new Uint32Array([0, 0, 1, 4, 4]);
    const xy = new Float32Array([
      99, 99, // degenerate single vertex
      1, 2,
      3, 4,
      5, 6,
    ]);
    const segs = buildPolygonLineSegments(offsets, xy, 4);
    expect(Array.from(segs)).toEqual([
      1, 2, 3, 4,
      3, 4, 5, 6,
      5, 6, 1, 2,
    ]);
  });

  it('returns empty Float32Array for empty or truncated inputs', () => {
    expect(buildPolygonLineSegments(new Uint32Array([]), new Float32Array([]), 0).length).toBe(0);
    expect(buildPolygonLineSegments(new Uint32Array([0]), new Float32Array([1, 2, 3, 4]), 1).length).toBe(0);
    expect(buildPolygonLineSegments(new Uint32Array([0, 3]), new Float32Array([1, 2]), 1).length).toBe(0);
  });
});

describe('WebGLSpatialOverlay', () => {
  it('requests a transparent premultiplied WebGL2 context when not injected and clears to (0,0,0,0)', () => {
    const mock = createMockWebGL2();
    const canvas = document.createElement('canvas');
    const getContextSpy = vi.spyOn(canvas, 'getContext').mockReturnValue(mock.gl as never);

    const overlay = new WebGLSpatialOverlay(canvas);
    expect(getContextSpy).toHaveBeenCalledWith('webgl2', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });

    overlay.resize(640, 480, 2);
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(960);
    expect(mock.spies.viewport).toHaveBeenCalledWith(0, 0, 1280, 960);

    overlay.render();
    expect(mock.spies.clearColor).toHaveBeenCalledWith(0, 0, 0, 0);
    expect(mock.spies.clear).toHaveBeenCalledWith(mock.spies.COLOR_BUFFER_BIT);
    expect(mock.spies.enable).toHaveBeenCalledWith(mock.spies.BLEND);
    expect(mock.spies.blendFuncSeparate).toHaveBeenCalledWith(
      mock.spies.SRC_ALPHA,
      mock.spies.ONE_MINUS_SRC_ALPHA,
      mock.spies.ONE,
      mock.spies.ONE_MINUS_SRC_ALPHA
    );
    expect(mock.getBlendState()).toEqual({
      currentBlendEnabled: true,
      currentBlendSrcRgb: mock.spies.SRC_ALPHA,
      currentBlendDstRgb: mock.spies.ONE_MINUS_SRC_ALPHA,
      currentBlendSrcAlpha: mock.spies.ONE,
      currentBlendDstAlpha: mock.spies.ONE_MINUS_SRC_ALPHA,
    });

    overlay.dispose();
  });

  it('uses exact camera rotation & NDC math matching WebGLTileRenderer', () => {
    const mock = createMockWebGL2();
    const canvas = document.createElement('canvas');
    const overlay = new WebGLSpatialOverlay(canvas, { gl: mock.gl });

    const vertexShaders = mock.shaderSources.filter((src) => src.includes('gl_Position'));
    expect(vertexShaders).toHaveLength(3);
    for (const vs of vertexShaders) {
      expect(vs).toContain('rel.x * c - rel.y * s');
      expect(vs).toContain('rel.x * s + rel.y * c');
      expect(vs).toContain('(screen.x / max(u_viewportSize.x, 1.0)) * 2.0 - 1.0');
      expect(vs).toContain('1.0 - (screen.y / max(u_viewportSize.y, 1.0)) * 2.0');
    }

    overlay.dispose();
  });

  it('draws transcripts with gl.POINTS and updates colors when geneColorMap changes without losing positions', () => {
    const mock = createMockWebGL2();
    const canvas = document.createElement('canvas');
    const overlay = new WebGLSpatialOverlay(canvas, { gl: mock.gl });

    overlay.resize(800, 600, 1.5);
    overlay.setCamera({ centerX: 100, centerY: 200, zoom: 2.5, rotationRad: 0.3 });
    overlay.setOptions(makeDefaultOptions({ showCellBoundaries: false, showNucleusBoundaries: false, showSpots: false }));

    overlay.setTranscripts({
      returnedCount: 3,
      x: new Float32Array([10, 20, 30]),
      y: new Float32Array([40, 50, 60]),
      geneIdx: new Uint16Array([0, 1, 32]), // 32 wraps to SPATIAL_GENE_PALETTE[0]
    });

    expect(overlay.getStats().transcriptCount).toBe(3);
    expect(overlay.getStats().bufferCount).toBe(2);

    const posUpload = mock.bufferUploads[0]?.data as Float32Array;
    expect(Array.from(posUpload)).toEqual([10, 40, 20, 50, 30, 60]);

    const colorUpload1 = mock.bufferUploads[1]?.data as Float32Array;
    expect(colorUpload1[0]).toBeCloseTo(1.0);
    expect(colorUpload1[1]).toBeCloseTo(0.0);
    expect(colorUpload1[2]).toBeCloseTo(128 / 255);
    expect(colorUpload1[3]).toBeCloseTo(0.0);
    expect(colorUpload1[4]).toBeCloseTo(1.0);
    expect(colorUpload1[5]).toBeCloseTo(200 / 255);
    expect(colorUpload1[6]).toBeCloseTo(SPATIAL_GENE_PALETTE[0][0] / 255);
    expect(colorUpload1[7]).toBeCloseTo(SPATIAL_GENE_PALETTE[0][1] / 255);
    expect(colorUpload1[8]).toBeCloseTo(SPATIAL_GENE_PALETTE[0][2] / 255);

    mock.resetHistory();
    overlay.render();

    expect(mock.draws).toHaveLength(1);
    expect(mock.draws[0].mode).toBe(mock.spies.POINTS);
    expect(mock.draws[0].count).toBe(3);
    expect(mock.draws[0].uniforms.get('u_camCenter')).toEqual([100, 200]);
    expect(mock.draws[0].uniforms.get('u_camZoom')).toEqual([2.5]);
    expect(mock.draws[0].uniforms.get('u_camRotation')).toEqual([0.3]);
    expect(mock.draws[0].uniforms.get('u_viewportSize')).toEqual([800, 600]);
    expect(mock.draws[0].uniforms.get('u_pointSizePx')).toEqual([6]);
    expect(mock.draws[0].uniforms.get('u_dpr')).toEqual([1.5]);
    expect(mock.draws[0].uniforms.get('u_opacity')).toEqual([0.9]);

    // Update geneColorMap with a new Map -> re-uploads ONLY color VBO, keeps pos VBO & buffer count
    const createsBefore = mock.spies.createBuffer.mock.calls.length;
    const deletesBefore = mock.spies.deleteBuffer.mock.calls.length;
    mock.resetHistory();

    overlay.setOptions(
      makeDefaultOptions({
        showCellBoundaries: false,
        showNucleusBoundaries: false,
        showSpots: false,
        geneColorMap: new Map<number, [number, number, number]>([
          [0, [0, 128, 255]],
          [1, [255, 255, 0]],
        ]),
      })
    );
    overlay.render();

    expect(mock.spies.createBuffer.mock.calls.length).toBe(createsBefore);
    expect(mock.spies.deleteBuffer.mock.calls.length).toBe(deletesBefore);
    expect(mock.bufferUploads).toHaveLength(1);
    const colorUpload2 = mock.bufferUploads[0]?.data as Float32Array;
    expect(colorUpload2[0]).toBeCloseTo(0);
    expect(colorUpload2[1]).toBeCloseTo(128 / 255);
    expect(colorUpload2[2]).toBeCloseTo(1.0);
    expect(colorUpload2[3]).toBeCloseTo(1.0);
    expect(colorUpload2[4]).toBeCloseTo(1.0);
    expect(colorUpload2[5]).toBeCloseTo(0);

    // Mutate same Map instance in place and call setOptions -> still detected and re-uploaded
    const liveMap = new Map<number, [number, number, number]>([[0, [10, 20, 30]]]);
    overlay.setOptions(
      makeDefaultOptions({
        showCellBoundaries: false,
        showNucleusBoundaries: false,
        showSpots: false,
        geneColorMap: liveMap,
      })
    );
    overlay.render();
    mock.resetHistory();
    liveMap.set(0, [200, 100, 50]);
    overlay.setOptions(
      makeDefaultOptions({
        showCellBoundaries: false,
        showNucleusBoundaries: false,
        showSpots: false,
        geneColorMap: liveMap,
      })
    );
    overlay.render();
    expect(mock.bufferUploads).toHaveLength(1);
    const colorUpload3 = mock.bufferUploads[0]?.data as Float32Array;
    expect(colorUpload3[0]).toBeCloseTo(200 / 255);
    expect(colorUpload3[1]).toBeCloseTo(100 / 255);
    expect(colorUpload3[2]).toBeCloseTo(50 / 255);

    // Toggling showTranscripts off skips draw
    mock.resetHistory();
    overlay.setOptions(makeDefaultOptions({ showTranscripts: false }));
    overlay.render();
    expect(mock.draws).toHaveLength(0);

    overlay.dispose();
  });

  it('draws cell and nucleus boundaries with gl.LINES and exact segment vertex counts', () => {
    const mock = createMockWebGL2();
    const canvas = document.createElement('canvas');
    const overlay = new WebGLSpatialOverlay(canvas, { gl: mock.gl });

    overlay.resize(400, 300, 1);
    overlay.setOptions(
      makeDefaultOptions({
        showTranscripts: false,
        showSpots: false,
        showCellBoundaries: true,
        showNucleusBoundaries: true,
        boundaryOpacity: 0.7,
      })
    );

    // Cell: 1 square (4 segments -> 8 vertices)
    overlay.setCellBoundaries({
      polygonCount: 1,
      offsets: new Uint32Array([0, 4]),
      xy: new Float32Array([0, 0, 10, 0, 10, 10, 0, 10]),
    });

    // Nucleus: 1 triangle (3 segments -> 6 vertices)
    overlay.setNucleusBoundaries({
      polygonCount: 1,
      offsets: new Uint32Array([0, 3]),
      xy: new Float32Array([2, 2, 8, 2, 5, 8]),
    });

    expect(overlay.getStats()).toEqual({
      bufferCount: 2,
      transcriptCount: 0,
      cellSegmentCount: 4,
      nucleusSegmentCount: 3,
      spotCount: 0,
    });

    overlay.render();
    expect(mock.draws).toHaveLength(2);
    expect(mock.draws[0].mode).toBe(mock.spies.LINES);
    expect(mock.draws[0].count).toBe(8);
    expect(mock.draws[0].uniforms.get('u_color')?.[0]).toBeCloseTo(34 / 255);
    expect(mock.draws[0].uniforms.get('u_color')?.[1]).toBeCloseTo(211 / 255);
    expect(mock.draws[0].uniforms.get('u_color')?.[2]).toBeCloseTo(238 / 255);
    expect(mock.draws[0].uniforms.get('u_opacity')).toEqual([0.7]);

    expect(mock.draws[1].mode).toBe(mock.spies.LINES);
    expect(mock.draws[1].count).toBe(6);
    expect(mock.draws[1].uniforms.get('u_color')?.[0]).toBeCloseTo(250 / 255);
    expect(mock.draws[1].uniforms.get('u_color')?.[1]).toBeCloseTo(204 / 255);
    expect(mock.draws[1].uniforms.get('u_color')?.[2]).toBeCloseTo(21 / 255);
    expect(mock.draws[1].uniforms.get('u_opacity')).toEqual([0.7]);

    // Custom colors
    mock.resetHistory();
    overlay.setOptions(
      makeDefaultOptions({
        showTranscripts: false,
        showSpots: false,
        cellBoundaryColor: [255, 0, 0],
        nucleusBoundaryColor: [0, 255, 0],
      })
    );
    overlay.render();
    expect(mock.draws[0].uniforms.get('u_color')).toEqual([1, 0, 0]);
    expect(mock.draws[1].uniforms.get('u_color')).toEqual([0, 1, 0]);

    overlay.dispose();
  });

  it('draws Visium circular and Visium HD square spots with u_isSquareBin toggled accurately', () => {
    const mock = createMockWebGL2();
    const canvas = document.createElement('canvas');
    const overlay = new WebGLSpatialOverlay(canvas, { gl: mock.gl });

    overlay.resize(500, 500, 2);
    overlay.setCamera({ centerX: 50, centerY: 50, zoom: 1.5, rotationRad: 0 });
    overlay.setOptions(
      makeDefaultOptions({
        showTranscripts: false,
        showCellBoundaries: false,
        showNucleusBoundaries: false,
        showSpots: true,
        spotOpacity: 0.6,
      })
    );

    overlay.setSpots({
      returnedCount: 2,
      spotRadiusPx: 12,
      isSquareBin: false,
      x: new Float32Array([20, 80]),
      y: new Float32Array([30, 70]),
      inTissue: new Uint8Array([1, 0]),
    });

    expect(overlay.getStats().spotCount).toBe(2);
    expect(overlay.getStats().bufferCount).toBe(2);

    overlay.render();
    expect(mock.draws).toHaveLength(1);
    expect(mock.draws[0].mode).toBe(mock.spies.POINTS);
    expect(mock.draws[0].count).toBe(2);
    expect(mock.draws[0].uniforms.get('u_isSquareBin')).toEqual([0]);
    expect(mock.draws[0].uniforms.get('u_spotRadiusPx')).toEqual([12]);
    expect(mock.draws[0].uniforms.get('u_opacity')).toEqual([0.6]);
    expect(mock.draws[0].uniforms.get('u_color')?.[0]).toBeCloseTo(52 / 255);
    expect(mock.draws[0].uniforms.get('u_color')?.[1]).toBeCloseTo(211 / 255);
    expect(mock.draws[0].uniforms.get('u_color')?.[2]).toBeCloseTo(153 / 255);

    // Replace with Visium HD square bins
    mock.resetHistory();
    overlay.setSpots({
      returnedCount: 4,
      spotRadiusPx: 4,
      isSquareBin: true,
      x: new Float32Array([1, 2, 3, 4]),
      y: new Float32Array([5, 6, 7, 8]),
      inTissue: new Uint8Array([1, 1, 1, 0]),
    });

    overlay.render();
    expect(mock.draws).toHaveLength(1);
    expect(mock.draws[0].mode).toBe(mock.spies.POINTS);
    expect(mock.draws[0].count).toBe(4);
    expect(mock.draws[0].uniforms.get('u_isSquareBin')).toEqual([1]);
    expect(mock.draws[0].uniforms.get('u_spotRadiusPx')).toEqual([4]);

    overlay.dispose();
  });

  it('Review Focus #5: deletes old VBOs on replacement, null, clearData, and dispose with zero leaked GPU objects', () => {
    const mock = createMockWebGL2();
    const canvas = document.createElement('canvas');
    const overlay = new WebGLSpatialOverlay(canvas, { gl: mock.gl });

    const transcripts = {
      returnedCount: 2,
      x: new Float32Array([1, 2]),
      y: new Float32Array([3, 4]),
      geneIdx: new Uint16Array([0, 1]),
    };
    const poly = {
      polygonCount: 1,
      offsets: new Uint32Array([0, 3]),
      xy: new Float32Array([0, 0, 5, 0, 5, 5]),
    };
    const spots = {
      returnedCount: 1,
      spotRadiusPx: 10,
      isSquareBin: false,
      x: new Float32Array([1]),
      y: new Float32Array([2]),
      inTissue: new Uint8Array([1]),
    };

    // Repeated replacements must delete old buffers so allocatedBuffers never grows
    overlay.setTranscripts(transcripts);
    expect(mock.allocatedBuffers.size).toBe(2);
    overlay.setTranscripts(transcripts);
    expect(mock.deletedBuffers).toHaveLength(2);
    expect(mock.allocatedBuffers.size).toBe(2);

    overlay.setCellBoundaries(poly);
    expect(mock.allocatedBuffers.size).toBe(3);
    overlay.setCellBoundaries(poly);
    expect(mock.deletedBuffers).toHaveLength(3);
    expect(mock.allocatedBuffers.size).toBe(3);

    overlay.setNucleusBoundaries(poly);
    expect(mock.allocatedBuffers.size).toBe(4);
    overlay.setNucleusBoundaries(poly);
    expect(mock.deletedBuffers).toHaveLength(4);
    expect(mock.allocatedBuffers.size).toBe(4);

    overlay.setSpots(spots);
    expect(mock.allocatedBuffers.size).toBe(6);
    overlay.setSpots(spots);
    expect(mock.deletedBuffers).toHaveLength(6);
    expect(mock.allocatedBuffers.size).toBe(6);

    expect(overlay.getStats()).toEqual({
      bufferCount: 6,
      transcriptCount: 2,
      cellSegmentCount: 3,
      nucleusSegmentCount: 3,
      spotCount: 1,
    });

    // Passing null frees that layer cleanly
    overlay.setTranscripts(null);
    expect(mock.allocatedBuffers.size).toBe(4);
    expect(overlay.getStats().transcriptCount).toBe(0);
    expect(overlay.getStats().bufferCount).toBe(4);

    // clearData frees all remaining geometry VBOs
    overlay.clearData();
    expect(mock.allocatedBuffers.size).toBe(0);
    expect(overlay.getStats()).toEqual({
      bufferCount: 0,
      transcriptCount: 0,
      cellSegmentCount: 0,
      nucleusSegmentCount: 0,
      spotCount: 0,
    });

    // Re-upload and dispose -> deletes all VBOs, VAOs, and programs
    overlay.setTranscripts(transcripts);
    overlay.setCellBoundaries(poly);
    expect(mock.allocatedBuffers.size).toBe(3);

    overlay.dispose();
    expect(mock.allocatedBuffers.size).toBe(0);
    expect(mock.allocatedVaos.size).toBe(0);
    expect(mock.allocatedPrograms.size).toBe(0);
    expect(overlay.getStats().bufferCount).toBe(0);

    // Post-dispose calls are safe no-ops
    const createsAfterDispose = mock.spies.createBuffer.mock.calls.length;
    overlay.setTranscripts(transcripts);
    overlay.setCellBoundaries(poly);
    overlay.setNucleusBoundaries(poly);
    overlay.setSpots(spots);
    overlay.setCamera({ centerX: 0, centerY: 0, zoom: 1, rotationRad: 0 });
    overlay.setOptions(makeDefaultOptions());
    overlay.resize(100, 100, 1);
    overlay.clearData();
    overlay.render();
    overlay.dispose();
    expect(mock.spies.createBuffer.mock.calls.length).toBe(createsAfterDispose);
  });

  it('cleans up first VBO if second createBuffer fails', () => {
    const mock = createMockWebGL2();
    const canvas = document.createElement('canvas');
    const overlay = new WebGLSpatialOverlay(canvas, { gl: mock.gl });

    const origCreate = mock.spies.createBuffer.getMockImplementation()!;
    let callIdx = 0;
    mock.spies.createBuffer.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 2) return null as never;
      return origCreate();
    });

    overlay.setTranscripts({
      returnedCount: 1,
      x: new Float32Array([1]),
      y: new Float32Array([2]),
      geneIdx: new Uint16Array([0]),
    });

    expect(mock.allocatedBuffers.size).toBe(0);
    expect(overlay.getStats().bufferCount).toBe(0);
    expect(overlay.getStats().transcriptCount).toBe(0);

    overlay.dispose();
  });
});

describe('exportViewportSnapshot overlay compositing', () => {
  it('composites overlayCanvas onto the snapshot right after base canvas and before scale bar & legend', async () => {
    const ops: Array<{ op: string; arg?: unknown }> = [];
    const mockCtx = {
      font: '',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      textAlign: '',
      textBaseline: '',
      drawImage: vi.fn((img: unknown) => {
        ops.push({ op: 'drawImage', arg: img });
      }),
      measureText: vi.fn(() => ({ width: 50 })),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      arcTo: vi.fn(),
      arc: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(() => {
        ops.push({ op: 'fill' });
      }),
      stroke: vi.fn(),
      fillText: vi.fn((text: string) => {
        ops.push({ op: 'fillText', arg: text });
      }),
    };

    const origCreateElement = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = origCreateElement(tag);
      if (tag === 'canvas') {
        vi.spyOn(el as HTMLCanvasElement, 'getContext').mockReturnValue(mockCtx as never);
        vi.spyOn(el as HTMLCanvasElement, 'toBlob').mockImplementation((cb) => {
          cb(new Blob(['png'], { type: 'image/png' }));
        });
      }
      return el;
    });

    const baseCanvas = origCreateElement('canvas');
    baseCanvas.width = 400;
    baseCanvas.height = 300;

    const overlayCanvas = origCreateElement('canvas');
    overlayCanvas.width = 400;
    overlayCanvas.height = 300;

    await exportViewportSnapshot(baseCanvas, {
      zoom: 1,
      mppX: 0.5,
      includeScaleBar: true,
      activeChannels: [{ name: 'DAPI', color: [0, 120, 255] }],
      overlayCanvas,
    });

    // Draw order: baseCanvas -> overlayCanvas -> scale bar & legend text/fill
    expect(mockCtx.drawImage).toHaveBeenNthCalledWith(1, baseCanvas, 0, 0, 400, 300);
    expect(mockCtx.drawImage).toHaveBeenNthCalledWith(2, overlayCanvas, 0, 0, 400, 300);
    expect(ops[0]).toEqual({ op: 'drawImage', arg: baseCanvas });
    expect(ops[1]).toEqual({ op: 'drawImage', arg: overlayCanvas });
    expect(ops.slice(2).some((o) => o.op === 'fillText')).toBe(true);

    // Zero-sized or null overlayCanvas is skipped cleanly
    mockCtx.drawImage.mockClear();
    const emptyOverlay = origCreateElement('canvas');
    emptyOverlay.width = 0;
    emptyOverlay.height = 0;
    await exportViewportSnapshot(baseCanvas, {
      zoom: 1,
      includeScaleBar: false,
      overlayCanvas: emptyOverlay,
    });
    expect(mockCtx.drawImage).toHaveBeenCalledTimes(1);
    expect(mockCtx.drawImage).toHaveBeenCalledWith(baseCanvas, 0, 0, 400, 300);

    createSpy.mockRestore();
  });
});
