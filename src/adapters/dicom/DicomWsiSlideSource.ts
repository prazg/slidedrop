import dicomParser, { type DataSet, type Element as DicomElement } from 'dicom-parser';
import { SlideLoadError } from '../../core/errors';
import type {
  AssociatedImageRef,
  DatasetEntry,
  DecodedTile,
  PixelDtype,
  PyramidLevel,
  SlideMetadata,
  SlideSource,
  SlideSourceAdapter,
  TileRequest,
  VirtualFile,
} from '../../core/types';

export const MAX_JS_DICOM_BYTES = 256 * 1024 * 1024; // 256 MiB
export const DICOM_WSI_SOP_CLASS = '1.2.840.10008.5.1.4.1.1.77.1.6';

const DICOM_PEEK_BYTES = 65536;
const LARGE_DICOM_HINT =
  'Open SlideDrop in desktop Chrome or Edge with COOP/COEP enabled so multi-GB DICOM WSIs stream directly from disk via OpenSlide libdicom.';

const SUPPORTED_JPEG_TRANSFER_SYNTAXES = new Set([
  '1.2.840.10008.1.2.4.50', // JPEG Baseline (Process 1)
  '1.2.840.10008.1.2.4.51', // JPEG Extended (Process 2 & 4)
]);

const TRANSFER_SYNTAX_LABELS: Record<string, string> = {
  '1.2.840.10008.1.2.4.70': 'JPEG Lossless',
  '1.2.840.10008.1.2.4.80': 'JPEG-LS Lossless',
  '1.2.840.10008.1.2.4.81': 'JPEG-LS Near-Lossless',
  '1.2.840.10008.1.2.4.90': 'JPEG 2000 Lossless',
  '1.2.840.10008.1.2.4.91': 'JPEG 2000',
  '1.2.840.10008.1.2.4.201': 'HTJ2K Lossless',
  '1.2.840.10008.1.2.4.202': 'HTJ2K RPCL Lossless',
  '1.2.840.10008.1.2.4.203': 'HTJ2K',
  '1.2.840.10008.1.2.5': 'RLE Lossless',
};

