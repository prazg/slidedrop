import type { DecodedBoundaries, DecodedSpots, DecodedTranscripts } from '../core/types';
import type { CameraState } from './camera';

export const SPATIAL_GENE_PALETTE: ReadonlyArray<[number, number, number]> = [
  [239, 68, 68],   // red
  [59, 130, 246],  // blue
  [16, 185, 129],  // emerald
  [245, 158, 11],  // amber
  [168, 85, 247],  // purple
  [6, 182, 212],   // cyan
  [236, 72, 153],  // pink
  [132, 204, 22],  // lime
  [249, 115, 22],  // orange
  [99, 102, 241],  // indigo
  [20, 184, 166],  // teal
  [234, 179, 8],   // yellow
  [217, 70, 239],  // fuchsia
  [14, 165, 233],  // sky
  [244, 63, 94],   // rose
  [34, 197, 94],   // green
  [220, 38, 38],   // deep red
  [37, 99, 235],   // deep blue
  [5, 150, 105],   // deep emerald
  [217, 119, 6],   // deep amber
  [147, 51, 234],  // deep purple
  [8, 145, 178],   // deep cyan
  [219, 39, 119],  // deep pink
  [101, 163, 13],  // deep lime
  [234, 88, 12],   // deep orange
  [79, 70, 229],   // deep indigo
  [13, 148, 136],  // deep teal
  [250, 204, 21],  // bright yellow
  [192, 38, 211],  // deep fuchsia
  [2, 132, 199],   // deep sky
  [251, 113, 133], // light rose
  [74, 222, 128],  // light green
];

const DEFAULT_CELL_BOUNDARY_COLOR: [number, number, number] = [34, 211, 238];
const DEFAULT_NUCLEUS_BOUNDARY_COLOR: [number, number, number] = [250, 204, 21];
const DEFAULT_SPOT_COLOR: [number, number, number] = [52, 211, 153];

export interface SpatialOverlayRenderOptions {
  showTranscripts: boolean;
  showCellBoundaries: boolean;
  showNucleusBoundaries: boolean;
  showSpots: boolean;
  pointSizePx: number;
  transcriptOpacity: number;
  boundaryOpacity: number;
  spotOpacity: number;
  geneColorMap: ReadonlyMap<number, [number, number, number]>;
  cellBoundaryColor?: [number, number, number];
  nucleusBoundaryColor?: [number, number, number];
  spotColor?: [number, number, number];
}

export interface WebGLSpatialOverlayOptions {
  gl?: WebGL2RenderingContext;
}

export interface SpatialOverlayStats {
  bufferCount: number;
  transcriptCount: number;
  cellSegmentCount: number;
  nucleusSegmentCount: number;
  spotCount: number;
}

// Camera projection GLSL matches src/renderer/shaders.ts VERTEX_SHADER_300 verbatim.
const CAMERA_PROJECTION_GLSL = `
  vec2 rel = (a_pos - u_camCenter) * u_camZoom;
  float c = cos(u_camRotation);
  float s = sin(u_camRotation);
  vec2 screen = vec2(
    u_viewportSize.x * 0.5 + (rel.x * c - rel.y * s),
    u_viewportSize.y * 0.5 + (rel.x * s + rel.y * c)
  );
  vec2 ndc = vec2(
    (screen.x / max(u_viewportSize.x, 1.0)) * 2.0 - 1.0,
    1.0 - (screen.y / max(u_viewportSize.y, 1.0)) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
`;

const TRANSCRIPT_VERTEX_300 = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec3 a_color;

uniform vec2 u_camCenter;
uniform float u_camZoom;
uniform float u_camRotation;
uniform vec2 u_viewportSize;
uniform float u_pointSizePx;
uniform float u_dpr;

out vec3 v_color;

void main() {
${CAMERA_PROJECTION_GLSL}
  gl_PointSize = max(1.0, u_pointSizePx * u_dpr);
  v_color = a_color;
}
`;

const TRANSCRIPT_FRAGMENT_300 = `#version 300 es
precision highp float;

