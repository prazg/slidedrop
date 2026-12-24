import {
  DEFAULT_GPU_CACHE_BYTES,
  type DecodedTile,
  type PyramidLevel,
  type SlideSource,
  type TileCacheLike,
  type TileRequest,
} from '../core/types';
import { computeVisibleTiles, selectPyramidLevel, type CameraState } from './camera';
import {
  BRIGHTFIELD_FRAGMENT_300,
  FLUORESCENCE_NORM_FRAGMENT_300,
  FLUORESCENCE_UINT16_FRAGMENT_300,
  VERTEX_SHADER_300,
} from './shaders';

export interface ChannelRenderConfig {
  index: number;
  visible: boolean;
  color: [number, number, number]; // 0..255
  min: number;
  max: number;
  gamma: number;
  opacity: number;
}

export interface BrightfieldRenderConfig {
  brightness: number; // -1..1, default 0
  contrast: number;   // 0.1..3, default 1
  gamma: number;      // 0.2..3, default 1
  saturation: number; // 0..2, default 1
}

export interface WebGLTileRendererOptions {
  maxGpuBytes?: number; // default DEFAULT_GPU_CACHE_BYTES (256 MiB)
  onTilesUpdated?: () => void;
  gl?: WebGL2RenderingContext; // optional injected context for headless unit testing
}

type GpuTextureFormat = 'rgba8' | 'r8' | 'r16ui' | 'r32f';

interface GpuTextureEntry {
  texture: WebGLTexture;
  width: number;
  height: number;
  byteLength: number;
  format: GpuTextureFormat;
}

interface ProgramBundle {
  program: WebGLProgram;
  u_tileRect: WebGLUniformLocation | null;
  u_uvRect: WebGLUniformLocation | null;
  u_camCenter: WebGLUniformLocation | null;
  u_camZoom: WebGLUniformLocation | null;
  u_camRotation: WebGLUniformLocation | null;
  u_viewportSize: WebGLUniformLocation | null;
  u_tex: WebGLUniformLocation | null;
  u_brightness: WebGLUniformLocation | null;
  u_contrast: WebGLUniformLocation | null;
  u_gamma: WebGLUniformLocation | null;
  u_saturation: WebGLUniformLocation | null;
  u_texSize: WebGLUniformLocation | null;
  u_min: WebGLUniformLocation | null;
  u_max: WebGLUniformLocation | null;
  u_color: WebGLUniformLocation | null;
  u_opacity: WebGLUniformLocation | null;
}

const DEFAULT_BRIGHTFIELD: BrightfieldRenderConfig = {
  brightness: 0,
  contrast: 1,
  gamma: 1,
  saturation: 1,
};

const BG_R = 11 / 255;
const BG_G = 14 / 255;
const BG_B = 20 / 255;

function makeGpuKey(
  slideId: string,
  level: number,
  col: number,
  row: number,
  channel: number | undefined,
  z: number,
  t: number
): string {
  return `${slideId}|${level}|${col}|${row}|${channel ?? 'bf'}|${z}|${t}`;
}