function assertSupportedEncapsulatedSyntax(dataSet: DataSet): void {
  const ts = (dataSet.string('x00020010') ?? '').trim();
  if (ts && !SUPPORTED_JPEG_TRANSFER_SYNTAXES.has(ts)) {
    const label = TRANSFER_SYNTAX_LABELS[ts] ?? 'Unsupported Encapsulated Transfer Syntax';
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Encapsulated DICOM transfer syntax "${label}" (${ts}) is not supported by the JS fallback decoder.`,
      { hint: LARGE_DICOM_HINT }
    );
  }
}

interface ParsedDicomLevel {
  meta: PyramidLevel;
  dataSet: DataSet;
  pixelDataElement: DicomElement;
  samplesPerPixel: number;
  bitsAllocated: number;
  planarConfiguration: number;
  numberOfFrames: number;
  frameMap?: Map<string, number>;
  mppX?: number;
  mppY?: number;
  calibrationSource?: string;
}

interface ParsedAssociatedImage {
  name: string;
  width: number;
  height: number;
  dataSet: DataSet;
  pixelDataElement: DicomElement;
  samplesPerPixel: number;
  bitsAllocated: number;
  planarConfiguration: number;
}

function hasDicmMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 132 &&
    bytes[128] === 0x44 && // 'D'
    bytes[129] === 0x49 && // 'I'
    bytes[130] === 0x43 && // 'C'
    bytes[131] === 0x4d // 'M'
  );
}

function classifyImageType(dataSet: DataSet): 'VOLUME' | 'LABEL' | 'OVERVIEW' | 'THUMBNAIL' {
  const raw = dataSet.string('x00080008') ?? '';
  const tokens = raw
    .split('\\')
    .map((t) => t.trim().toUpperCase())
    .filter(Boolean);
  if (tokens.includes('LABEL')) return 'LABEL';
  if (tokens.includes('OVERVIEW')) return 'OVERVIEW';
  if (tokens.includes('THUMBNAIL')) return 'THUMBNAIL';
  return 'VOLUME';
}

function extractMppFromDataSet(
  dataSet: DataSet,
  totalWidth: number,
  totalHeight: number
): { mppX?: number; mppY?: number; calibrationSource?: string } {
  // 1. Top-level PixelSpacing (0028,0030): rowSpacing\colSpacing in mm
  const topSpacing = dataSet.string('x00280030');
  if (topSpacing) {
    const parts = topSpacing.split('\\').map((p) => Number.parseFloat(p.trim()));
    if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && parts[0] > 0 && parts[1] > 0) {
      return {
        mppY: parts[0] * 1000,
        mppX: parts[1] * 1000,
        calibrationSource: 'DICOM PixelSpacing',
      };
    }
  }

  // 2. SharedFunctionalGroupsSequence (5200,9229) -> PixelMeasuresSequence (0028,9110) -> PixelSpacing (0028,0030)
  const sharedSeq = dataSet.elements['x52009229'];
  const pmSeq = sharedSeq?.items?.[0]?.dataSet?.elements['x00289110'];
  const pmDs = pmSeq?.items?.[0]?.dataSet;
  if (pmDs) {
    const nestedSpacing = pmDs.string('x00280030');
    if (nestedSpacing) {
      const parts = nestedSpacing.split('\\').map((p) => Number.parseFloat(p.trim()));
      if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && parts[0] > 0 && parts[1] > 0) {
        return {
          mppY: parts[0] * 1000,
          mppX: parts[1] * 1000,
          calibrationSource: 'DICOM SharedFunctionalGroups PixelSpacing',
        };
      }
    }
  }

  // 3. ImagedVolumeWidth (0048,0001) / ImagedVolumeHeight (0048,0002) in mm
  const volWidthMm = dataSet.float('x00480001');
  const volHeightMm = dataSet.float('x00480002');
  const mppX =
    typeof volWidthMm === 'number' && Number.isFinite(volWidthMm) && volWidthMm > 0 && totalWidth > 0
      ? (volWidthMm * 1000) / totalWidth
      : undefined;
  const mppY =
    typeof volHeightMm === 'number' && Number.isFinite(volHeightMm) && volHeightMm > 0 && totalHeight > 0
      ? (volHeightMm * 1000) / totalHeight
      : undefined;

  if (mppX !== undefined || mppY !== undefined) {
    return {
      mppX,
      mppY,
      calibrationSource: 'DICOM ImagedVolumeWidth/Height',
    };
  }

  return {};
}

function buildSparseFrameMap(
  dataSet: DataSet,
  tileWidth: number,
  tileHeight: number
): Map<string, number> | undefined {
  const perFrameSeq = dataSet.elements['x52009230'];
  if (!perFrameSeq?.items || perFrameSeq.items.length === 0) {
    return undefined;
  }

  const map = new Map<string, number>();
  for (let frameIdx = 0; frameIdx < perFrameSeq.items.length; frameIdx++) {
    const itemDs = perFrameSeq.items[frameIdx]?.dataSet;
    const posSeq = itemDs?.elements['x0048021a'];
    const posDs = posSeq?.items?.[0]?.dataSet;
    if (!posDs) continue;
    const colPos = posDs.int32('x0048021e');
    const rowPos = posDs.int32('x0048021f');
    if (typeof colPos === 'number' && typeof rowPos === 'number') {
      // DICOM 1-based pixel coordinates
      const col = Math.floor((colPos - 1) / tileWidth);
      const row = Math.floor((rowPos - 1) / tileHeight);
      map.set(`${col}:${row}`, frameIdx);
    }
  }
  return map.size > 0 ? map : undefined;
}

function decodeUncompressedFrame(
  dataSet: DataSet,
  pixelDataElement: DicomElement,
  frameIndex: number,
  tileWidth: number,
  tileHeight: number,
  outWidth: number,
  outHeight: number,
  samplesPerPixel: number,
  bitsAllocated: number,
  planarConfiguration: number
): DecodedTile {
  const bytesPerSample = bitsAllocated === 16 ? 2 : 1;
  const framePixels = tileWidth * tileHeight;
  const frameBytes = framePixels * samplesPerPixel * bytesPerSample;
  const start = pixelDataElement.dataOffset + frameIndex * frameBytes;
  const byteArray = dataSet.byteArray;

  if (start < 0 || start + frameBytes > byteArray.byteLength) {
    throw new SlideLoadError('DECODE_FAILED', `DICOM pixel frame ${frameIndex} is truncated.`);
  }

  const ch: 1 | 3 | 4 = samplesPerPixel >= 4 ? 4 : samplesPerPixel === 3 ? 3 : 1;

  if (bytesPerSample === 2) {
    const out = new Uint16Array(outWidth * outHeight * ch);
    const view = new DataView(byteArray.buffer, byteArray.byteOffset + start, frameBytes);
    for (let y = 0; y < outHeight; y++) {
      for (let x = 0; x < outWidth; x++) {
        const srcIdx = y * tileWidth + x;
        const dstBase = (y * outWidth + x) * ch;
        for (let c = 0; c < ch; c++) {
          const sampleOffset =
            planarConfiguration === 1
              ? (c * framePixels + srcIdx) * 2
              : (srcIdx * samplesPerPixel + c) * 2;
          out[dstBase + c] = view.getUint16(sampleOffset, true);
        }
      }
    }
    return {
      width: outWidth,
      height: outHeight,
      channels: ch,
      dtype: 'uint16',
      data: out,
      byteLength: out.byteLength,
    };
  }

  const out = new Uint8Array(outWidth * outHeight * ch);
  for (let y = 0; y < outHeight; y++) {
    for (let x = 0; x < outWidth; x++) {
      const srcIdx = y * tileWidth + x;
      const dstBase = (y * outWidth + x) * ch;
      for (let c = 0; c < ch; c++) {
        const sampleOffset =
          planarConfiguration === 1
            ? start + c * framePixels + srcIdx
            : start + srcIdx * samplesPerPixel + c;
        out[dstBase + c] = byteArray[sampleOffset];
      }
    }
  }

  return {
    width: outWidth,
    height: outHeight,
    channels: ch,
    dtype: 'uint8',
    data: out,
    byteLength: out.byteLength,
  };
}

function readEncapsulatedFrameBytes(
  dataSet: DataSet,
  pixelDataElement: DicomElement,
  frameIndex: number
): Uint8Array<ArrayBuffer> {
  const bot =
    pixelDataElement.basicOffsetTable && pixelDataElement.basicOffsetTable.length > 0
      ? pixelDataElement.basicOffsetTable
      : dicomParser.createJPEGBasicOffsetTable(dataSet, pixelDataElement);
  const frameView = dicomParser.readEncapsulatedImageFrame(
    dataSet,
    pixelDataElement,
    frameIndex,
    bot
  );
  const copy = new Uint8Array(new ArrayBuffer(frameView.byteLength));
  copy.set(frameView);
  return copy;
}

export class DicomWsiSlideSource implements SlideSource {
  readonly id: string;
  readonly engine = 'dicom-wsi' as const;
  readonly metadata: SlideMetadata;

  private levels: ParsedDicomLevel[];
  private readonly associated: Map<string, ParsedAssociatedImage>;
  private closed = false;

  constructor(
    id: string,
    metadata: SlideMetadata,
    levels: ParsedDicomLevel[],
    associated: Map<string, ParsedAssociatedImage>
  ) {
    this.id = id;
    this.metadata = metadata;
    this.levels = levels;
    this.associated = associated;
  }

  async getTile(req: TileRequest, signal?: AbortSignal): Promise<DecodedTile> {
    if (this.closed) {
      throw new SlideLoadError('DECODE_FAILED', 'DICOM WSI source is already closed.');
    }
    if (signal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Tile request aborted.');
    }

    const level = this.levels[req.level];
    if (!level) {
      throw new SlideLoadError('DECODE_FAILED', `Invalid DICOM pyramid level ${req.level}.`);
    }

    const { meta, dataSet, pixelDataElement, samplesPerPixel, bitsAllocated, planarConfiguration } =
      level;

    if (req.col < 0 || req.row < 0 || req.col >= meta.cols || req.row >= meta.rows) {
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Tile (${req.col}, ${req.row}) out of bounds for level ${req.level}.`
      );
    }

    const outWidth = Math.min(meta.tileWidth, meta.width - req.col * meta.tileWidth);
    const outHeight = Math.min(meta.tileHeight, meta.height - req.row * meta.tileHeight);
    const frameIndex = level.frameMap
      ? level.frameMap.get(`${req.col}:${req.row}`)
      : req.row * meta.cols + req.col;

    if (frameIndex === undefined || frameIndex >= level.numberOfFrames) {
      const ch: 1 | 3 | 4 = samplesPerPixel >= 4 ? 4 : samplesPerPixel === 3 ? 3 : 1;
      const blank =
        bitsAllocated === 16
          ? new Uint16Array(outWidth * outHeight * ch)
          : new Uint8Array(outWidth * outHeight * ch);
      return {
        width: outWidth,
        height: outHeight,
        channels: ch,
        dtype: bitsAllocated === 16 ? 'uint16' : 'uint8',
        data: blank,
        byteLength: blank.byteLength,
      };
    }

    if (pixelDataElement.encapsulatedPixelData) {
      assertSupportedEncapsulatedSyntax(dataSet);
      try {
        const jpegBytes = readEncapsulatedFrameBytes(dataSet, pixelDataElement, frameIndex);
        if (typeof createImageBitmap !== 'function') {
          throw new SlideLoadError(
            'DECODE_FAILED',
            'Encapsulated DICOM JPEG frames require createImageBitmap in the browser.',
            { hint: LARGE_DICOM_HINT }
          );
        }
        const bitmap = await createImageBitmap(new Blob([jpegBytes], { type: 'image/jpeg' }));
        return {
          width: bitmap.width,
          height: bitmap.height,
          channels: 4,
          dtype: 'uint8',
          data: bitmap,
          byteLength: bitmap.width * bitmap.height * 4,
        };
      } catch (cause) {
        if (cause instanceof SlideLoadError) {
          throw cause;
        }
        throw new SlideLoadError(
          'DECODE_FAILED',
          `Failed to decode encapsulated DICOM JPEG frame ${frameIndex}.`,
          { hint: LARGE_DICOM_HINT, cause }
        );
      }
    }

    return decodeUncompressedFrame(
      dataSet,
      pixelDataElement,
      frameIndex,
      meta.tileWidth,
      meta.tileHeight,
      outWidth,
      outHeight,
      samplesPerPixel,
      bitsAllocated,
      planarConfiguration
    );
  }

  async getAssociatedImage(name: string): Promise<ImageBitmap | null> {
    if (this.closed) {
      return null;
    }
    const assoc = this.associated.get(name.toLowerCase());
    if (!assoc || typeof createImageBitmap !== 'function') {
      return null;
    }
    if (assoc.pixelDataElement.encapsulatedPixelData) {
      assertSupportedEncapsulatedSyntax(assoc.dataSet);
      try {
        const bytes = readEncapsulatedFrameBytes(assoc.dataSet, assoc.pixelDataElement, 0);
        return await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      } catch (cause) {
        if (cause instanceof SlideLoadError) {
          throw cause;
        }
        throw new SlideLoadError(
          'DECODE_FAILED',
          `Failed to decode encapsulated DICOM associated image "${name}".`,
          { hint: LARGE_DICOM_HINT, cause }
        );
      }
    }
    const decoded = decodeUncompressedFrame(
      assoc.dataSet,
      assoc.pixelDataElement,
      0,
      assoc.width,
      assoc.height,
      assoc.width,
      assoc.height,
      assoc.samplesPerPixel,
      assoc.bitsAllocated,
      assoc.planarConfiguration
    );
    const rgba = new Uint8ClampedArray(new ArrayBuffer(assoc.width * assoc.height * 4));
    const src = decoded.data as Uint8Array | Uint16Array;
    const toByte = (v: number) => (decoded.dtype === 'uint16' ? v >> 8 : v);
    for (let i = 0; i < assoc.width * assoc.height; i++) {
      if (decoded.channels === 3) {
        rgba[i * 4] = toByte(src[i * 3]);
        rgba[i * 4 + 1] = toByte(src[i * 3 + 1]);
        rgba[i * 4 + 2] = toByte(src[i * 3 + 2]);
      } else if (decoded.channels === 4) {
        rgba[i * 4] = toByte(src[i * 4]);
        rgba[i * 4 + 1] = toByte(src[i * 4 + 1]);
        rgba[i * 4 + 2] = toByte(src[i * 4 + 2]);
      } else {
        const g = toByte(src[i]);
        rgba[i * 4] = g;
        rgba[i * 4 + 1] = g;
        rgba[i * 4 + 2] = g;
      }
      rgba[i * 4 + 3] = 255;
    }
    if (typeof ImageData === 'function') {
      return createImageBitmap(new ImageData(rgba, assoc.width, assoc.height));
    }
    return null;
  }

  async getThumbnail(maxDim = 512): Promise<DecodedTile | ImageBitmap | null> {
    if (this.closed || this.levels.length === 0) {
      return null;
    }
    const lowestIdx = this.levels.length - 1;
    const lowest = this.levels[lowestIdx];
    const { width: srcW, height: srcH, tileWidth, tileHeight, cols, rows } = lowest.meta;

    if (cols === 1 && rows === 1) {
      const tile = await this.getTile({ level: lowestIdx, col: 0, row: 0 });
      if (!(tile.data instanceof Uint8Array || tile.data instanceof Uint16Array)) {
        return tile;
      }
      if (tile.width <= maxDim && tile.height <= maxDim) {
        return tile;
      }

      const scale = Math.min(maxDim / tile.width, maxDim / tile.height);
      const dstW = Math.max(1, Math.round(tile.width * scale));
      const dstH = Math.max(1, Math.round(tile.height * scale));
      const src = tile.data;
      const out =
        tile.dtype === 'uint16'
          ? new Uint16Array(dstW * dstH * tile.channels)
          : new Uint8Array(dstW * dstH * tile.channels);

      for (let y = 0; y < dstH; y++) {
        const sy = Math.min(tile.height - 1, Math.floor((y / dstH) * tile.height));
        for (let x = 0; x < dstW; x++) {
          const sx = Math.min(tile.width - 1, Math.floor((x / dstW) * tile.width));
          const sBase = (sy * tile.width + sx) * tile.channels;
          const dBase = (y * dstW + x) * tile.channels;
          for (let c = 0; c < tile.channels; c++) {
            out[dBase + c] = src[sBase + c];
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
    const ch: 1 | 3 | 4 =
      lowest.samplesPerPixel >= 4 ? 4 : lowest.samplesPerPixel === 3 ? 3 : 1;
    const dtype: PixelDtype = lowest.bitsAllocated === 16 ? 'uint16' : 'uint8';
    const out =
      dtype === 'uint16'
        ? new Uint16Array(dstW * dstH * ch)
        : new Uint8Array(dstW * dstH * ch);

    if (lowest.pixelDataElement.encapsulatedPixelData) {
      if (typeof OffscreenCanvas === 'function' || typeof document !== 'undefined') {
        const canvas =
          typeof OffscreenCanvas === 'function'
            ? new OffscreenCanvas(dstW, dstH)
            : Object.assign(document.createElement('canvas'), { width: dstW, height: dstH });
        const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
        if (!ctx) return null;
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const tile = await this.getTile({ level: lowestIdx, col: c, row: r });
            if (typeof ImageBitmap !== 'undefined' && tile.data instanceof ImageBitmap) {
              ctx.drawImage(
                tile.data,
                c * tileWidth * scale,
                r * tileHeight * scale,
                tile.width * scale,
                tile.height * scale
              );
              tile.data.close();
            }
          }
        }
        const img = ctx.getImageData(0, 0, dstW, dstH);
        const rgba = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength).slice();
        return {
          width: dstW,
          height: dstH,
          channels: 4,
          dtype: 'uint8',
          data: rgba,
          byteLength: rgba.byteLength,
        };
      }
      return null;
    }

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
      const tile = await this.getTile({ level: lowestIdx, col: bucket.col, row: bucket.row });
      const src = tile.data as Uint8Array | Uint16Array;
      for (const pt of bucket.pts) {
        const sBase = (Math.min(pt.sy, tile.height - 1) * tile.width + Math.min(pt.sx, tile.width - 1)) * tile.channels;
        const dBase = (pt.dy * dstW + pt.dx) * ch;
        for (let c = 0; c < Math.min(tile.channels, ch); c++) {
          out[dBase + c] = src[sBase + c];
        }
      }
    }

    return {
      width: dstW,
      height: dstH,
      channels: ch,
      dtype,
      data: out,
      byteLength: out.byteLength,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.levels = [];
    this.associated.clear();
  }
}