in vec3 v_color;

uniform float u_opacity;

out vec4 fragColor;

void main() {
  float d = length(gl_PointCoord - vec2(0.5));
  if (d > 0.5) discard;
  float outerAlpha = 1.0 - smoothstep(0.45, 0.5, d);
  float innerMask = 1.0 - smoothstep(0.36, 0.42, d);
  vec3 ringColor = vec3(0.04, 0.05, 0.08);
  vec3 rgb = mix(ringColor, v_color, innerMask);
  float alpha = outerAlpha * clamp(u_opacity, 0.0, 1.0);
  fragColor = vec4(rgb, alpha);
}
`;

const BOUNDARY_VERTEX_300 = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;

uniform vec2 u_camCenter;
uniform float u_camZoom;
uniform float u_camRotation;
uniform vec2 u_viewportSize;

void main() {
${CAMERA_PROJECTION_GLSL}
}
`;

const BOUNDARY_FRAGMENT_300 = `#version 300 es
precision highp float;

uniform vec3 u_color;
uniform float u_opacity;

out vec4 fragColor;

void main() {
  fragColor = vec4(u_color, clamp(u_opacity, 0.0, 1.0));
}
`;

const SPOT_VERTEX_300 = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in float a_inTissue;

uniform vec2 u_camCenter;
uniform float u_camZoom;
uniform float u_camRotation;
uniform vec2 u_viewportSize;
uniform float u_spotRadiusPx;
uniform float u_dpr;

out float v_inTissue;

void main() {
${CAMERA_PROJECTION_GLSL}
  gl_PointSize = clamp(u_spotRadiusPx * 2.0 * u_camZoom * u_dpr, 2.0, 256.0);
  v_inTissue = a_inTissue;
}
`;

const SPOT_FRAGMENT_300 = `#version 300 es
precision highp float;

in float v_inTissue;

uniform vec3 u_color;
uniform float u_opacity;
uniform int u_isSquareBin;

out vec4 fragColor;