function isImageBitmapLike(data: DecodedTile['data']): data is ImageBitmap {
  return typeof ImageBitmap !== 'undefined' && data instanceof ImageBitmap;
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

function createProgramBundle(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): ProgramBundle {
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

  return {
    program,
    u_tileRect: gl.getUniformLocation(program, 'u_tileRect'),
    u_uvRect: gl.getUniformLocation(program, 'u_uvRect'),
    u_camCenter: gl.getUniformLocation(program, 'u_camCenter'),
    u_camZoom: gl.getUniformLocation(program, 'u_camZoom'),
    u_camRotation: gl.getUniformLocation(program, 'u_camRotation'),
    u_viewportSize: gl.getUniformLocation(program, 'u_viewportSize'),
    u_tex: gl.getUniformLocation(program, 'u_tex'),
    u_brightness: gl.getUniformLocation(program, 'u_brightness'),
    u_contrast: gl.getUniformLocation(program, 'u_contrast'),
    u_gamma: gl.getUniformLocation(program, 'u_gamma'),
    u_saturation: gl.getUniformLocation(program, 'u_saturation'),
    u_texSize: gl.getUniformLocation(program, 'u_texSize'),
    u_min: gl.getUniformLocation(program, 'u_min'),
    u_max: gl.getUniformLocation(program, 'u_max'),
    u_color: gl.getUniformLocation(program, 'u_color'),
    u_opacity: gl.getUniformLocation(program, 'u_opacity'),
  };
}

export class WebGLTileRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly tileCache: TileCacheLike;
  private readonly gl: WebGL2RenderingContext;
  private readonly maxGpuBytes: number;
  private readonly onTilesUpdated?: () => void;
  private readonly hasFloatLinear: boolean;

  private readonly quadVao: WebGLVertexArrayObject | null;
  private readonly quadVbo: WebGLBuffer | null;
  private readonly brightfieldProg: ProgramBundle;
  private readonly fluoUint16Prog: ProgramBundle;
  private readonly fluoNormProg: ProgramBundle;

  private source: SlideSource | null = null;
  private sortedLevelsAsc: PyramidLevel[] = [];
  private camera: CameraState = { centerX: 0, centerY: 0, zoom: 1, rotationRad: 0 };
  private brightfieldConfig: BrightfieldRenderConfig = { ...DEFAULT_BRIGHTFIELD };
  private channelConfigs: ChannelRenderConfig[] = [];
  private zIndex = 0;
  private tIndex = 0;

  private cssWidth = 800;
  private cssHeight = 600;
  private dpr = 1;

  private generation = 0;
  private disposed = false;

  private readonly gpuCache = new Map<string, GpuTextureEntry>();
  private gpuBytes = 0;
  private readonly inFlight = new Map<string, AbortController>();

  constructor(
    canvas: HTMLCanvasElement,
    tileCache: TileCacheLike,
    options: WebGLTileRendererOptions = {}
  ) {
    this.canvas = canvas;
    this.tileCache = tileCache;
    this.maxGpuBytes = Math.max(0, options.maxGpuBytes ?? DEFAULT_GPU_CACHE_BYTES);
    this.onTilesUpdated = options.onTilesUpdated;

    const gl =
      options.gl ??
      canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
    if (!gl) {
      throw new Error('WebGL2 context could not be initialized.');
    }
    this.gl = gl;
    this.hasFloatLinear = Boolean(gl.getExtension('OES_texture_float_linear'));

    this.brightfieldProg = createProgramBundle(gl, VERTEX_SHADER_300, BRIGHTFIELD_FRAGMENT_300);
    this.fluoUint16Prog = createProgramBundle(gl, VERTEX_SHADER_300, FLUORESCENCE_UINT16_FRAGMENT_300);
    this.fluoNormProg = createProgramBundle(gl, VERTEX_SHADER_300, FLUORESCENCE_NORM_FRAGMENT_300);

    // Create static unit quad (0..1, 0..1)
    this.quadVao = gl.createVertexArray();
    gl.bindVertexArray(this.quadVao);
    this.quadVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]),
      gl.STATIC_DRAW
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    if (canvas.clientWidth > 0 && canvas.clientHeight > 0) {
      this.cssWidth = canvas.clientWidth;
      this.cssHeight = canvas.clientHeight;
    } else if (canvas.width > 0 && canvas.height > 0) {
      this.cssWidth = canvas.width;
      this.cssHeight = canvas.height;
    }
  }

  setSlide(source: SlideSource | null): void {
    if (this.disposed) return;
    if (this.source === source) return;

    this.generation += 1;
    if (this.source) {
      this.tileCache.abortForSlide(this.source.id);
    }
    this.abortAllInFlight();
    this.clearGpuCache();

    this.source = source;
    this.sortedLevelsAsc = source
      ? [...source.metadata.levels].sort((a, b) => a.downsample - b.downsample)
      : [];
    this.zIndex = 0;
    this.tIndex = 0;
  }

  setCamera(cam: CameraState): void {
    this.camera = { ...cam };
  }

  setBrightfieldConfig(cfg: BrightfieldRenderConfig): void {
    this.brightfieldConfig = { ...cfg };
  }

  setChannelConfigs(cfgs: ChannelRenderConfig[]): void {
    this.channelConfigs = cfgs.map((c) => ({ ...c, color: [...c.color] as [number, number, number] }));
  }

  setZIndex(z: number): void {
    if (this.disposed || z === this.zIndex) return;
    this.generation += 1;
    this.abortAllInFlight();
    this.zIndex = z;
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

  render(): void {
    if (this.disposed) return;
    const gl = this.gl;

    gl.clearColor(BG_R, BG_G, BG_B, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const source = this.source;
    if (!source || this.sortedLevelsAsc.length === 0) {
      this.cancelOffscreenRequests(new Set());
      return;
    }

    const targetLevel = selectPyramidLevel(this.sortedLevelsAsc, this.camera.zoom, this.dpr);
    const visibleTiles = computeVisibleTiles(this.camera, this.cssWidth, this.cssHeight, targetLevel);
    const wantedKeys = new Set<string>();
    const protectedKeys = new Set<string>();

    gl.bindVertexArray(this.quadVao);

    if (source.metadata.renderMode === 'brightfield') {
      gl.disable(gl.BLEND);
      this.useCameraUniforms(this.brightfieldProg);
      gl.uniform1f(this.brightfieldProg.u_brightness, this.brightfieldConfig.brightness);
      gl.uniform1f(this.brightfieldProg.u_contrast, this.brightfieldConfig.contrast);
      gl.uniform1f(this.brightfieldProg.u_gamma, this.brightfieldConfig.gamma);
      gl.uniform1f(this.brightfieldProg.u_saturation, this.brightfieldConfig.saturation);
      gl.uniform1i(this.brightfieldProg.u_tex, 0);

      for (const { col, row } of visibleTiles) {
        const key = makeGpuKey(source.id, targetLevel.level, col, row, undefined, this.zIndex, this.tIndex);
        const entry = this.touchGpuEntry(key);
        if (entry) {
          protectedKeys.add(key);
          const rect = this.tileWorldRect(targetLevel, col, row);
          this.drawQuad(this.brightfieldProg, entry.texture, rect, [0, 0, 1, 1]);
        } else {
          wantedKeys.add(key);
          this.requestTile(source, targetLevel, col, row, undefined, key);
          this.drawFallbackAncestors(
            source.id,
            targetLevel,
            col,
            row,
            undefined,
            protectedKeys,
            (rect, uvRect, ancestorEntry) => {
              this.drawQuad(this.brightfieldProg, ancestorEntry.texture, rect, uvRect);
            }
          );
        }
      }
    } else {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);

      const activeChannels = this.channelConfigs.filter((c) => c.visible && c.opacity > 0);
      for (const ch of activeChannels) {
        for (const { col, row } of visibleTiles) {
          const key = makeGpuKey(source.id, targetLevel.level, col, row, ch.index, this.zIndex, this.tIndex);
          const entry = this.touchGpuEntry(key);
          if (entry) {
            protectedKeys.add(key);
            const rect = this.tileWorldRect(targetLevel, col, row);
            this.drawFluorescenceEntry(entry, ch, rect, [0, 0, 1, 1]);
          } else {
            wantedKeys.add(key);
            this.requestTile(source, targetLevel, col, row, ch.index, key);
            this.drawFallbackAncestors(
              source.id,
              targetLevel,
              col,
              row,
              ch.index,
              protectedKeys,
              (rect, uvRect, ancestorEntry) => {
                this.drawFluorescenceEntry(ancestorEntry, ch, rect, uvRect);
              }
            );
          }
        }
      }
    }

    gl.bindVertexArray(null);
    this.cancelOffscreenRequests(wantedKeys);
    this.evictIfNeeded(protectedKeys);
  }

  getGpuStats(): { textureCount: number; gpuBytes: number; pendingRequests: number } {
    return {
      textureCount: this.gpuCache.size,
      gpuBytes: this.gpuBytes,
      pendingRequests: this.inFlight.size,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;

    if (this.source) {
      this.tileCache.abortForSlide(this.source.id);
    }
    this.abortAllInFlight();
    this.clearGpuCache();

    const gl = this.gl;
    if (this.quadVbo) gl.deleteBuffer(this.quadVbo);
    if (this.quadVao) gl.deleteVertexArray(this.quadVao);
    gl.deleteProgram(this.brightfieldProg.program);
    gl.deleteProgram(this.fluoUint16Prog.program);
    gl.deleteProgram(this.fluoNormProg.program);
    this.source = null;
    this.sortedLevelsAsc = [];
  }

  private useCameraUniforms(bundle: ProgramBundle): void {
    const gl = this.gl;
    gl.useProgram(bundle.program);
    gl.uniform2f(bundle.u_camCenter, this.camera.centerX, this.camera.centerY);
    gl.uniform1f(bundle.u_camZoom, this.camera.zoom);
    gl.uniform1f(bundle.u_camRotation, this.camera.rotationRad);
    gl.uniform2f(bundle.u_viewportSize, this.cssWidth, this.cssHeight);
  }

  private drawFluorescenceEntry(
    entry: GpuTextureEntry,
    ch: ChannelRenderConfig,
    rect: [number, number, number, number],
    uvRect: [number, number, number, number]
  ): void {
    const gl = this.gl;
    const isUint16 = entry.format === 'r16ui';
    const bundle = isUint16 ? this.fluoUint16Prog : this.fluoNormProg;
    this.useCameraUniforms(bundle);

    const minVal = entry.format === 'r8' ? ch.min / 255 : ch.min;
    const maxVal = entry.format === 'r8' ? ch.max / 255 : ch.max;

    gl.uniform1i(bundle.u_tex, 0);
    if (isUint16) {
      gl.uniform2f(bundle.u_texSize, entry.width, entry.height);
    }
    gl.uniform1f(bundle.u_min, minVal);
    gl.uniform1f(bundle.u_max, maxVal);
    gl.uniform1f(bundle.u_gamma, ch.gamma);
    gl.uniform3f(bundle.u_color, ch.color[0] / 255, ch.color[1] / 255, ch.color[2] / 255);
    gl.uniform1f(bundle.u_opacity, ch.opacity);

    this.drawQuad(bundle, entry.texture, rect, uvRect);
  }

  private drawQuad(
    bundle: ProgramBundle,
    texture: WebGLTexture,
    rect: [number, number, number, number],
    uvRect: [number, number, number, number]
  ): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform4f(bundle.u_tileRect, rect[0], rect[1], rect[2], rect[3]);
    gl.uniform4f(bundle.u_uvRect, uvRect[0], uvRect[1], uvRect[2], uvRect[3]);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  private tileWorldRect(level: PyramidLevel, col: number, row: number): [number, number, number, number] {
    const x0 = col * level.tileWidth;
    const y0 = row * level.tileHeight;
    const w = Math.min(level.tileWidth, Math.max(1, level.width - x0));
    const h = Math.min(level.tileHeight, Math.max(1, level.height - y0));
    const ds = level.downsample;
    return [x0 * ds, y0 * ds, w * ds, h * ds];
  }

  private drawFallbackAncestors(
    slideId: string,
    targetLevel: PyramidLevel,
    col: number,
    row: number,
    channel: number | undefined,
    protectedKeys: Set<string>,
    draw: (
      rect: [number, number, number, number],
      uvRect: [number, number, number, number],
      entry: GpuTextureEntry
    ) => void
  ): void {
    const [cx0, cy0, cw, ch] = this.tileWorldRect(targetLevel, col, row);
    const cx1 = cx0 + cw;
    const cy1 = cy0 + ch;

    for (const cand of this.sortedLevelsAsc) {
      if (cand.downsample <= targetLevel.downsample) continue;
      const ds = cand.downsample;
      const pColMin = Math.max(0, Math.floor(cx0 / ds / cand.tileWidth));
      const pColMax = Math.min(cand.cols - 1, Math.floor(Math.max(0, cx1 / ds - 1e-6) / cand.tileWidth));
      const pRowMin = Math.max(0, Math.floor(cy0 / ds / cand.tileHeight));
      const pRowMax = Math.min(cand.rows - 1, Math.floor(Math.max(0, cy1 / ds - 1e-6) / cand.tileHeight));

      let foundAtLevel = false;
      for (let pRow = pRowMin; pRow <= pRowMax; pRow++) {
        for (let pCol = pColMin; pCol <= pColMax; pCol++) {
          const pKey = makeGpuKey(slideId, cand.level, pCol, pRow, channel, this.zIndex, this.tIndex);
          const pEntry = this.touchGpuEntry(pKey);
          if (!pEntry) continue;

          const [px0, py0, pw, ph] = this.tileWorldRect(cand, pCol, pRow);
          const ix0 = Math.max(cx0, px0);
          const iy0 = Math.max(cy0, py0);
          const ix1 = Math.min(cx1, px0 + pw);
          const iy1 = Math.min(cy1, py0 + ph);
          if (ix1 <= ix0 || iy1 <= iy0) continue;

          const u0 = (ix0 - px0) / pw;
          const v0 = (iy0 - py0) / ph;
          const u1 = (ix1 - px0) / pw;
          const v1 = (iy1 - py0) / ph;

          protectedKeys.add(pKey);
          draw([ix0, iy0, ix1 - ix0, iy1 - iy0], [u0, v0, u1 - u0, v1 - v0], pEntry);
          foundAtLevel = true;
        }
      }
      if (foundAtLevel) return;
    }
  }

  private requestTile(
    source: SlideSource,
    level: PyramidLevel,
    col: number,
    row: number,
    channel: number | undefined,
    key: string
  ): void {
    if (this.inFlight.has(key)) return;

    const controller = new AbortController();
    const reqGen = this.generation;
    const reqSlideId = source.id;
    const reqZ = this.zIndex;
    const reqT = this.tIndex;
    const req: TileRequest = {
      level: level.level,
      col,
      row,
      channel,
      z: reqZ,
      t: reqT,
    };

    this.inFlight.set(key, controller);

    void this.tileCache
      .getOrFetch(reqSlideId, req, (sig) => source.getTile(req, sig), controller.signal)
      .then((tile) => {
        if (
          this.disposed ||
          reqGen !== this.generation ||
          this.source?.id !== reqSlideId ||
          reqZ !== this.zIndex ||
          reqT !== this.tIndex ||
          controller.signal.aborted
        ) {
          return;
        }
        this.uploadTileTexture(key, tile, source.metadata.renderMode);
        this.onTilesUpdated?.();
      })
      .catch(() => {
        // Aborted or failed fetches are dropped cleanly without crashing the render loop
      })
      .finally(() => {
        if (this.inFlight.get(key) === controller) {
          this.inFlight.delete(key);
        }
      });
  }

  private uploadTileTexture(
    key: string,
    tile: DecodedTile,
    renderMode: SlideSource['metadata']['renderMode']
  ): void {
    const gl = this.gl;
    const existing = this.gpuCache.get(key);
    if (existing) {
      this.touchGpuEntry(key);
      return;
    }

    const texture = gl.createTexture();
    if (!texture) return;

    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const w = tile.width;
    const h = tile.height;
    let format: GpuTextureFormat = 'rgba8';
    let byteLength = w * h * 4;

    if (isImageBitmapLike(tile.data)) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, tile.data);
      format = 'rgba8';
      byteLength = w * h * 4;
    } else if (tile.dtype === 'uint16' && tile.data instanceof Uint16Array) {
      if (tile.channels === 1) {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16UI, w, h, 0, gl.RED_INTEGER, gl.UNSIGNED_SHORT, tile.data);
        format = 'r16ui';
        byteLength = w * h * 2;
      } else {
        const rgba = new Uint8Array(w * h * 4);
        const src = tile.data;
        const ch = tile.channels;
        for (let i = 0; i < w * h; i++) {
          const base = i * ch;
          rgba[i * 4] = src[base] >> 8;
          rgba[i * 4 + 1] = (ch > 1 ? src[base + 1] : src[base]) >> 8;
          rgba[i * 4 + 2] = (ch > 2 ? src[base + 2] : src[base]) >> 8;
          rgba[i * 4 + 3] = ch > 3 ? src[base + 3] >> 8 : 255;
        }
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        format = 'rgba8';
        byteLength = w * h * 4;
      }
    } else if (tile.dtype === 'float32' && tile.data instanceof Float32Array) {
      const filter = this.hasFloatLinear ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, w, h, 0, gl.RED, gl.FLOAT, tile.data);
      format = 'r32f';
      byteLength = w * h * 4;
    } else if (tile.data instanceof Uint8Array) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (tile.channels === 4) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, tile.data);
        format = 'rgba8';
        byteLength = w * h * 4;
      } else if (tile.channels === 3) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB8, w, h, 0, gl.RGB, gl.UNSIGNED_BYTE, tile.data);
        format = 'rgba8';
        byteLength = w * h * 3;
      } else if (renderMode === 'brightfield') {
        const rgba = new Uint8Array(w * h * 4);
        for (let i = 0; i < w * h; i++) {
          const v = tile.data[i];
          rgba[i * 4] = v;
          rgba[i * 4 + 1] = v;
          rgba[i * 4 + 2] = v;
          rgba[i * 4 + 3] = 255;
        }
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        format = 'rgba8';
        byteLength = w * h * 4;
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, tile.data);
        format = 'r8';
        byteLength = w * h;
      }
    } else {
      gl.deleteTexture(texture);
      return;
    }

    this.gpuCache.set(key, { texture, width: w, height: h, byteLength, format });
    this.gpuBytes += byteLength;
    this.evictIfNeeded();
  }

  private touchGpuEntry(key: string): GpuTextureEntry | undefined {
    const entry = this.gpuCache.get(key);
    if (!entry) return undefined;
    this.gpuCache.delete(key);
    this.gpuCache.set(key, entry);
    return entry;
  }

  private evictIfNeeded(protectedKeys?: Set<string>): void {
    if (this.gpuBytes <= this.maxGpuBytes) return;

    // First pass: evict oldest non-protected entries
    if (protectedKeys && protectedKeys.size > 0) {
      for (const [key, entry] of this.gpuCache) {
        if (this.gpuBytes <= this.maxGpuBytes) break;
        if (protectedKeys.has(key)) continue;
        this.gl.deleteTexture(entry.texture);
        this.gpuCache.delete(key);
        this.gpuBytes -= entry.byteLength;
      }
    }

    // Second pass: enforce hard VRAM ceiling even if protected entries exceed maxGpuBytes
    for (const [key, entry] of this.gpuCache) {
      if (this.gpuBytes <= this.maxGpuBytes) break;
      this.gl.deleteTexture(entry.texture);
      this.gpuCache.delete(key);
      this.gpuBytes -= entry.byteLength;
    }
  }

  private cancelOffscreenRequests(wantedKeys: Set<string>): void {
    for (const [key, controller] of this.inFlight) {
      if (!wantedKeys.has(key)) {
        controller.abort();
        this.inFlight.delete(key);
      }
    }
  }

  private abortAllInFlight(): void {
    for (const controller of this.inFlight.values()) {
      controller.abort();
    }
    this.inFlight.clear();
  }

  private clearGpuCache(): void {
    for (const entry of this.gpuCache.values()) {
      this.gl.deleteTexture(entry.texture);
    }
    this.gpuCache.clear();
    this.gpuBytes = 0;
  }
}
