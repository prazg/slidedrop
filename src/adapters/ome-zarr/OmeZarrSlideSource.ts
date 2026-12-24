import * as zarr from 'zarrita';
import { SlideLoadError } from '../../core/errors';
import { createVirtualDirectoryFromFiles, normalizePath } from '../../core/vfs';
import type {
  ChannelHistogram,
  ChannelMetadata,
  DatasetEntry,
  DecodedTile,
  PixelDtype,
  PyramidLevel,
  RenderMode,
  SlideMetadata,
  SlideSource,
  SlideSourceAdapter,
  TileRequest,
  VirtualDirectory,
} from '../../core/types';
import { LocalZarrStore, registerZarrCodecs } from './localStore';

interface NgffAxis {
  name: string;
  type?: string;
  unit?: string;
}

interface NgffTransform {
  type: string;
  scale?: number[];
  translation?: number[];
}

interface NgffDataset {
  path: string;
  coordinateTransformations?: NgffTransform[];
}

interface NgffMultiscale {
  version?: string;
  name?: string;
  axes?: Array<NgffAxis | string>;
  datasets: NgffDataset[];
  coordinateTransformations?: NgffTransform[];
}

interface OmeroChannel {
  label?: string;
  color?: string;
  window?: {
    start?: number;
    end?: number;
    min?: number;
    max?: number;
  };
}

interface OmeroMetadata {
  channels?: OmeroChannel[];
  rdefs?: {
    model?: string;
    defaultT?: number;
    defaultZ?: number;
  };
}

function isBrightfieldOmeZarr(
  dtype: PixelDtype,
  sizeC: number,
  omero: OmeroMetadata | undefined
): boolean {
  if (dtype !== 'uint8' || (sizeC !== 3 && sizeC !== 4)) {
    return false;
  }
  const channels = omero?.channels;
  if (!channels || channels.length === 0) {
    return true;
  }
  const model = omero?.rdefs?.model?.trim().toLowerCase();
  if (model === 'color') {
    return true;
  }
  if (model === 'greyscale' || model === 'grayscale') {
    return false;
  }
  const labels = channels.slice(0, sizeC).map((c) => (c.label ?? '').trim().toLowerCase());
  const isRgbLabels =
    labels.length >= 3 &&
    (labels[0] === 'r' || labels[0] === 'red') &&
    (labels[1] === 'g' || labels[1] === 'green') &&
    (labels[2] === 'b' || labels[2] === 'blue') &&
    (sizeC === 3 || labels[3] === 'a' || labels[3] === 'alpha' || !labels[3]);
  return isRgbLabels;
}

interface DetectedNgffLayout {
  version: '0.4' | '0.5';
  subPrefix: string;
  multiscale: NgffMultiscale;
  omero?: OmeroMetadata;
}

interface OpenedLevel {
  meta: PyramidLevel;
  array: zarr.Array<zarr.DataType, LocalZarrStore>;
  axes: string[];
  xIdx: number;
  yIdx: number;
  cIdx: number;
  zIdx: number;
  tIdx: number;
}

const DEFAULT_PALETTE: ReadonlyArray<[number, number, number]> = [
  [59, 130, 246], // blue
  [34, 197, 94], // green
  [244, 63, 94], // rose
  [234, 179, 8], // amber
  [34, 211, 238], // cyan
  [168, 85, 247], // purple
  [249, 115, 22], // orange
  [255, 255, 255], // white
];

async function readJsonFromDir(
  dir: VirtualDirectory,
  relPath: string
): Promise<Record<string, unknown> | undefined> {
  const vf = await dir.getFileByRelativePath(relPath);
  if (!vf || vf.size === 0 || vf.size > 16 * 1024 * 1024) {
    return undefined;
  }
  try {
    const buf = await vf.slice(0, vf.size);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(buf));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isMultiscaleArray(value: unknown): value is NgffMultiscale[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    typeof value[0] === 'object' &&
    value[0] !== null &&
    Array.isArray((value[0] as NgffMultiscale).datasets) &&
    (value[0] as NgffMultiscale).datasets.length > 0
  );
}

