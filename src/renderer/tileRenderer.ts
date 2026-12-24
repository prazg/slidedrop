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
  private readonly failedTiles = new Set<string>();
  private lastTargetKeys = new Set<string>();
  private lastFallbackKeys = new Set<string>();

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
    this.failedTiles.clear();
    this.lastTargetKeys.clear();
    this.lastFallbackKeys.clear();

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
    this.failedTiles.clear();
    this.lastTargetKeys.clear();
    this.lastFallbackKeys.clear();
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
    const targetKeys = new Set<string>();
    const fallbackKeys = new Set<string>();
    const activeChannels =
      source.metadata.renderMode === 'fluorescence'
        ? this.channelConfigs.filter((c) => c.visible && c.opacity > 0)
        : [];
    let targetProtectedBytes = 0;

    interface MissingTile {
      col: number;
      row: number;
      channel: number | undefined;
      key: string;
      estimatedBytes: number;
    }
    const missingTiles: MissingTile[] = [];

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
          if (!targetKeys.has(key)) {
            targetKeys.add(key);
            targetProtectedBytes += entry.byteLength;
          }
          const rect = this.tileWorldRect(targetLevel, col, row);
          this.drawQuad(this.brightfieldProg, entry.texture, rect, [0, 0, 1, 1]);
        } else {
          missingTiles.push({
            col,
            row,
            channel: undefined,
            key,
            estimatedBytes: this.estimateTileBytes(source, targetLevel, col, row),
          });
          this.drawFallbackAncestors(
            source.id,
            targetLevel,
            col,
            row,
            undefined,
            fallbackKeys,
            (rect, uvRect, ancestorEntry) => {
              this.drawQuad(this.brightfieldProg, ancestorEntry.texture, rect, uvRect);
            }
          );
        }
      }
    } else {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);

      for (const ch of activeChannels) {
        for (const { col, row } of visibleTiles) {
          const key = makeGpuKey(source.id, targetLevel.level, col, row, ch.index, this.zIndex, this.tIndex);
          const entry = this.touchGpuEntry(key);
          if (entry) {
            if (!targetKeys.has(key)) {
              targetKeys.add(key);
              targetProtectedBytes += entry.byteLength;
            }
            const rect = this.tileWorldRect(targetLevel, col, row);
            this.drawFluorescenceEntry(entry, ch, rect, [0, 0, 1, 1]);
          } else {
            missingTiles.push({
              col,
              row,
              channel: ch.index,
              key,
              estimatedBytes: this.estimateTileBytes(source, targetLevel, col, row),
            });
            this.drawFallbackAncestors(
              source.id,
              targetLevel,
              col,
              row,
              ch.index,
              fallbackKeys,
              (rect, uvRect, ancestorEntry) => {
                this.drawFluorescenceEntry(ancestorEntry, ch, rect, uvRect);
              }
            );
          }
        }
      }
    }

    gl.bindVertexArray(null);

    // Reserve budget for already-in-flight visible tiles first so arrivals do not churn requests
    let reservedBytes = 0;
    const seenMissing = new Set<string>();
    for (const m of missingTiles) {
      if (seenMissing.has(m.key) || !this.inFlight.has(m.key)) continue;
      if (targetProtectedBytes + reservedBytes + m.estimatedBytes <= this.maxGpuBytes) {
        wantedKeys.add(m.key);
        reservedBytes += m.estimatedBytes;
        seenMissing.add(m.key);
      }
    }
    for (const m of missingTiles) {
      if (seenMissing.has(m.key) || this.inFlight.has(m.key) || this.failedTiles.has(m.key)) continue;
      if (targetProtectedBytes + reservedBytes + m.estimatedBytes <= this.maxGpuBytes) {
        wantedKeys.add(m.key);
        reservedBytes += m.estimatedBytes;
        seenMissing.add(m.key);
        this.requestTile(source, targetLevel, m.col, m.row, m.channel, m.key);
      }
    }

    this.lastTargetKeys = targetKeys;
    this.lastFallbackKeys = fallbackKeys;
    this.cancelOffscreenRequests(wantedKeys);
    this.evictIfNeeded();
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
    this.failedTiles.clear();
    this.lastTargetKeys.clear();
    this.lastFallbackKeys.clear();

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

    const isNormByte = entry.format === 'r8' || entry.format === 'rgba8';
    const minVal = isNormByte ? ch.min / 255 : ch.min;
    const maxVal = isNormByte ? ch.max / 255 : ch.max;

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
    if (this.inFlight.has(key) || this.failedTiles.has(key)) return;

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
        if (this.uploadTileTexture(key, tile, source.metadata.renderMode)) {
          this.onTilesUpdated?.();
        }
      })
      .catch((err: unknown) => {
        const hasAbortCode =
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: unknown }).code === 'ABORTED';
        const isAbort =
          controller.signal.aborted ||
          reqGen !== this.generation ||
          this.disposed ||
          hasAbortCode ||
          (err instanceof Error && err.name === 'AbortError');
        if (
          !isAbort &&
          this.source?.id === reqSlideId &&
          reqZ === this.zIndex &&
          reqT === this.tIndex
        ) {
          this.failedTiles.add(key);
        }
      })
      .finally(() => {
        if (this.inFlight.get(key) === controller) {
          this.inFlight.delete(key);
        }
      });
  }

  private commitGpuTexture(
    key: string,
    width: number,
    height: number,
    byteLength: number,
    format: GpuTextureFormat,
    filter: number,
    upload: (gl: WebGL2RenderingContext) => void
  ): boolean {
    if (byteLength > this.maxGpuBytes) {
      this.failedTiles.add(key);
      return false;
    }
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) return false;

    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    upload(gl);

    this.gpuCache.set(key, { texture, width, height, byteLength, format });
    this.gpuBytes += byteLength;
    this.evictIfNeeded(key);
    return this.gpuCache.has(key);
  }

  private estimateTileBytes(source: SlideSource, level: PyramidLevel, col: number, row: number): number {
    const x0 = col * level.tileWidth;
    const y0 = row * level.tileHeight;
    const w = Math.min(level.tileWidth, Math.max(1, level.width - x0));
    const h = Math.min(level.tileHeight, Math.max(1, level.height - y0));
    let bpp = 4; // brightfield RGBA8 (incl. expanded grayscale) and float32 R32F
    if (source.metadata.renderMode === 'fluorescence') {
      if (source.metadata.dtype === 'uint16') bpp = 2;
      else if (source.metadata.dtype === 'uint8') bpp = 1;
    }
    return w * h * bpp;
  }

  private uploadTileTexture(
    key: string,
    tile: DecodedTile,
    renderMode: SlideSource['metadata']['renderMode']
  ): boolean {
    const existing = this.gpuCache.get(key);
    if (existing) {
      this.touchGpuEntry(key);
      return false;
    }

    const gl = this.gl;
    const w = tile.width;
    const h = tile.height;

    if (isImageBitmapLike(tile.data)) {
      const bitmap = tile.data;
      return this.commitGpuTexture(key, w, h, w * h * 4, 'rgba8', gl.LINEAR, (ctx) => {
        ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA8, ctx.RGBA, ctx.UNSIGNED_BYTE, bitmap);
      });
    }

    if (tile.dtype === 'uint16' && tile.data instanceof Uint16Array) {
      if (tile.channels === 1 && renderMode === 'fluorescence') {
        const data = tile.data;
        return this.commitGpuTexture(key, w, h, w * h * 2, 'r16ui', gl.NEAREST, (ctx) => {
          ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.R16UI, w, h, 0, ctx.RED_INTEGER, ctx.UNSIGNED_SHORT, data);
        });
      }
      const byteLength = w * h * 4;
      if (byteLength > this.maxGpuBytes) {
        this.failedTiles.add(key);
        return false;
      }
      const rgba = new Uint8Array(byteLength);
      const src = tile.data;
      const ch = tile.channels;
      for (let i = 0; i < w * h; i++) {
        const base = i * ch;
        rgba[i * 4] = src[base] >> 8;
        rgba[i * 4 + 1] = (ch > 1 ? src[base + 1] : src[base]) >> 8;
        rgba[i * 4 + 2] = (ch > 2 ? src[base + 2] : src[base]) >> 8;
        rgba[i * 4 + 3] = ch > 3 ? src[base + 3] >> 8 : 255;
      }
      return this.commitGpuTexture(key, w, h, byteLength, 'rgba8', gl.LINEAR, (ctx) => {
        ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA8, w, h, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, rgba);
      });
    }

    if (tile.dtype === 'float32' && tile.data instanceof Float32Array) {
      const data = tile.data;
      const filter = this.hasFloatLinear ? gl.LINEAR : gl.NEAREST;
      return this.commitGpuTexture(key, w, h, w * h * 4, 'r32f', filter, (ctx) => {
        ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.R32F, w, h, 0, ctx.RED, ctx.FLOAT, data);
      });
    }

    if (tile.data instanceof Uint8Array) {
      const data = tile.data;
      if (tile.channels === 4) {
        return this.commitGpuTexture(key, w, h, w * h * 4, 'rgba8', gl.LINEAR, (ctx) => {
          ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA8, w, h, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, data);
        });
      }
      if (tile.channels === 3) {
        return this.commitGpuTexture(key, w, h, w * h * 3, 'rgba8', gl.LINEAR, (ctx) => {
          ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGB8, w, h, 0, ctx.RGB, ctx.UNSIGNED_BYTE, data);
        });
      }
      if (renderMode === 'brightfield') {
        const byteLength = w * h * 4;
        if (byteLength > this.maxGpuBytes) {
          this.failedTiles.add(key);
          return false;
        }
        const rgba = new Uint8Array(byteLength);
        for (let i = 0; i < w * h; i++) {
          const v = data[i];
          rgba[i * 4] = v;
          rgba[i * 4 + 1] = v;
          rgba[i * 4 + 2] = v;
          rgba[i * 4 + 3] = 255;
        }
        return this.commitGpuTexture(key, w, h, byteLength, 'rgba8', gl.LINEAR, (ctx) => {
          ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA8, w, h, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, rgba);
        });
      }
      return this.commitGpuTexture(key, w, h, w * h, 'r8', gl.LINEAR, (ctx) => {
        ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.R8, w, h, 0, ctx.RED, ctx.UNSIGNED_BYTE, data);
      });
    }

    this.failedTiles.add(key);
    return false;
  }

  private touchGpuEntry(key: string): GpuTextureEntry | undefined {
    const entry = this.gpuCache.get(key);
    if (!entry) return undefined;
    this.gpuCache.delete(key);
    this.gpuCache.set(key, entry);
    return entry;
  }

  private evictIfNeeded(keepKey?: string): void {
    if (this.gpuBytes <= this.maxGpuBytes) return;

    // Tier 1: evict off-screen entries (neither target nor fallback, and not keepKey)
    for (const [key, entry] of this.gpuCache) {
      if (this.gpuBytes <= this.maxGpuBytes) return;
      if (key === keepKey || this.lastTargetKeys.has(key) || this.lastFallbackKeys.has(key)) continue;
      this.gl.deleteTexture(entry.texture);
      this.gpuCache.delete(key);
      this.gpuBytes -= entry.byteLength;
    }

    // Tier 2: evict fallback parent entries so incoming target tiles replace fallbacks cleanly
    for (const [key, entry] of this.gpuCache) {
      if (this.gpuBytes <= this.maxGpuBytes) return;
      if (key === keepKey || this.lastTargetKeys.has(key)) continue;
      this.gl.deleteTexture(entry.texture);
      this.gpuCache.delete(key);
      this.gpuBytes -= entry.byteLength;
    }

    // Tier 3: evict oldest active target entries (still protecting keepKey)
    for (const [key, entry] of this.gpuCache) {
      if (this.gpuBytes <= this.maxGpuBytes) return;
      if (key === keepKey) continue;
      this.gl.deleteTexture(entry.texture);
      this.gpuCache.delete(key);
      this.gpuBytes -= entry.byteLength;
    }

    // Safety cap: evict anything remaining if still above maxGpuBytes
    for (const [key, entry] of this.gpuCache) {
      if (this.gpuBytes <= this.maxGpuBytes) return;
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
