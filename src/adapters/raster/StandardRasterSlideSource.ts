import { SlideLoadError } from '../../core/errors';
import type {
  DatasetEntry,
  DecodedTile,
  PyramidLevel,
  SlideMetadata,
  SlideSource,
  SlideSourceAdapter,
  TileRequest,
} from '../../core/types';

export type RasterDecoderFn = (
  blob: Blob
) => Promise<{ width: number; height: number; rgba: Uint8Array } | ImageBitmap>;

const RASTER_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'];
const TILE_SIZE = 256;

interface MipLevelBuffer {
  meta: PyramidLevel;
  rgba: Uint8Array;
}

function isRasterFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return RASTER_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function isImageBitmapLike(value: unknown): value is ImageBitmap {
  return (
    typeof ImageBitmap !== 'undefined' && value instanceof ImageBitmap
  ) || (
    typeof value === 'object' &&
    value !== null &&
    'width' in value &&
    'height' in value &&
    !('rgba' in value)
  );
}

async function defaultRasterDecoder(
  blob: Blob
): Promise<{ width: number; height: number; rgba: Uint8Array } | ImageBitmap> {
  if (typeof createImageBitmap !== 'function') {
    throw new SlideLoadError(
      'DECODE_FAILED',
      'Raster decoding requires createImageBitmap in the browser.'
    );
  }
  return createImageBitmap(blob);
}

function extractRgbaFromBitmap(bitmap: ImageBitmap): {
  width: number;
  height: number;
  rgba: Uint8Array;
} {
  const width = bitmap.width;
  const height = bitmap.height;

  if (typeof OffscreenCanvas === 'function') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new SlideLoadError('DECODE_FAILED', 'Could not create 2D OffscreenCanvas context.');
    }
    ctx.drawImage(bitmap, 0, 0);
    const imgData = ctx.getImageData(0, 0, width, height);
    return {
      width,
      height,
      rgba: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength).slice(),
    };
  }

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new SlideLoadError('DECODE_FAILED', 'Could not create 2D canvas context.');
    }
    ctx.drawImage(bitmap, 0, 0);
    const imgData = ctx.getImageData(0, 0, width, height);
    return {
      width,
      height,
      rgba: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength).slice(),
    };
  }

  throw new SlideLoadError('DECODE_FAILED', 'No canvas API available to extract raster pixels.');
}

function downsampleBox2x(
  src: Uint8Array,
  srcW: number,
  srcH: number
): { width: number; height: number; rgba: Uint8Array } {
  const dstW = Math.max(1, Math.ceil(srcW / 2));
  const dstH = Math.max(1, Math.ceil(srcH / 2));
  const dst = new Uint8Array(dstW * dstH * 4);

  for (let y = 0; y < dstH; y++) {
    const sy0 = y * 2;
    const sy1 = Math.min(srcH - 1, sy0 + 1);
    for (let x = 0; x < dstW; x++) {
      const sx0 = x * 2;
      const sx1 = Math.min(srcW - 1, sx0 + 1);
      const p00 = (sy0 * srcW + sx0) * 4;
      const p10 = (sy0 * srcW + sx1) * 4;
      const p01 = (sy1 * srcW + sx0) * 4;
      const p11 = (sy1 * srcW + sx1) * 4;
      const dPtr = (y * dstW + x) * 4;

      dst[dPtr] = (src[p00] + src[p10] + src[p01] + src[p11]) >> 2;
      dst[dPtr + 1] = (src[p00 + 1] + src[p10 + 1] + src[p01 + 1] + src[p11 + 1]) >> 2;
      dst[dPtr + 2] = (src[p00 + 2] + src[p10 + 2] + src[p01 + 2] + src[p11 + 2]) >> 2;
      dst[dPtr + 3] = (src[p00 + 3] + src[p10 + 3] + src[p01 + 3] + src[p11 + 3]) >> 2;
    }
  }

  return { width: dstW, height: dstH, rgba: dst };
}

function buildMipPyramid(baseW: number, baseH: number, baseRgba: Uint8Array): MipLevelBuffer[] {
  const levels: MipLevelBuffer[] = [];
  let curW = baseW;
  let curH = baseH;
  let curRgba = baseRgba;
  let levelIdx = 0;

  while (true) {
    levels.push({
      meta: {
        level: levelIdx,
        width: curW,
        height: curH,
        tileWidth: TILE_SIZE,
        tileHeight: TILE_SIZE,
        downsample: baseW / curW,
        cols: Math.ceil(curW / TILE_SIZE),
        rows: Math.ceil(curH / TILE_SIZE),
      },
      rgba: curRgba,
    });

    if (Math.max(curW, curH) <= TILE_SIZE) {
      break;
    }

    const next = downsampleBox2x(curRgba, curW, curH);
    curW = next.width;
    curH = next.height;
    curRgba = next.rgba;
    levelIdx++;
  }

  return levels;
}