async function detectLayoutAtPrefix(
  dir: VirtualDirectory,
  subPrefix: string
): Promise<DetectedNgffLayout | undefined> {
  const join = (file: string) => (subPrefix ? `${subPrefix}/${file}` : file);

  // Check Zarr v3 / OME-NGFF v0.5 (`zarr.json`)
  const zarrJson = await readJsonFromDir(dir, join('zarr.json'));
  if (zarrJson && zarrJson.node_type === 'group') {
    const attrs = (zarrJson.attributes ?? {}) as Record<string, unknown>;
    const ome = (attrs.ome ?? undefined) as Record<string, unknown> | undefined;
    if (ome && isMultiscaleArray(ome.multiscales)) {
      return {
        version: '0.5',
        subPrefix,
        multiscale: ome.multiscales[0],
        omero: ome.omero as OmeroMetadata | undefined,
      };
    }
    if (isMultiscaleArray(attrs.multiscales)) {
      return {
        version: '0.5',
        subPrefix,
        multiscale: attrs.multiscales[0],
        omero: attrs.omero as OmeroMetadata | undefined,
      };
    }
  }

  // Check Zarr v2 / OME-NGFF v0.4 (`.zattrs`)
  const zattrs = await readJsonFromDir(dir, join('.zattrs'));
  if (zattrs && isMultiscaleArray(zattrs.multiscales)) {
    return {
      version: '0.4',
      subPrefix,
      multiscale: zattrs.multiscales[0],
      omero: zattrs.omero as OmeroMetadata | undefined,
    };
  }

  return undefined;
}

async function detectNgffLayout(dir: VirtualDirectory): Promise<DetectedNgffLayout | undefined> {
  const rootLayout = await detectLayoutAtPrefix(dir, '');
  if (rootLayout) {
    return rootLayout;
  }

  // bioformats2raw nested layout (e.g. `0/.zattrs` or `0/zarr.json`)
  const nestedLayout = await detectLayoutAtPrefix(dir, '0');
  if (nestedLayout) {
    return nestedLayout;
  }

  return undefined;
}

function parseHexColor(hex: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!hex) return fallback;
  const cleaned = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return fallback;
  }
  return [
    parseInt(cleaned.slice(0, 2), 16),
    parseInt(cleaned.slice(2, 4), 16),
    parseInt(cleaned.slice(4, 6), 16),
  ];
}

function unitToMicrometers(unit: string | undefined): number | undefined {
  if (!unit) return undefined;
  const normalized = unit.trim().toLowerCase();
  if (
    normalized === 'micrometer' ||
    normalized === 'micrometre' ||
    normalized === 'um' ||
    normalized === 'µm' ||
    normalized === 'μm'
  ) {
    return 1;
  }
  if (normalized === 'nanometer' || normalized === 'nanometre' || normalized === 'nm') {
    return 0.001;
  }
  if (normalized === 'millimeter' || normalized === 'millimetre' || normalized === 'mm') {
    return 1000;
  }
  if (normalized === 'meter' || normalized === 'metre' || normalized === 'm') {
    return 1e6;
  }
  return undefined;
}