void main() {
  vec2 p = gl_PointCoord - vec2(0.5);
  float tissueScale = v_inTissue > 0.5 ? 1.0 : 0.25;
  float baseAlpha = clamp(u_opacity, 0.0, 1.0) * tissueScale;

  if (u_isSquareBin == 1) {
    float box = max(abs(p.x), abs(p.y));
    if (box > 0.5) discard;
    float edge = smoothstep(0.38, 0.44, box) * (1.0 - smoothstep(0.47, 0.5, box));
    float fill = 0.18 * (1.0 - smoothstep(0.47, 0.5, box));
    float a = max(edge * 0.9, fill) * baseAlpha;
    if (a <= 0.001) discard;
    fragColor = vec4(u_color, a);
  } else {
    float d = length(p);
    if (d > 0.5) discard;
    float ring = smoothstep(0.35, 0.41, d) * (1.0 - smoothstep(0.46, 0.5, d));
    float fill = 0.16 * (1.0 - smoothstep(0.46, 0.5, d));
    float a = max(ring * 0.95, fill) * baseAlpha;
    if (a <= 0.001) discard;
    fragColor = vec4(u_color, a);
  }
}
`;

interface TranscriptProgram {
  program: WebGLProgram;
  u_camCenter: WebGLUniformLocation | null;
  u_camZoom: WebGLUniformLocation | null;
  u_camRotation: WebGLUniformLocation | null;
  u_viewportSize: WebGLUniformLocation | null;
  u_pointSizePx: WebGLUniformLocation | null;
  u_dpr: WebGLUniformLocation | null;
  u_opacity: WebGLUniformLocation | null;
}

interface BoundaryProgram {
  program: WebGLProgram;
  u_camCenter: WebGLUniformLocation | null;
  u_camZoom: WebGLUniformLocation | null;
  u_camRotation: WebGLUniformLocation | null;
  u_viewportSize: WebGLUniformLocation | null;
  u_color: WebGLUniformLocation | null;
  u_opacity: WebGLUniformLocation | null;
}

interface SpotProgram {
  program: WebGLProgram;
  u_camCenter: WebGLUniformLocation | null;
  u_camZoom: WebGLUniformLocation | null;
  u_camRotation: WebGLUniformLocation | null;
  u_viewportSize: WebGLUniformLocation | null;
  u_spotRadiusPx: WebGLUniformLocation | null;
  u_dpr: WebGLUniformLocation | null;
  u_color: WebGLUniformLocation | null;
  u_opacity: WebGLUniformLocation | null;
  u_isSquareBin: WebGLUniformLocation | null;
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error('Failed to create WebGL shader.');
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? '';
    gl.deleteShader(shader);
    throw new Error(`Shader compilation failed: ${log}`);
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error('Failed to create WebGL program.');
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? '';
    gl.deleteProgram(program);
    throw new Error(`Program link failed: ${log}`);
  }
  return program;
}

function resolveGeneColor(
  geneIdx: number,
  colorMap: ReadonlyMap<number, [number, number, number]>
): [number, number, number] {
  const custom = colorMap.get(geneIdx);
  if (custom) return custom;
  return SPATIAL_GENE_PALETTE[geneIdx % SPATIAL_GENE_PALETTE.length];
}

function buildTranscriptColors(
  geneIdx: Uint16Array,
  count: number,
  colorMap: ReadonlyMap<number, [number, number, number]>
): Float32Array {
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const [r, g, b] = resolveGeneColor(geneIdx[i], colorMap);
    const base = i * 3;
    colors[base] = r / 255;
    colors[base + 1] = g / 255;
    colors[base + 2] = b / 255;
  }
  return colors;
}

export function buildPolygonLineSegments(
  offsets: Uint32Array,
  xy: Float32Array,
  polygonCount: number
): Float32Array {
  const maxPolys = Math.min(Math.max(0, polygonCount), Math.max(0, offsets.length - 1));
  const maxVertices = Math.floor(xy.length / 2);
  if (maxPolys <= 0 || maxVertices < 2) {
    return new Float32Array(0);
  }

  let totalFloats = 0;
  for (let p = 0; p < maxPolys; p++) {
    const start = Math.min(offsets[p], maxVertices);
    const end = Math.min(offsets[p + 1], maxVertices);
    const len = end - start;
    if (len >= 2) {
      totalFloats += len * 4;
    }
  }

  if (totalFloats === 0) {
    return new Float32Array(0);
  }

  const out = new Float32Array(totalFloats);
  let cursor = 0;
  for (let p = 0; p < maxPolys; p++) {
    const start = Math.min(offsets[p], maxVertices);
    const end = Math.min(offsets[p + 1], maxVertices);
    const len = end - start;
    if (len < 2) continue;

    for (let i = 0; i < len; i++) {
      const a = (start + i) * 2;
      const b = (start + ((i + 1) % len)) * 2;
      out[cursor++] = xy[a];
      out[cursor++] = xy[a + 1];
      out[cursor++] = xy[b];
      out[cursor++] = xy[b + 1];
    }
  }

  return out;
}

export class WebGLSpatialOverlay {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;

  private readonly transcriptProg: TranscriptProgram;
  private readonly boundaryProg: BoundaryProgram;
  private readonly spotProg: SpotProgram;

  private readonly transcriptVao: WebGLVertexArrayObject | null;
  private readonly cellBoundaryVao: WebGLVertexArrayObject | null;
  private readonly nucleusBoundaryVao: WebGLVertexArrayObject | null;
  private readonly spotVao: WebGLVertexArrayObject | null;

  private transcriptPosVbo: WebGLBuffer | null = null;
  private transcriptColorVbo: WebGLBuffer | null = null;
  private cellBoundaryVbo: WebGLBuffer | null = null;
  private nucleusBoundaryVbo: WebGLBuffer | null = null;
  private spotPosVbo: WebGLBuffer | null = null;
  private spotInTissueVbo: WebGLBuffer | null = null;

  private bufferCount = 0;
  private transcriptCount = 0;
  private transcriptGeneIdx: Uint16Array | null = null;
  private transcriptColorsDirty = false;
  private cellSegmentCount = 0;
  private nucleusSegmentCount = 0;
  private spotCount = 0;
  private spotsRadiusPx = 0;
  private spotsIsSquareBin = false;

  private camera: CameraState = { centerX: 0, centerY: 0, zoom: 1, rotationRad: 0 };
  private cssWidth = 800;
  private cssHeight = 600;
  private dpr = 1;

  private geneColorMapSnapshot = new Map<number, [number, number, number]>();
  private renderOptions: SpatialOverlayRenderOptions = {
    showTranscripts: true,
    showCellBoundaries: true,
    showNucleusBoundaries: true,
    showSpots: true,
    pointSizePx: 6,
    transcriptOpacity: 1,
    boundaryOpacity: 0.9,
    spotOpacity: 0.85,
    geneColorMap: this.geneColorMapSnapshot,
    cellBoundaryColor: [...DEFAULT_CELL_BOUNDARY_COLOR],
    nucleusBoundaryColor: [...DEFAULT_NUCLEUS_BOUNDARY_COLOR],
    spotColor: [...DEFAULT_SPOT_COLOR],
  };

  private disposed = false;

  constructor(canvas: HTMLCanvasElement, options: WebGLSpatialOverlayOptions = {}) {
    this.canvas = canvas;

    const gl =
      options.gl ??
      canvas.getContext('webgl2', {
        alpha: true,
        antialias: true,
        premultipliedAlpha: true,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
    if (!gl) {
      throw new Error('WebGL2 context could not be initialized for spatial overlay.');
    }
    this.gl = gl;

    const tProg = linkProgram(gl, TRANSCRIPT_VERTEX_300, TRANSCRIPT_FRAGMENT_300);
    this.transcriptProg = {
      program: tProg,
      u_camCenter: gl.getUniformLocation(tProg, 'u_camCenter'),
      u_camZoom: gl.getUniformLocation(tProg, 'u_camZoom'),
      u_camRotation: gl.getUniformLocation(tProg, 'u_camRotation'),
      u_viewportSize: gl.getUniformLocation(tProg, 'u_viewportSize'),
      u_pointSizePx: gl.getUniformLocation(tProg, 'u_pointSizePx'),
      u_dpr: gl.getUniformLocation(tProg, 'u_dpr'),
      u_opacity: gl.getUniformLocation(tProg, 'u_opacity'),
    };

    const bProg = linkProgram(gl, BOUNDARY_VERTEX_300, BOUNDARY_FRAGMENT_300);
    this.boundaryProg = {
      program: bProg,
      u_camCenter: gl.getUniformLocation(bProg, 'u_camCenter'),
      u_camZoom: gl.getUniformLocation(bProg, 'u_camZoom'),
      u_camRotation: gl.getUniformLocation(bProg, 'u_camRotation'),
      u_viewportSize: gl.getUniformLocation(bProg, 'u_viewportSize'),
      u_color: gl.getUniformLocation(bProg, 'u_color'),
      u_opacity: gl.getUniformLocation(bProg, 'u_opacity'),
    };

    const sProg = linkProgram(gl, SPOT_VERTEX_300, SPOT_FRAGMENT_300);
    this.spotProg = {
      program: sProg,
      u_camCenter: gl.getUniformLocation(sProg, 'u_camCenter'),
      u_camZoom: gl.getUniformLocation(sProg, 'u_camZoom'),
      u_camRotation: gl.getUniformLocation(sProg, 'u_camRotation'),
      u_viewportSize: gl.getUniformLocation(sProg, 'u_viewportSize'),
      u_spotRadiusPx: gl.getUniformLocation(sProg, 'u_spotRadiusPx'),
      u_dpr: gl.getUniformLocation(sProg, 'u_dpr'),
      u_color: gl.getUniformLocation(sProg, 'u_color'),
      u_opacity: gl.getUniformLocation(sProg, 'u_opacity'),
      u_isSquareBin: gl.getUniformLocation(sProg, 'u_isSquareBin'),
    };

    this.transcriptVao = gl.createVertexArray();
    this.cellBoundaryVao = gl.createVertexArray();
    this.nucleusBoundaryVao = gl.createVertexArray();
    this.spotVao = gl.createVertexArray();

    if (canvas.clientWidth > 0 && canvas.clientHeight > 0) {
      this.cssWidth = canvas.clientWidth;
      this.cssHeight = canvas.clientHeight;
    } else if (canvas.width > 0 && canvas.height > 0) {
      this.cssWidth = canvas.width;
      this.cssHeight = canvas.height;
    }
  }

  resize(cssWidth: number, cssHeight: number, dpr = 1): void {
    if (this.disposed) return;
    this.cssWidth = Math.max(1, cssWidth);
    this.cssHeight = Math.max(1, cssHeight);
    this.dpr = Math.max(0.1, dpr);
    const backingW = Math.max(1, Math.round(this.cssWidth * this.dpr));
    const backingH = Math.max(1, Math.round(this.cssHeight * this.dpr));
    this.canvas.width = backingW;
    this.canvas.height = backingH;
    this.gl.viewport(0, 0, backingW, backingH);
  }

  setCamera(cam: CameraState): void {
    if (this.disposed) return;
    this.camera = { ...cam };
  }

  setOptions(opts: SpatialOverlayRenderOptions): void {
    if (this.disposed) return;
    const colorsChanged = this.updateGeneColorSnapshot(opts.geneColorMap);
    if (colorsChanged && this.transcriptCount > 0) {
      this.transcriptColorsDirty = true;
    }

    const cellColor = opts.cellBoundaryColor ?? DEFAULT_CELL_BOUNDARY_COLOR;
    const nucleusColor = opts.nucleusBoundaryColor ?? DEFAULT_NUCLEUS_BOUNDARY_COLOR;
    const spotColor = opts.spotColor ?? DEFAULT_SPOT_COLOR;

    this.renderOptions = {
      showTranscripts: opts.showTranscripts,
      showCellBoundaries: opts.showCellBoundaries,
      showNucleusBoundaries: opts.showNucleusBoundaries,
      showSpots: opts.showSpots,
      pointSizePx: opts.pointSizePx,
      transcriptOpacity: opts.transcriptOpacity,
      boundaryOpacity: opts.boundaryOpacity,
      spotOpacity: opts.spotOpacity,
      geneColorMap: this.geneColorMapSnapshot,
      cellBoundaryColor: [cellColor[0], cellColor[1], cellColor[2]],
      nucleusBoundaryColor: [nucleusColor[0], nucleusColor[1], nucleusColor[2]],
      spotColor: [spotColor[0], spotColor[1], spotColor[2]],
    };
  }

  setTranscripts(
    data: Pick<DecodedTranscripts, 'x' | 'y' | 'geneIdx' | 'returnedCount'> | null
  ): void {
    if (this.disposed) return;
    this.releaseTranscriptBuffers();

    if (!data || data.returnedCount <= 0) {
      return;
    }

    const count = Math.min(data.returnedCount, data.x.length, data.y.length, data.geneIdx.length);
    if (count <= 0) {
      return;
    }

    const gl = this.gl;
    const posVbo = this.createBuffer();
    if (!posVbo) return;

    const colorVbo = this.createBuffer();
    if (!colorVbo) {
      this.deleteBuffer(posVbo);
      return;
    }

    const pos = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      pos[i * 2] = data.x[i];
      pos[i * 2 + 1] = data.y[i];
    }

    const geneIdx = data.geneIdx.slice(0, count);
    const colors = buildTranscriptColors(geneIdx, count, this.geneColorMapSnapshot);

    gl.bindVertexArray(this.transcriptVao);

    gl.bindBuffer(gl.ARRAY_BUFFER, posVbo);
    gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, colorVbo);
    gl.bufferData(gl.ARRAY_BUFFER, colors, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

    gl.bindVertexArray(null);

    this.transcriptPosVbo = posVbo;
    this.transcriptColorVbo = colorVbo;
    this.transcriptGeneIdx = geneIdx;
    this.transcriptCount = count;
    this.transcriptColorsDirty = false;
  }

  setCellBoundaries(
    data: Pick<DecodedBoundaries, 'offsets' | 'xy' | 'polygonCount'> | null
  ): void {
    if (this.disposed) return;
    this.cellBoundaryVbo = this.deleteBuffer(this.cellBoundaryVbo);
    this.cellSegmentCount = 0;

    if (!data || data.polygonCount <= 0) return;
    const segments = buildPolygonLineSegments(data.offsets, data.xy, data.polygonCount);
    if (segments.length === 0) return;

    const vbo = this.uploadLineBuffer(this.cellBoundaryVao, segments);
    if (!vbo) return;

    this.cellBoundaryVbo = vbo;
    this.cellSegmentCount = segments.length / 4;
  }

  setNucleusBoundaries(
    data: Pick<DecodedBoundaries, 'offsets' | 'xy' | 'polygonCount'> | null
  ): void {
    if (this.disposed) return;
    this.nucleusBoundaryVbo = this.deleteBuffer(this.nucleusBoundaryVbo);
    this.nucleusSegmentCount = 0;

    if (!data || data.polygonCount <= 0) return;
    const segments = buildPolygonLineSegments(data.offsets, data.xy, data.polygonCount);
    if (segments.length === 0) return;

    const vbo = this.uploadLineBuffer(this.nucleusBoundaryVao, segments);
    if (!vbo) return;

    this.nucleusBoundaryVbo = vbo;
    this.nucleusSegmentCount = segments.length / 4;
  }

  setSpots(
    data: Pick<
      DecodedSpots,
      'x' | 'y' | 'inTissue' | 'spotRadiusPx' | 'isSquareBin' | 'returnedCount'
    > | null
  ): void {
    if (this.disposed) return;
    this.releaseSpotBuffers();

    if (!data || data.returnedCount <= 0) return;

    const count = Math.min(data.returnedCount, data.x.length, data.y.length, data.inTissue.length);
    if (count <= 0) return;

    const gl = this.gl;
    const posVbo = this.createBuffer();
    if (!posVbo) return;

    const inTissueVbo = this.createBuffer();
    if (!inTissueVbo) {
      this.deleteBuffer(posVbo);
      return;
    }

    const pos = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      pos[i * 2] = data.x[i];
      pos[i * 2 + 1] = data.y[i];
    }

    const inTissue =
      data.inTissue.length === count ? data.inTissue : data.inTissue.subarray(0, count);

    gl.bindVertexArray(this.spotVao);

    gl.bindBuffer(gl.ARRAY_BUFFER, posVbo);
    gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, inTissueVbo);
    gl.bufferData(gl.ARRAY_BUFFER, inTissue, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.UNSIGNED_BYTE, false, 0, 0);

    gl.bindVertexArray(null);

    this.spotPosVbo = posVbo;
    this.spotInTissueVbo = inTissueVbo;
    this.spotCount = count;
    this.spotsRadiusPx = data.spotRadiusPx;
    this.spotsIsSquareBin = data.isSquareBin;
  }

  clearData(): void {
    if (this.disposed) return;
    this.releaseTranscriptBuffers();
    this.cellBoundaryVbo = this.deleteBuffer(this.cellBoundaryVbo);
    this.cellSegmentCount = 0;
    this.nucleusBoundaryVbo = this.deleteBuffer(this.nucleusBoundaryVbo);
    this.nucleusSegmentCount = 0;
    this.releaseSpotBuffers();
  }

  render(): void {
    if (this.disposed) return;
    const gl = this.gl;

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(
      gl.SRC_ALPHA,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA
    );

    const opts = this.renderOptions;

    if (
      opts.showSpots &&
      this.spotCount > 0 &&
      this.spotPosVbo &&
      this.spotInTissueVbo
    ) {
      const color = opts.spotColor ?? DEFAULT_SPOT_COLOR;
      gl.useProgram(this.spotProg.program);
      this.setCameraUniforms(this.spotProg);
      gl.uniform1f(this.spotProg.u_spotRadiusPx, this.spotsRadiusPx);
      gl.uniform1f(this.spotProg.u_dpr, this.dpr);
      gl.uniform3f(this.spotProg.u_color, color[0] / 255, color[1] / 255, color[2] / 255);
      gl.uniform1f(this.spotProg.u_opacity, opts.spotOpacity);
      gl.uniform1i(this.spotProg.u_isSquareBin, this.spotsIsSquareBin ? 1 : 0);
      gl.bindVertexArray(this.spotVao);
      gl.drawArrays(gl.POINTS, 0, this.spotCount);
      gl.bindVertexArray(null);
    }

    if (opts.showCellBoundaries && this.cellSegmentCount > 0 && this.cellBoundaryVbo) {
      const color = opts.cellBoundaryColor ?? DEFAULT_CELL_BOUNDARY_COLOR;
      gl.useProgram(this.boundaryProg.program);
      this.setCameraUniforms(this.boundaryProg);
      gl.uniform3f(this.boundaryProg.u_color, color[0] / 255, color[1] / 255, color[2] / 255);
      gl.uniform1f(this.boundaryProg.u_opacity, opts.boundaryOpacity);
      gl.bindVertexArray(this.cellBoundaryVao);
      gl.drawArrays(gl.LINES, 0, this.cellSegmentCount * 2);
      gl.bindVertexArray(null);
    }

    if (opts.showNucleusBoundaries && this.nucleusSegmentCount > 0 && this.nucleusBoundaryVbo) {
      const color = opts.nucleusBoundaryColor ?? DEFAULT_NUCLEUS_BOUNDARY_COLOR;
      gl.useProgram(this.boundaryProg.program);
      this.setCameraUniforms(this.boundaryProg);
      gl.uniform3f(this.boundaryProg.u_color, color[0] / 255, color[1] / 255, color[2] / 255);
      gl.uniform1f(this.boundaryProg.u_opacity, opts.boundaryOpacity);
      gl.bindVertexArray(this.nucleusBoundaryVao);
      gl.drawArrays(gl.LINES, 0, this.nucleusSegmentCount * 2);
      gl.bindVertexArray(null);
    }

    if (
      opts.showTranscripts &&
      this.transcriptCount > 0 &&
      this.transcriptPosVbo &&
      this.transcriptColorVbo &&
      this.transcriptGeneIdx
    ) {
      if (this.transcriptColorsDirty) {
        const colors = buildTranscriptColors(
          this.transcriptGeneIdx,
          this.transcriptCount,
          this.geneColorMapSnapshot
        );
        gl.bindBuffer(gl.ARRAY_BUFFER, this.transcriptColorVbo);
        gl.bufferData(gl.ARRAY_BUFFER, colors, gl.DYNAMIC_DRAW);
        this.transcriptColorsDirty = false;
      }

      gl.useProgram(this.transcriptProg.program);
      this.setCameraUniforms(this.transcriptProg);
      gl.uniform1f(this.transcriptProg.u_pointSizePx, opts.pointSizePx);
      gl.uniform1f(this.transcriptProg.u_dpr, this.dpr);
      gl.uniform1f(this.transcriptProg.u_opacity, opts.transcriptOpacity);
      gl.bindVertexArray(this.transcriptVao);
      gl.drawArrays(gl.POINTS, 0, this.transcriptCount);
      gl.bindVertexArray(null);
    }
  }

  getStats(): SpatialOverlayStats {
    return {
      bufferCount: this.bufferCount,
      transcriptCount: this.transcriptCount,
      cellSegmentCount: this.cellSegmentCount,
      nucleusSegmentCount: this.nucleusSegmentCount,
      spotCount: this.spotCount,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.clearData();
    this.disposed = true;

    const gl = this.gl;
    if (this.transcriptVao) gl.deleteVertexArray(this.transcriptVao);
    if (this.cellBoundaryVao) gl.deleteVertexArray(this.cellBoundaryVao);
    if (this.nucleusBoundaryVao) gl.deleteVertexArray(this.nucleusBoundaryVao);
    if (this.spotVao) gl.deleteVertexArray(this.spotVao);

    gl.deleteProgram(this.transcriptProg.program);
    gl.deleteProgram(this.boundaryProg.program);
    gl.deleteProgram(this.spotProg.program);
    this.geneColorMapSnapshot.clear();
  }

  private setCameraUniforms(prog: {
    u_camCenter: WebGLUniformLocation | null;
    u_camZoom: WebGLUniformLocation | null;
    u_camRotation: WebGLUniformLocation | null;
    u_viewportSize: WebGLUniformLocation | null;
  }): void {
    const gl = this.gl;
    gl.uniform2f(prog.u_camCenter, this.camera.centerX, this.camera.centerY);
    gl.uniform1f(prog.u_camZoom, this.camera.zoom);
    gl.uniform1f(prog.u_camRotation, this.camera.rotationRad);
    gl.uniform2f(prog.u_viewportSize, this.cssWidth, this.cssHeight);
  }

  private uploadLineBuffer(
    vao: WebGLVertexArrayObject | null,
    segments: Float32Array
  ): WebGLBuffer | null {
    const gl = this.gl;
    const vbo = this.createBuffer();
    if (!vbo) return null;

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, segments, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return vbo;
  }

  private createBuffer(): WebGLBuffer | null {
    const buf = this.gl.createBuffer();
    if (buf) {
      this.bufferCount += 1;
    }
    return buf;
  }

  private deleteBuffer(buf: WebGLBuffer | null): null {
    if (buf) {
      this.gl.deleteBuffer(buf);
      this.bufferCount = Math.max(0, this.bufferCount - 1);
    }
    return null;
  }

  private releaseTranscriptBuffers(): void {
    this.transcriptPosVbo = this.deleteBuffer(this.transcriptPosVbo);
    this.transcriptColorVbo = this.deleteBuffer(this.transcriptColorVbo);
    this.transcriptGeneIdx = null;
    this.transcriptCount = 0;
    this.transcriptColorsDirty = false;
  }

  private releaseSpotBuffers(): void {
    this.spotPosVbo = this.deleteBuffer(this.spotPosVbo);
    this.spotInTissueVbo = this.deleteBuffer(this.spotInTissueVbo);
    this.spotCount = 0;
    this.spotsRadiusPx = 0;
    this.spotsIsSquareBin = false;
  }

  private updateGeneColorSnapshot(next: ReadonlyMap<number, [number, number, number]>): boolean {
    let changed = next.size !== this.geneColorMapSnapshot.size;
    if (!changed) {
      for (const [key, rgb] of next.entries()) {
        const prev = this.geneColorMapSnapshot.get(key);
        if (!prev || prev[0] !== rgb[0] || prev[1] !== rgb[1] || prev[2] !== rgb[2]) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      this.geneColorMapSnapshot.clear();
      for (const [key, rgb] of next.entries()) {
        this.geneColorMapSnapshot.set(key, [rgb[0], rgb[1], rgb[2]]);
      }
    }
    return changed;
  }
}