function parseOptionalPositiveFloat(val: string | undefined): number | undefined {
  if (!val) return undefined;
  const num = Number.parseFloat(val);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

export class StandardRasterSlideSource implements SlideSource {
  readonly id: string;
  readonly engine = 'raster' as const;
  readonly metadata: SlideMetadata;

  private levels: MipLevelBuffer[];
  private closed = false;

  constructor(id: string, metadata: SlideMetadata, levels: MipLevelBuffer[]) {
    this.id = id;
    this.metadata = metadata;
    this.levels = levels;
  }

  async getTile(req: TileRequest, signal?: AbortSignal): Promise<DecodedTile> {
    if (this.closed) {
      throw new SlideLoadError('DECODE_FAILED', 'Raster slide source is already closed.');
    }
    if (signal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Tile request aborted.');
    }

    const lvl = this.levels[req.level];
    if (!lvl) {
      throw new SlideLoadError('DECODE_FAILED', `Invalid raster mipmap level ${req.level}.`);
    }

    const { meta, rgba } = lvl;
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

    const tileW = x1 - x0;
    const tileH = y1 - y0;
    const out = new Uint8Array(tileW * tileH * 4);
    const rowBytes = tileW * 4;

    for (let y = 0; y < tileH; y++) {
      const srcStart = ((y0 + y) * meta.width + x0) * 4;
      out.set(rgba.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
    }

    return {
      width: tileW,
      height: tileH,
      channels: 4,
      dtype: 'uint8',
      data: out,
      byteLength: out.byteLength,
    };
  }

  async getThumbnail(maxDim = 512): Promise<DecodedTile | null> {
    if (this.closed || this.levels.length === 0) {
      return null;
    }
    const smallest = this.levels[this.levels.length - 1];
    const { width: srcW, height: srcH } = smallest.meta;

    if (srcW <= maxDim && srcH <= maxDim) {
      const copy = smallest.rgba.slice();
      return {
        width: srcW,
        height: srcH,
        channels: 4,
        dtype: 'uint8',
        data: copy,
        byteLength: copy.byteLength,
      };
    }

    const scale = Math.min(maxDim / srcW, maxDim / srcH);
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));
    const out = new Uint8Array(dstW * dstH * 4);
    for (let y = 0; y < dstH; y++) {
      const sy = Math.min(srcH - 1, Math.floor((y / dstH) * srcH));
      for (let x = 0; x < dstW; x++) {
        const sx = Math.min(srcW - 1, Math.floor((x / dstW) * srcW));
        const sPtr = (sy * srcW + sx) * 4;
        const dPtr = (y * dstW + x) * 4;
        out[dPtr] = smallest.rgba[sPtr];
        out[dPtr + 1] = smallest.rgba[sPtr + 1];
        out[dPtr + 2] = smallest.rgba[sPtr + 2];
        out[dPtr + 3] = smallest.rgba[sPtr + 3];
      }
    }

    return {
      width: dstW,
      height: dstH,
      channels: 4,
      dtype: 'uint8',
      data: out,
      byteLength: out.byteLength,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.levels = [];
  }
}

export function createStandardRasterAdapter(decoder?: RasterDecoderFn): SlideSourceAdapter {
  const decodeFn = decoder ?? defaultRasterDecoder;

  return {
    engine: 'raster',
    priority: 20,

    async canOpen(entry: DatasetEntry): Promise<boolean> {
      const candidate = entry.primaryFile ?? entry.files[0];
      if (!candidate) {
        return false;
      }
      return isRasterFilename(candidate.name);
    },

    async open(entry: DatasetEntry): Promise<SlideSource> {
      const vf = entry.primaryFile ?? entry.files[0];
      if (!vf) {
        throw new SlideLoadError('CORRUPT_HEADER', 'No raster image file provided.');
      }

      const file = await vf.getFile();
      const decoded = await decodeFn(file);
      let width: number;
      let height: number;
      let rgba: Uint8Array;

      if (isImageBitmapLike(decoded)) {
        const extracted = extractRgbaFromBitmap(decoded);
        decoded.close?.();
        width = extracted.width;
        height = extracted.height;
        rgba = extracted.rgba;
      } else {
        width = decoded.width;
        height = decoded.height;
        rgba = decoded.rgba;
      }

      const levels = buildMipPyramid(width, height, rgba);
      const mppX = parseOptionalPositiveFloat(entry.extraMetadata?.mppX);
      const mppY = parseOptionalPositiveFloat(entry.extraMetadata?.mppY);
      const calibrationSource = entry.extraMetadata?.calibrationSource;

      const metadata: SlideMetadata = {
        name: entry.label || vf.name,
        formatLabel: `Standard Raster (${vf.name.split('.').pop()?.toUpperCase() || 'IMG'})`,
        width,
        height,
        levels: levels.map((l) => l.meta),
        renderMode: 'brightfield',
        dtype: 'uint8',
        channels: [
          { index: 0, name: 'Red', defaultColor: [255, 0, 0] },
          { index: 1, name: 'Green', defaultColor: [0, 255, 0] },
          { index: 2, name: 'Blue', defaultColor: [0, 0, 255] },
        ],
        sizeZ: 1,
        sizeT: 1,
        mppX,
        mppY,
        calibrationSource,
        associatedImages: [],
        properties: { ...(entry.extraMetadata ?? {}) },
      };

      return new StandardRasterSlideSource(entry.id, metadata, levels);
    },
  };
}

export const StandardRasterAdapter: SlideSourceAdapter = createStandardRasterAdapter();