function normalizeAxes(
  multiscaleAxes: Array<NgffAxis | string> | undefined,
  dimensionNames: string[] | undefined,
  shape: number[]
): NgffAxis[] {
  if (multiscaleAxes && multiscaleAxes.length === shape.length) {
    return multiscaleAxes.map((axis) =>
      typeof axis === 'string' ? { name: axis.toLowerCase() } : { ...axis, name: axis.name.toLowerCase() }
    );
  }
  if (dimensionNames && dimensionNames.length === shape.length) {
    return dimensionNames.map((name) => ({ name: name.toLowerCase() }));
  }
  const rank = shape.length;
  if (rank === 2) return [{ name: 'y' }, { name: 'x' }];
  if (rank === 3) {
    const lastDim = shape[2];
    const firstDim = shape[0];
    if ((lastDim === 3 || lastDim === 4) && firstDim > 4) {
      return [{ name: 'y' }, { name: 'x' }, { name: 'c' }];
    }
    return [{ name: 'c' }, { name: 'y' }, { name: 'x' }];
  }
  if (rank === 4) return [{ name: 'c' }, { name: 'z' }, { name: 'y' }, { name: 'x' }];
  if (rank === 5) return [{ name: 't' }, { name: 'c' }, { name: 'z' }, { name: 'y' }, { name: 'x' }];

  const fallback: NgffAxis[] = [];
  for (let i = 0; i < rank - 2; i++) {
    fallback.push({ name: `dim${i}` });
  }
  fallback.push({ name: 'y' }, { name: 'x' });
  return fallback;
}

function mapDtype(raw: zarr.DataType): PixelDtype {
  if (raw === 'uint8') return 'uint8';
  if (raw === 'uint16') return 'uint16';
  if (raw === 'float32') return 'float32';
  return 'float32';
}

function extractMpp(
  multiscale: NgffMultiscale,
  dataset: NgffDataset,
  axes: NgffAxis[],
  xIdx: number,
  yIdx: number
): { mppX?: number; mppY?: number; calibrationSource?: string } {
  const datasetScale = dataset.coordinateTransformations?.find((t) => t.type === 'scale')?.scale;
  const globalScale = multiscale.coordinateTransformations?.find((t) => t.type === 'scale')?.scale;

  if (!datasetScale && !globalScale) {
    return {};
  }

  const getAxisScale = (idx: number): number | undefined => {
    const dsVal = datasetScale && idx < datasetScale.length ? datasetScale[idx] : 1;
    const gVal = globalScale && idx < globalScale.length ? globalScale[idx] : 1;
    const combined = dsVal * gVal;
    return Number.isFinite(combined) && combined > 0 ? combined : undefined;
  };

  const xFactor = unitToMicrometers(axes[xIdx]?.unit);
  const yFactor = unitToMicrometers(axes[yIdx]?.unit);
  const xScale = getAxisScale(xIdx);
  const yScale = getAxisScale(yIdx);

  const mppX = xScale !== undefined && xFactor !== undefined ? xScale * xFactor : undefined;
  const mppY = yScale !== undefined && yFactor !== undefined ? yScale * yFactor : undefined;

  if (mppX !== undefined || mppY !== undefined) {
    return {
      mppX,
      mppY,
      calibrationSource: `OME-NGFF ${multiscale.version ?? '0.4'} coordinateTransformations`,
    };
  }
  return {};
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function computeHistogram(
  values: Uint8Array | Uint16Array | Float32Array,
  dtype: PixelDtype
): ChannelHistogram {
  const bins = new Uint32Array(256);
  const count = values.length;
  if (count === 0) {
    return { bins, min: 0, max: 0, p01: 0, p998: 0 };
  }

  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < count; i++) {
    const v = values[i];
    if (Number.isFinite(v)) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return { bins, min: 0, max: 0, p01: 0, p998: 0 };
  }

  const span = max - min;
  const invSpan = span > 0 ? 255 / span : 0;
  for (let i = 0; i < count; i++) {
    const v = values[i];
    const bin = span > 0 ? clamp(Math.round((v - min) * invSpan), 0, 255) : 0;
    bins[bin]++;
  }

  const quantile = (q: number): number => {
    const target = Math.max(1, Math.round(count * q));
    let acc = 0;
    for (let b = 0; b < 256; b++) {
      acc += bins[b];
      if (acc >= target) {
        return span > 0 ? min + (b / 255) * span : min;
      }
    }
    return max;
  };

  const p01 = quantile(0.01);
  const p998 = quantile(0.998);
  return {
    bins,
    min: dtype === 'float32' ? min : Math.round(min),
    max: dtype === 'float32' ? max : Math.round(max),
    p01: dtype === 'float32' ? p01 : Math.round(p01),
    p998: dtype === 'float32' ? p998 : Math.round(p998),
  };
}