export const DicomWsiAdapter: SlideSourceAdapter = {
  engine: 'dicom-wsi',
  priority: 50,

  async canOpen(entry: DatasetEntry): Promise<boolean> {
    if (entry.kind === 'dicom-wsi') {
      return true;
    }
    const candidate = entry.primaryFile ?? entry.files[0];
    if (!candidate) {
      return false;
    }
    if (candidate.name.toLowerCase().endsWith('.dcm')) {
      return true;
    }
    if (candidate.size >= 132) {
      const buf = await candidate.slice(128, 132);
      const magic = new Uint8Array(buf);
      return (
        magic[0] === 0x44 &&
        magic[1] === 0x49 &&
        magic[2] === 0x43 &&
        magic[3] === 0x4d
      );
    }
    return false;
  },

  async open(entry: DatasetEntry): Promise<SlideSource> {
    const candidates: VirtualFile[] =
      entry.files.length > 0 ? entry.files : entry.primaryFile ? [entry.primaryFile] : [];

    if (candidates.length === 0) {
      throw new SlideLoadError('CORRUPT_HEADER', 'No DICOM files found in dataset.');
    }

    // Strict size cap BEFORE ever reading full files or calling vf.getFile():
    // 1. Peek only the first 65536 bytes to verify the DICM preamble header.
    // 2. Reject immediately if any file or total size exceeds MAX_JS_DICOM_BYTES (256 MiB).
    const verifiedFiles: VirtualFile[] = [];
    let totalBytes = 0;
    for (const vf of candidates) {
      const peekEnd = Math.min(DICOM_PEEK_BYTES, vf.size);
      const peekBuf = await vf.slice(0, peekEnd);
      const peekBytes = new Uint8Array(peekBuf);
      if (!hasDicmMagic(peekBytes)) {
        if (candidates.length === 1) {
          throw new SlideLoadError(
            'CORRUPT_HEADER',
            `File "${vf.name}" does not contain a valid DICOM header (missing DICM magic).`
          );
        }
        continue;
      }

      if (vf.size > MAX_JS_DICOM_BYTES) {
        throw new SlideLoadError(
          'COI_REQUIRED_FOR_LARGE_DICOM',
          'Large DICOM WSI files (>256 MB) require Cross-Origin Isolation for OpenSlide-WASM streaming.',
          { hint: LARGE_DICOM_HINT }
        );
      }

      totalBytes += vf.size;
      if (totalBytes > MAX_JS_DICOM_BYTES) {
        throw new SlideLoadError(
          'COI_REQUIRED_FOR_LARGE_DICOM',
          'Large DICOM WSI files (>256 MB) require Cross-Origin Isolation for OpenSlide-WASM streaming.',
          { hint: LARGE_DICOM_HINT }
        );
      }

      verifiedFiles.push(vf);
    }

    if (verifiedFiles.length === 0) {
      throw new SlideLoadError('CORRUPT_HEADER', 'No valid DICOM files found in dataset.');
    }

    const levelByKey = new Map<string, ParsedDicomLevel>();
    const associated = new Map<string, ParsedAssociatedImage>();
    let sopClass = '';

    for (const vf of verifiedFiles) {
      const fullBuf = await vf.slice(0, vf.size);
      const bytes = new Uint8Array(fullBuf);
      let dataSet: DataSet;
      try {
        dataSet = dicomParser.parseDicom(bytes);
      } catch (cause) {
        throw new SlideLoadError(
          'CORRUPT_HEADER',
          `Failed to parse DICOM file "${vf.name}".`,
          { cause }
        );
      }

      const pixelDataElement = dataSet.elements['x7fe00010'];
      if (!pixelDataElement) {
        continue;
      }

      sopClass = sopClass || dataSet.string('x00080016') || '';
      const imageType = classifyImageType(dataSet);
      const tileHeight = dataSet.uint16('x00280010') ?? 0;
      const tileWidth = dataSet.uint16('x00280011') ?? 0;
      const samplesPerPixel = dataSet.uint16('x00280002') ?? 3;
      const bitsAllocated = dataSet.uint16('x00280100') ?? 8;
      const planarConfiguration = dataSet.uint16('x00280006') ?? 0;
      const totalWidth = dataSet.uint32('x00480006') ?? tileWidth;
      const totalHeight = dataSet.uint32('x00480007') ?? tileHeight;
      const numberOfFrames = dataSet.intString('x00280008') ?? 1;

      if (tileWidth <= 0 || tileHeight <= 0 || totalWidth <= 0 || totalHeight <= 0) {
        continue;
      }

      if (imageType === 'LABEL' || imageType === 'OVERVIEW' || imageType === 'THUMBNAIL') {
        const key = imageType.toLowerCase();
        associated.set(key, {
          name: key,
          width: tileWidth,
          height: tileHeight,
          dataSet,
          pixelDataElement,
          samplesPerPixel,
          bitsAllocated,
          planarConfiguration,
        });
        continue;
      }

      const dimKey = `${totalWidth}x${totalHeight}`;
      if (levelByKey.has(dimKey)) {
        continue;
      }

      const cols = Math.ceil(totalWidth / tileWidth);
      const rows = Math.ceil(totalHeight / tileHeight);
      const { mppX, mppY, calibrationSource } = extractMppFromDataSet(
        dataSet,
        totalWidth,
        totalHeight
      );
      const frameMap = buildSparseFrameMap(dataSet, tileWidth, tileHeight);

      levelByKey.set(dimKey, {
        meta: {
          level: 0,
          width: totalWidth,
          height: totalHeight,
          tileWidth,
          tileHeight,
          downsample: 1,
          cols,
          rows,
        },
        dataSet,
        pixelDataElement,
        samplesPerPixel,
        bitsAllocated,
        planarConfiguration,
        numberOfFrames,
        frameMap,
        mppX,
        mppY,
        calibrationSource,
      });
    }

    const levels = Array.from(levelByKey.values()).sort((a, b) => b.meta.width - a.meta.width);
    if (levels.length === 0) {
      throw new SlideLoadError(
        'CORRUPT_HEADER',
        'DICOM dataset contains no VOLUME pixel matrix levels.'
      );
    }

    const base = levels[0];
    levels.forEach((lvl, idx) => {
      lvl.meta.level = idx;
      lvl.meta.downsample = base.meta.width / lvl.meta.width;
    });

    const dtype: PixelDtype = base.bitsAllocated === 16 ? 'uint16' : 'uint8';
    const isGray = base.samplesPerPixel === 1;
    const associatedImages: AssociatedImageRef[] = Array.from(associated.values()).map((a) => ({
      name: a.name,
      width: a.width,
      height: a.height,
    }));

    const metadata: SlideMetadata = {
      name: entry.label || verifiedFiles[0].name,
      formatLabel:
        sopClass === DICOM_WSI_SOP_CLASS ? 'DICOM WSI (JS Fallback)' : 'DICOM Image (JS Fallback)',
      width: base.meta.width,
      height: base.meta.height,
      levels: levels.map((l) => l.meta),
      renderMode: isGray ? 'fluorescence' : 'brightfield',
      dtype,
      channels: isGray
        ? [{ index: 0, name: 'Grayscale', defaultColor: [255, 255, 255] }]
        : [
            { index: 0, name: 'Red', defaultColor: [255, 0, 0] },
            { index: 1, name: 'Green', defaultColor: [0, 255, 0] },
            { index: 2, name: 'Blue', defaultColor: [0, 0, 255] },
          ],
      sizeZ: 1,
      sizeT: 1,
      mppX: base.mppX,
      mppY: base.mppY,
      calibrationSource: base.calibrationSource,
      associatedImages,
      properties: {
        sopClassUID: sopClass,
        transferSyntaxUID: base.dataSet.string('x00020010') ?? '',
      },
    };

    return new DicomWsiSlideSource(entry.id, metadata, levels, associated);
  },
};