function copyPlaneToTypedArray(
  raw: ArrayLike<number | bigint>,
  shape: number[],
  stride: number[],
  height: number,
  width: number,
  targetDtype: PixelDtype
): Uint8Array | Uint16Array | Float32Array {
  const outLength = width * height;
  const out =
    targetDtype === 'uint8'
      ? new Uint8Array(outLength)
      : targetDtype === 'uint16'
        ? new Uint16Array(outLength)
        : new Float32Array(outLength);

  // Determine which remaining axes map to y and x (for 2D chunk: shape=[h, w] or [w, h])
  const yStride = shape.length >= 2 ? stride[0] : width;
  const xStride = shape.length >= 2 ? stride[1] : 1;

  for (let y = 0; y < height; y++) {
    const rowOff = y * yStride;
    const outRow = y * width;
    for (let x = 0; x < width; x++) {
      const sample = raw[rowOff + x * xStride];
      out[outRow + x] = typeof sample === 'bigint' ? Number(sample) : sample;
    }
  }
  return out;
}

function copyChunkToPlane(
  chunk: zarr.Chunk<zarr.DataType>,
  yPos: number,
  xPos: number,
  height: number,
  width: number,
  targetDtype: PixelDtype
): Uint8Array | Uint16Array | Float32Array {
  const raw = chunk.data as ArrayLike<number | bigint>;
  if (chunk.shape.length === 2) {
    // When xPos comes before yPos (e.g. X,Y ordering), swap strides
    const [s0, s1] = chunk.stride;
    const yStride = yPos < xPos ? s0 : s1;
    const xStride = yPos < xPos ? s1 : s0;
    const outLength = width * height;
    const out =
      targetDtype === 'uint8'
        ? new Uint8Array(outLength)
        : targetDtype === 'uint16'
          ? new Uint16Array(outLength)
          : new Float32Array(outLength);
    for (let y = 0; y < height; y++) {
      const rowBase = y * yStride;
      const outBase = y * width;
      for (let x = 0; x < width; x++) {
        const val = raw[rowBase + x * xStride];
        out[outBase + x] = typeof val === 'bigint' ? Number(val) : val;
      }
    }
    return out;
  }
  return copyPlaneToTypedArray(raw, chunk.shape, chunk.stride, height, width, targetDtype);
}

export class OmeZarrSlideSource implements SlideSource {
  readonly id: string;
  readonly engine = 'ome-zarr' as const;
  readonly metadata: SlideMetadata;

  private readonly levels: OpenedLevel[];
  private readonly dtype: PixelDtype;
  private readonly sizeC: number;
  private readonly sizeZ: number;
  private readonly sizeT: number;
  private closed = false;

  constructor(
    id: string,
    metadata: SlideMetadata,
    levels: OpenedLevel[],
    sizeC: number,
    sizeZ: number,
    sizeT: number
  ) {
    this.id = id;
    this.metadata = metadata;
    this.levels = levels;
    this.dtype = metadata.dtype;
    this.sizeC = sizeC;
    this.sizeZ = sizeZ;
    this.sizeT = sizeT;
  }

  async getTile(req: TileRequest, signal?: AbortSignal): Promise<DecodedTile> {
    if (this.closed) {
      throw new SlideLoadError('DECODE_FAILED', 'OME-Zarr slide source is already closed.');
    }
    if (signal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Tile request aborted.');
    }

    const levelEntry = this.levels[req.level];
    if (!levelEntry) {
      throw new SlideLoadError('DECODE_FAILED', `Invalid pyramid level ${req.level}.`);
    }

    const { meta, array, xIdx, yIdx, cIdx, zIdx, tIdx } = levelEntry;
    const x0 = req.col * meta.tileWidth;
    const y0 = req.row * meta.tileHeight;
    const x1 = Math.min(x0 + meta.tileWidth, meta.width);
    const y1 = Math.min(y0 + meta.tileHeight, meta.height);

    if (x0 < 0 || y0 < 0 || x0 >= meta.width || y0 >= meta.height) {
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Tile (${req.col}, ${req.row}) out of bounds for level ${req.level}.`
      );
    }

    const width = x1 - x0;
    const height = y1 - y0;

    // Brightfield interleaved RGB / RGBA when no single channel is requested
    if (
      this.metadata.renderMode === 'brightfield' &&
      req.channel === undefined &&
      cIdx >= 0 &&
      (this.sizeC === 3 || this.sizeC === 4) &&
      this.dtype === 'uint8'
    ) {
      const sel: Array<number | zarr.Slice | null> = new Array(array.shape.length).fill(0);
      sel[xIdx] = zarr.slice(x0, x1);
      sel[yIdx] = zarr.slice(y0, y1);
      sel[cIdx] = zarr.slice(0, this.sizeC);
      if (zIdx >= 0) sel[zIdx] = clamp(req.z ?? 0, 0, this.sizeZ - 1);
      if (tIdx >= 0) sel[tIdx] = clamp(req.t ?? 0, 0, this.sizeT - 1);

      const chunk = (await zarr.get(array, sel, { signal })) as zarr.Chunk<zarr.DataType>;
      const raw = chunk.data as ArrayLike<number>;
      const remaining = [cIdx, yIdx, xIdx]
        .map((origIdx) => ({ origIdx, name: origIdx === cIdx ? 'c' : origIdx === yIdx ? 'y' : 'x' }))
        .sort((a, b) => a.origIdx - b.origIdx);
      const cPos = remaining.findIndex((r) => r.name === 'c');
      const yPos = remaining.findIndex((r) => r.name === 'y');
      const xPos = remaining.findIndex((r) => r.name === 'x');
      const cStride = chunk.stride[cPos];
      const yStride = chunk.stride[yPos];
      const xStride = chunk.stride[xPos];
      const chCount: 3 | 4 = this.sizeC === 4 ? 4 : 3;
      const out = new Uint8Array(width * height * chCount);

      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const dst = (y * width + x) * chCount;
          const base = y * yStride + x * xStride;
          for (let c = 0; c < chCount; c++) {
            out[dst + c] = raw[base + c * cStride];
          }
        }
      }

      return {
        width,
        height,
        channels: chCount,
        dtype: 'uint8',
        data: out,
        byteLength: out.byteLength,
      };
    }

    // Single-channel slice (fluorescence or explicit channel)
    const sel: Array<number | zarr.Slice | null> = new Array(array.shape.length).fill(0);
    sel[xIdx] = zarr.slice(x0, x1);
    sel[yIdx] = zarr.slice(y0, y1);
    if (cIdx >= 0) sel[cIdx] = clamp(req.channel ?? 0, 0, this.sizeC - 1);
    if (zIdx >= 0) sel[zIdx] = clamp(req.z ?? 0, 0, this.sizeZ - 1);
    if (tIdx >= 0) sel[tIdx] = clamp(req.t ?? 0, 0, this.sizeT - 1);

    const chunk = await zarr.get(array, sel, { signal });
    if (!chunk || typeof chunk !== 'object' || !('data' in chunk)) {
      throw new SlideLoadError('DECODE_FAILED', 'Unexpected scalar result from Zarr slice.');
    }

    const data = copyChunkToPlane(chunk as zarr.Chunk<zarr.DataType>, yIdx, xIdx, height, width, this.dtype);
    return {
      width,
      height,
      channels: 1,
      dtype: this.dtype,
      data,
      byteLength: data.byteLength,
    };
  }

  async sampleChannelHistogram(channel: number, z = 0): Promise<ChannelHistogram> {
    const lowestIdx = this.levels.length - 1;
    const lowest = this.levels[lowestIdx];
    const { array, meta, xIdx, yIdx, cIdx, zIdx, tIdx } = lowest;

    const sampleW = Math.min(meta.width, 512);
    const sampleH = Math.min(meta.height, 512);
    const xStart = Math.floor((meta.width - sampleW) / 2);
    const yStart = Math.floor((meta.height - sampleH) / 2);

    const sel: Array<number | zarr.Slice | null> = new Array(array.shape.length).fill(0);
    sel[xIdx] = zarr.slice(xStart, xStart + sampleW);
    sel[yIdx] = zarr.slice(yStart, yStart + sampleH);
    if (cIdx >= 0) sel[cIdx] = clamp(channel, 0, this.sizeC - 1);
    if (zIdx >= 0) sel[zIdx] = clamp(z, 0, this.sizeZ - 1);
    if (tIdx >= 0) sel[tIdx] = 0;

    const chunk = (await zarr.get(array, sel)) as zarr.Chunk<zarr.DataType>;
    const plane = copyChunkToPlane(chunk, yIdx, xIdx, sampleH, sampleW, this.dtype);
    return computeHistogram(plane, this.dtype);
  }

  async getThumbnail(maxDim = 512): Promise<DecodedTile | null> {
    if (this.closed || this.levels.length === 0) {
      return null;
    }
    const lowestIdx = this.levels.length - 1;
    const lowest = this.levels[lowestIdx];
    const { width: srcW, height: srcH, tileWidth, tileHeight, cols, rows } = lowest.meta;
    const channel = this.metadata.renderMode === 'brightfield' ? undefined : 0;

    if (cols === 1 && rows === 1) {
      const tile = await this.getTile({
        level: lowestIdx,
        col: 0,
        row: 0,
        channel,
        z: 0,
        t: 0,
      });

      if (tile.width <= maxDim && tile.height <= maxDim) {
        return tile;
      }

      const scale = Math.min(maxDim / tile.width, maxDim / tile.height);
      const dstW = Math.max(1, Math.round(tile.width * scale));
      const dstH = Math.max(1, Math.round(tile.height * scale));
      const srcData = tile.data as Uint8Array | Uint16Array | Float32Array;
      const out =
        tile.dtype === 'uint8'
          ? new Uint8Array(dstW * dstH * tile.channels)
          : tile.dtype === 'uint16'
            ? new Uint16Array(dstW * dstH * tile.channels)
            : new Float32Array(dstW * dstH * tile.channels);

      for (let y = 0; y < dstH; y++) {
        const sy = Math.min(tile.height - 1, Math.floor((y / dstH) * tile.height));
        for (let x = 0; x < dstW; x++) {
          const sx = Math.min(tile.width - 1, Math.floor((x / dstW) * tile.width));
          const srcBase = (sy * tile.width + sx) * tile.channels;
          const dstBase = (y * dstW + x) * tile.channels;
          for (let c = 0; c < tile.channels; c++) {
            out[dstBase + c] = srcData[srcBase + c];
          }
        }
      }

      return {
        width: dstW,
        height: dstH,
        channels: tile.channels,
        dtype: tile.dtype,
        data: out,
        byteLength: out.byteLength,
      };
    }

    // Multi-tile lowest pyramid level: composite/downsample across the full extent.
    const scale = Math.min(1, maxDim / srcW, maxDim / srcH);
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));
    const channels: 1 | 3 | 4 =
      this.metadata.renderMode === 'brightfield' && this.dtype === 'uint8'
        ? this.sizeC === 4
          ? 4
          : 3
        : 1;
    const out =
      this.dtype === 'uint8'
        ? new Uint8Array(dstW * dstH * channels)
        : this.dtype === 'uint16'
          ? new Uint16Array(dstW * dstH * channels)
          : new Float32Array(dstW * dstH * channels);

    const tileBuckets = new Map<string, { col: number; row: number; pts: Array<{ dx: number; dy: number; sx: number; sy: number }> }>();
    for (let dy = 0; dy < dstH; dy++) {
      const sy = Math.min(srcH - 1, Math.floor((dy / dstH) * srcH));
      const row = Math.floor(sy / tileHeight);
      for (let dx = 0; dx < dstW; dx++) {
        const sx = Math.min(srcW - 1, Math.floor((dx / dstW) * srcW));
        const col = Math.floor(sx / tileWidth);
        const key = `${col}:${row}`;
        let bucket = tileBuckets.get(key);
        if (!bucket) {
          bucket = { col, row, pts: [] };
          tileBuckets.set(key, bucket);
        }
        bucket.pts.push({ dx, dy, sx: sx - col * tileWidth, sy: sy - row * tileHeight });
      }
    }

    for (const bucket of tileBuckets.values()) {
      const tile = await this.getTile({
        level: lowestIdx,
        col: bucket.col,
        row: bucket.row,
        channel,
        z: 0,
        t: 0,
      });
      const srcData = tile.data as Uint8Array | Uint16Array | Float32Array;
      for (const pt of bucket.pts) {
        const sBase = (Math.min(pt.sy, tile.height - 1) * tile.width + Math.min(pt.sx, tile.width - 1)) * tile.channels;
        const dBase = (pt.dy * dstW + pt.dx) * channels;
        for (let c = 0; c < Math.min(tile.channels, channels); c++) {
          out[dBase + c] = srcData[sBase + c];
        }
      }
    }

    return {
      width: dstW,
      height: dstH,
      channels,
      dtype: this.dtype,
      data: out,
      byteLength: out.byteLength,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export const OmeZarrAdapter: SlideSourceAdapter = {
  engine: 'ome-zarr',
  priority: 90,

  async canOpen(entry: DatasetEntry): Promise<boolean> {
    if (entry.kind === 'ome-zarr') {
      return true;
    }
    const dir = entry.directory;
    if (!dir) {
      return false;
    }
    if (dir.name.toLowerCase().endsWith('.zarr')) {
      return true;
    }
    const layout = await detectNgffLayout(dir);
    return layout !== undefined;
  },

  async open(entry: DatasetEntry): Promise<SlideSource> {
    registerZarrCodecs();

    const dir =
      entry.directory ??
      (entry.files.length > 0
        ? createVirtualDirectoryFromFiles(entry.label || 'ome.zarr', entry.files)
        : undefined);

    if (!dir) {
      throw new SlideLoadError('CORRUPT_HEADER', 'OME-Zarr directory is missing or empty.');
    }

    const layout = await detectNgffLayout(dir);
    if (!layout) {
      throw new SlideLoadError(
        'CORRUPT_HEADER',
        `Could not locate OME-NGFF multiscales metadata in "${entry.label}".`,
        {
          hint: 'Expected `.zattrs` (v0.4), `zarr.json` (v0.5), or bioformats2raw nested `0/.zattrs` / `0/zarr.json`.',
        }
      );
    }

    const store = new LocalZarrStore(dir, layout.subPrefix);
    const rootLoc = zarr.root(store);

    const rawLevels: Array<{
      dataset: NgffDataset;
      array: zarr.Array<zarr.DataType, LocalZarrStore>;
      axes: NgffAxis[];
      xIdx: number;
      yIdx: number;
      cIdx: number;
      zIdx: number;
      tIdx: number;
      width: number;
      height: number;
    }> = [];

    for (const dataset of layout.multiscale.datasets) {
      const dsPath = normalizePath(dataset.path);
      const loc = rootLoc.resolve(dsPath);
      const array =
        layout.version === '0.5'
          ? await zarr.open.v3(loc, { kind: 'array' })
          : await zarr.open.v2(loc, { kind: 'array' });

      const axes = normalizeAxes(layout.multiscale.axes, array.dimensionNames, array.shape);
      const xIdx = axes.findIndex((a) => a.name === 'x');
      const yIdx = axes.findIndex((a) => a.name === 'y');
      if (xIdx < 0 || yIdx < 0) {
        throw new SlideLoadError(
          'CORRUPT_HEADER',
          `OME-Zarr dataset "${dsPath}" is missing required x/y axes.`
        );
      }

      rawLevels.push({
        dataset,
        array,
        axes,
        xIdx,
        yIdx,
        cIdx: axes.findIndex((a) => a.name === 'c'),
        zIdx: axes.findIndex((a) => a.name === 'z'),
        tIdx: axes.findIndex((a) => a.name === 't'),
        width: array.shape[xIdx],
        height: array.shape[yIdx],
      });
    }

    rawLevels.sort((a, b) => b.width - a.width);
    const base = rawLevels[0];
    const sizeC = base.cIdx >= 0 ? base.array.shape[base.cIdx] : 1;
    const sizeZ = base.zIdx >= 0 ? base.array.shape[base.zIdx] : 1;
    const sizeT = base.tIdx >= 0 ? base.array.shape[base.tIdx] : 1;
    const dtype = mapDtype(base.array.dtype);

    const levels: OpenedLevel[] = rawLevels.map((lvl, index) => {
      const rawTileW = lvl.array.chunks[lvl.xIdx] || 256;
      const rawTileH = lvl.array.chunks[lvl.yIdx] || 256;
      const tileWidth = Math.max(1, Math.min(rawTileW, 1024));
      const tileHeight = Math.max(1, Math.min(rawTileH, 1024));
      return {
        meta: {
          level: index,
          width: lvl.width,
          height: lvl.height,
          tileWidth,
          tileHeight,
          downsample: base.width / lvl.width,
          cols: Math.ceil(lvl.width / tileWidth),
          rows: Math.ceil(lvl.height / tileHeight),
        },
        array: lvl.array,
        axes: lvl.axes.map((a) => a.name),
        xIdx: lvl.xIdx,
        yIdx: lvl.yIdx,
        cIdx: lvl.cIdx,
        zIdx: lvl.zIdx,
        tIdx: lvl.tIdx,
      };
    });

    const renderMode: RenderMode = isBrightfieldOmeZarr(dtype, sizeC, layout.omero)
      ? 'brightfield'
      : 'fluorescence';

    const channels: ChannelMetadata[] = Array.from({ length: sizeC }, (_, i) => {
      const omeroCh = layout.omero?.channels?.[i];
      const fallbackColor = DEFAULT_PALETTE[i % DEFAULT_PALETTE.length];
      const start = omeroCh?.window?.start;
      const end = omeroCh?.window?.end;
      return {
        index: i,
        name: omeroCh?.label || `Channel ${i}`,
        defaultColor: parseHexColor(omeroCh?.color, fallbackColor),
        defaultRange:
          typeof start === 'number' && typeof end === 'number' ? [start, end] : undefined,
      };
    });

    const { mppX, mppY, calibrationSource } = extractMpp(
      layout.multiscale,
      base.dataset,
      base.axes,
      base.xIdx,
      base.yIdx
    );

    const metadata: SlideMetadata = {
      name: layout.multiscale.name || entry.label || dir.name,
      formatLabel: layout.version === '0.5' ? 'OME-Zarr v0.5' : 'OME-Zarr v0.4',
      width: base.width,
      height: base.height,
      levels: levels.map((l) => l.meta),
      renderMode,
      dtype,
      channels,
      sizeZ,
      sizeT,
      mppX,
      mppY,
      calibrationSource,
      associatedImages: [],
      properties: {
        ngffVersion: layout.version,
        layoutPrefix: layout.subPrefix || '/',
      },
    };

    return new OmeZarrSlideSource(entry.id, metadata, levels, sizeC, sizeZ, sizeT);
  },
};
