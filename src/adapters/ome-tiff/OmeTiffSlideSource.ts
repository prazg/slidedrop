import { fromBlob, GeoTIFF, GeoTIFFImage, Pool, type ImageFileDirectory } from 'geotiff';
import { SlideLoadError } from '../../core/errors';
import type {
  AssociatedImageRef,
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
  VirtualFile,
} from '../../core/types';
import { readMagicBytes } from '../../core/vfs';
import {
  parseAperioDescription,
  parseOmeXml,
  parsePerkinElmerQpiXml,
  type ParsedBioXml,
  type ParsedQpiIfd,
} from './omeXml';
import { registerOpenJpegDecoders } from './openjpegDecoder';

export const MAX_FLAT_TIFF_DIM = 8192;

const FLAT_TIFF_HINT =
  'Convert to pyramidal OME-TIFF locally: vips tiffsave input.tif output.ome.tif --tile --pyramid --compression deflate';

const TIFF_EXTENSIONS = ['.ome.tif', '.ome.tiff', '.tif', '.tiff', '.btf', '.qptiff', '.svs'];

const VISIUM_TIFF_EXTENSIONS = ['.ome.tif', '.ome.tiff', '.tif', '.tiff', '.btf'];

const OPENSLIDE_EXCLUSIVE_EXTENSIONS = ['.ndpi', '.scn', '.bif', '.mrxs', '.vms', '.vmu'];

const SUPPORTED_COMPRESSIONS = new Set<number | undefined>([
  undefined,
  1, // Uncompressed
  5, // LZW
  7, // JPEG (modern)
  8, // Deflate
  32773, // PackBits
  32946, // Adobe Deflate
  33003, // Aperio YCbCr JP2K (OpenJPEG WASM)
  33005, // Aperio RGB / Xenium JP2K (OpenJPEG WASM)
  34712, // Standard TIFF JP2K (OpenJPEG WASM)
  50000, // Zstd (pure-JS fzstd override, CSP-safe)
  50001, // WebP
]);

let sharedGeotiffPool: Pool | null = null;

function getGeotiffPool(): Pool | undefined {
  if (
    typeof Worker === 'undefined' ||
    typeof URL?.createObjectURL !== 'function' ||
    typeof Worker.prototype?.addEventListener !== 'function'
  ) {
    return undefined;
  }
  if (!sharedGeotiffPool) {
    try {
      sharedGeotiffPool = new Pool();
    } catch {
      return undefined;
    }
  }
  return sharedGeotiffPool;
}

function resolveExtraMetadataMpp(
  extraMetadata?: Record<string, string>
): { mppX: number; mppY: number; calibrationSource: string } | undefined {
  if (!extraMetadata) return undefined;
  const rawX = extraMetadata.mppX ? Number.parseFloat(extraMetadata.mppX) : NaN;
  const rawY = extraMetadata.mppY ? Number.parseFloat(extraMetadata.mppY) : NaN;
  if (Number.isFinite(rawX) && rawX > 0) {
    const mppY = Number.isFinite(rawY) && rawY > 0 ? rawY : rawX;
    return {
      mppX: rawX,
      mppY,
      calibrationSource: extraMetadata.calibrationSource || 'Dataset metadata',
    };
  }
  if (extraMetadata.pixelSize) {
    const px = Number.parseFloat(extraMetadata.pixelSize);
    if (Number.isFinite(px) && px > 0) {
      return {
        mppX: px,
        mppY: px,
        calibrationSource: extraMetadata.calibrationSource || 'Xenium experiment.xenium',
      };
    }
  }
  return undefined;
}

const DEFAULT_CHANNEL_COLORS: Array<[number, number, number]> = [
  [0, 140, 255],
  [0, 255, 128],
  [255, 64, 64],
  [255, 220, 0],
  [255, 0, 255],
  [0, 255, 255],
  [255, 128, 0],
  [180, 120, 255],
];

const XENIUM_FOCUS_DEFAULTS: Array<{ name: string; color: [number, number, number] }> = [
  { name: 'DAPI', color: [0, 140, 255] },
  { name: 'Boundary', color: [0, 255, 128] },
  { name: 'Interior RNA', color: [255, 80, 80] },
  { name: 'Interior Protein', color: [255, 220, 0] },
];

interface PlaneBinding {
  /** Indexed by pyramid level `0..levels-1`. */
  levelImages: GeoTIFFImage[];
  /** Sample index within the GeoTIFFImage (`0` for single-sample planar channels). */
  sampleIndex: number;
}

interface AssociatedBinding {
  ref: AssociatedImageRef;
  image: GeoTIFFImage;
}

interface IfdEntry {
  index: number;
  ifd: ImageFileDirectory;
  image: GeoTIFFImage;
  description?: string;
  qpi?: ParsedQpiIfd | null;
  newSubfileType: number;
  width: number;
  height: number;
  isTiled: boolean;
}

function hasAnyExtension(name: string, extensions: string[]): boolean {
  const lower = name.toLowerCase();
  return extensions.some((ext) => lower.endsWith(ext));
}

function isSvsName(name: string): boolean {
  return name.toLowerCase().endsWith('.svs');
}

function isTiffMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  const b0 = bytes[0];
  const b1 = bytes[1];
  const b2 = bytes[2];
  const b3 = bytes[3];
  return (
    (b0 === 0x49 && b1 === 0x49 && b2 === 0x2a && b3 === 0x00) || // II*\0
    (b0 === 0x4d && b1 === 0x4d && b2 === 0x00 && b3 === 0x2a) || // MM\0*
    (b0 === 0x49 && b1 === 0x49 && b2 === 0x2b && b3 === 0x00) || // II+\0 BigTIFF
    (b0 === 0x4d && b1 === 0x4d && b2 === 0x00 && b3 === 0x2b) // MM\0+ BigTIFF
  );
}

function basename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function stripTiffExtension(fileName: string): string {
  return fileName.replace(/\.(ome\.)?(tiff?|btf|qptiff|svs)$/i, '');
}

function stripNulls(text?: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  const cleaned = text.replace(/\0+$/g, '').replace(/\0/g, '').trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function toOffsetArray(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'number') return raw > 0 ? [raw] : [];
  if (typeof raw === 'bigint') {
    const n = Number(raw);
    return n > 0 ? [n] : [];
  }
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const arr = Array.from(raw as ArrayLike<number | bigint>);
    return arr.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0);
  }
  return [];
}

function readRationalValue(raw: unknown): number | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const arr = Array.from(raw as ArrayLike<number>);
    if (arr.length >= 2 && arr[1] !== 0) {
      const val = arr[0] / arr[1];
      return Number.isFinite(val) && val > 0 ? val : undefined;
    }
  }
  return undefined;
}

async function readResolutionMpp(
  ifd: ImageFileDirectory
): Promise<{ mppX?: number; mppY?: number; source?: string }> {
  const unit = Number(await ifd.loadValue('ResolutionUnit'));
  const xRes = readRationalValue(await ifd.loadValue('XResolution'));
  const yRes = readRationalValue(await ifd.loadValue('YResolution'));

  let scaleUm: number | undefined;
  if (unit === 2) scaleUm = 25400; // inch
  else if (unit === 3) scaleUm = 10000; // centimeter
  if (!scaleUm) return {};

  const mppX = xRes ? scaleUm / xRes : undefined;
  const mppY = yRes ? scaleUm / yRes : undefined;
  if (mppX === undefined && mppY === undefined) return {};
  return { mppX: mppX ?? mppY, mppY: mppY ?? mppX, source: 'TIFF Resolution' };
}

function isImageTiled(ifd: ImageFileDirectory): boolean {
  return ifd.hasTag('TileWidth') && ifd.hasTag('TileLength');
}

function getDtypeFromImage(image: GeoTIFFImage): PixelDtype {
  const bps = image.getBitsPerSample(0);
  const fmt = image.getSampleFormat(0);
  if (fmt === 3) return 'float32';
  if (bps > 8) return 'uint16';
  return 'uint8';
}

function buildPyramidLevels(levelImages: GeoTIFFImage[]): PyramidLevel[] {
  const baseW = levelImages[0].getWidth();
  const baseH = levelImages[0].getHeight();

  return levelImages.map((img, level) => {
    const width = img.getWidth();
    const height = img.getHeight();
    const tiled = isImageTiled(img.fileDirectory);
    const tileWidth = tiled ? img.getTileWidth() || 512 : Math.min(width, 512);
    const tileHeight = tiled ? img.getTileHeight() || 512 : Math.min(height, 512);
    const cols = Math.max(1, Math.ceil(width / tileWidth));
    const rows = Math.max(1, Math.ceil(height / tileHeight));
    const downsample = width > 0 ? baseW / width : 1;
    // Ensure downsample stays finite and sane even for degenerate dimensions
    const safeDownsample = Number.isFinite(downsample) && downsample > 0 ? downsample : baseH / Math.max(1, height);
    return {
      level,
      width,
      height,
      tileWidth,
      tileHeight,
      downsample: safeDownsample,
      cols,
      rows,
    };
  });
}

async function readAllTopLevelIfds(tiff: GeoTIFF): Promise<IfdEntry[]> {
  const entries: IfdEntry[] = [];
  const visitedOffsets = new Set<number>();
  if (Number.isFinite(tiff.firstIFDOffset) && tiff.firstIFDOffset > 0) {
    visitedOffsets.add(tiff.firstIFDOffset);
  }
  let index = 0;

  while (true) {
    const ifd = await tiff.requestIFD(index);
    const image = new GeoTIFFImage(ifd, tiff.littleEndian, false, tiff.source);
    const description = ifd.hasTag('ImageDescription')
      ? stripNulls(await ifd.loadValue('ImageDescription'))
      : undefined;
    const newSubfileType = Number(ifd.getValue('NewSubfileType') ?? 0);
    const width = image.getWidth();
    const height = image.getHeight();
    const tiled = isImageTiled(ifd);
    const qpi = description ? parsePerkinElmerQpiXml(description, index) : null;

    entries.push({
      index,
      ifd,
      image,
      description,
      qpi,
      newSubfileType,
      width,
      height,
      isTiled: tiled,
    });

    const nextOffset = Number(ifd.nextIFDByteOffset ?? 0);
    if (!Number.isFinite(nextOffset) || nextOffset <= 0 || visitedOffsets.has(nextOffset)) {
      break;
    }
    visitedOffsets.add(nextOffset);
    index++;
  }

  return entries;
}

async function readSubIfdImages(tiff: GeoTIFF, ifd: ImageFileDirectory): Promise<GeoTIFFImage[]> {
  if (!ifd.hasTag('SubIFDs')) return [];
  const rawOffsets = await ifd.loadValue('SubIFDs');
  const offsets = toOffsetArray(rawOffsets);
  const subImages: GeoTIFFImage[] = [];

  for (const offset of offsets) {
    const subIfd = await tiff.parser.parseFileDirectoryAt(offset);
    subImages.push(new GeoTIFFImage(subIfd, tiff.littleEndian, false, tiff.source));
  }

  subImages.sort((a, b) => b.getWidth() - a.getWidth());
  return subImages;
}

function assertNotHugeFlatTiff(
  fileName: string,
  width: number,
  height: number,
  pyramidLevelCount: number,
  primaryIfd: ImageFileDirectory
): void {
  if (pyramidLevelCount > 1) return;
  if (Math.max(width, height) <= MAX_FLAT_TIFF_DIM) return;

  const tiled = isImageTiled(primaryIfd);
  let isSingleHugeBlock = !tiled;

  if (tiled) {
    const tileW = Number(primaryIfd.getValue('TileWidth') ?? 0);
    const tileH = Number(primaryIfd.getValue('TileLength') ?? 0);
    if (tileW >= width && tileH >= height) {
      isSingleHugeBlock = true;
    }
  } else {
    const rowsPerStrip = Number(primaryIfd.getValue('RowsPerStrip') ?? height);
    if (rowsPerStrip >= height || rowsPerStrip > 2048) {
      isSingleHugeBlock = true;
    }
  }

  if (isSingleHugeBlock || !tiled) {
    throw new SlideLoadError(
      'FLAT_TIFF_TOO_LARGE',
      `${fileName} is an untiled flat TIFF (${width}×${height}px) exceeding ${MAX_FLAT_TIFF_DIM}px without pyramid levels.`,
      { hint: FLAT_TIFF_HINT }
    );
  }
}

function assertSupportedSvsCompressions(fileName: string, images: GeoTIFFImage[]): void {
  for (const img of images) {
    const compression = img.fileDirectory.getValue('Compression') as number | undefined;
    const pi = Number(img.fileDirectory.getValue('PhotometricInterpretation') ?? 0);
    if (!SUPPORTED_COMPRESSIONS.has(compression)) {
      throw new SlideLoadError(
        'FALLBACK_TO_OPENSLIDE',
        `${fileName} uses TIFF compression ${compression}, falling back to OpenSlide.`,
        { hint: 'Requires OpenSlide WASM fallback for unsupported TIFF compression.' }
      );
    }
    if (compression === 33003 && pi === 6 && globalThis.crossOriginIsolated === true) {
      throw new SlideLoadError(
        'FALLBACK_TO_OPENSLIDE',
        `${fileName} uses Aperio YCbCr JP2K (compression 33003); falling back to OpenSlide.`,
        {
          hint: 'OpenSlide handles Aperio 33003 YCbCr subsampling accurately when cross-origin isolation is enabled.',
        }
      );
    }
  }
}

function parseDimensionOrderIndices(
  dimensionOrder: string | undefined,
  sizeC: number,
  sizeZ: number,
  sizeT: number,
  c: number,
  z: number,
  t: number
): number {
  const order = (dimensionOrder ?? 'XYCZT').toUpperCase().replace(/^XY/, '');
  const dims: Record<string, { idx: number; size: number }> = {
    C: { idx: c, size: sizeC },
    Z: { idx: z, size: sizeZ },
    T: { idx: t, size: sizeT },
  };
  let stride = 1;
  let linear = 0;
  for (const axis of order) {
    const d = dims[axis];
    if (!d) continue;
    linear += d.idx * stride;
    stride *= d.size;
  }
  return linear;
}

function inferXeniumFocusFallback(fileName: string, fallbackIndex: number): {
  name: string;
  color: [number, number, number];
} {
  const match = /_0*(\d+)(?:\.ome)?\.tiff?$/i.exec(fileName);
  if (match) {
    const num = Number.parseInt(match[1], 10);
    if (num >= 0 && num < XENIUM_FOCUS_DEFAULTS.length) {
      return XENIUM_FOCUS_DEFAULTS[num];
    }
  }
  return {
    name: stripTiffExtension(fileName),
    color: DEFAULT_CHANNEL_COLORS[fallbackIndex % DEFAULT_CHANNEL_COLORS.length],
  };
}

function normalizeTypedArray(
  arr: ArrayLike<number> & ArrayBufferView
): Uint8Array | Uint16Array | Float32Array {
  if (arr instanceof Uint8Array) return arr;
  if (arr instanceof Uint16Array) return arr;
  if (arr instanceof Float32Array) return arr;
  if (arr instanceof Uint8ClampedArray) {
    return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  }
  // Convert other numeric TIFF types (Int8/Int16/Uint32/Float64) into Float32Array
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = Number(arr[i]);
  return out;
}

function computeHistogramFromArray(
  data: Uint8Array | Uint16Array | Float32Array
): ChannelHistogram {
  const bins = new Uint32Array(256);
  const len = data.length;
  if (len === 0) {
    return { bins, min: 0, max: 0, p01: 0, p998: 0 };
  }

  let min = Infinity;
  let max = -Infinity;
  let finiteCount = 0;

  for (let i = 0; i < len; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    finiteCount++;
  }

  if (finiteCount === 0) {
    return { bins, min: 0, max: 0, p01: 0, p998: 0 };
  }

  const range = max - min;
  if (range <= 0) {
    bins[0] = finiteCount;
    return { bins, min, max, p01: min, p998: max };
  }

  for (let i = 0; i < len; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    const bin = Math.min(255, Math.max(0, Math.floor(((v - min) / range) * 255)));
    bins[bin]++;
  }

  let p01 = min;
  let p998 = max;

  if (finiteCount <= 262144) {
    const sorted = new Float64Array(finiteCount);
    let cursor = 0;
    for (let i = 0; i < len; i++) {
      const v = data[i];
      if (Number.isFinite(v)) sorted[cursor++] = v;
    }
    sorted.sort();
    p01 = sorted[Math.floor((finiteCount - 1) * 0.01)];
    p998 = sorted[Math.floor((finiteCount - 1) * 0.998)];
  } else {
    const quantileFromBins = (q: number): number => {
      const target = q * finiteCount;
      let cum = 0;
      for (let b = 0; b < 256; b++) {
        cum += bins[b];
        if (cum >= target) {
          return min + (b / 255) * range;
        }
      }
      return max;
    };
    p01 = quantileFromBins(0.01);
    p998 = quantileFromBins(0.998);
  }

  return { bins, min, max, p01, p998 };
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
}

function groupReducedByTier(entries: IfdEntry[]): IfdEntry[][] {
  const map = new Map<string, IfdEntry[]>();
  for (const entry of entries) {
    const key = `${entry.width}x${entry.height}`;
    let group = map.get(key);
    if (!group) {
      group = [];
      map.set(key, group);
    }
    group.push(entry);
  }
  return Array.from(map.values()).sort((a, b) => b[0].width - a[0].width);
}

function classifyAssociatedImageName(text?: string): string | undefined {
  if (!text) return undefined;
  if (/\blabel\b/i.test(text)) return 'label';
  if (/\bmacro\b/i.test(text)) return 'macro';
  if (/\boverview\b/i.test(text)) return 'overview';
  if (/\bthumbnail\b/i.test(text)) return 'thumbnail';
  return undefined;
}

export class OmeTiffSlideSource implements SlideSource {
  readonly id: string;
  readonly engine = 'ome-tiff' as const;
  readonly metadata: SlideMetadata;

  private readonly tiffs: GeoTIFF[];
  private readonly planeLookup: (channel: number, z: number, t: number) => PlaneBinding;
  private readonly associatedMap: Map<string, AssociatedBinding>;
  private closed = false;

  constructor(params: {
    id: string;
    metadata: SlideMetadata;
    tiffs: GeoTIFF[];
    planeLookup: (channel: number, z: number, t: number) => PlaneBinding;
    associatedImages: AssociatedBinding[];
  }) {
    this.id = params.id;
    this.metadata = params.metadata;
    this.tiffs = params.tiffs;
    this.planeLookup = params.planeLookup;
    this.associatedMap = new Map(
      params.associatedImages.map((binding) => [binding.ref.name.toLowerCase(), binding])
    );
  }

  async getTile(req: TileRequest, signal?: AbortSignal): Promise<DecodedTile> {
    if (this.closed) {
      throw new SlideLoadError('DECODE_FAILED', 'Slide source is closed.');
    }
    if (signal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Tile request aborted.');
    }

    const lvl = this.metadata.levels[req.level];
    if (!lvl) {
      throw new SlideLoadError('DECODE_FAILED', `Invalid pyramid level: ${req.level}`);
    }
    if (req.col < 0 || req.col >= lvl.cols || req.row < 0 || req.row >= lvl.rows) {
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Tile coordinates out of range: level=${req.level}, col=${req.col}, row=${req.row}`
      );
    }

    const channel = Math.max(0, Math.min(this.metadata.channels.length - 1, req.channel ?? 0));
    const z = Math.max(0, Math.min(this.metadata.sizeZ - 1, req.z ?? 0));
    const t = Math.max(0, Math.min(this.metadata.sizeT - 1, req.t ?? 0));

    const x0 = req.col * lvl.tileWidth;
    const y0 = req.row * lvl.tileHeight;
    const x1 = Math.min(lvl.width, x0 + lvl.tileWidth);
    const y1 = Math.min(lvl.height, y0 + lvl.tileHeight);
    const tileW = x1 - x0;
    const tileH = y1 - y0;

    const binding = this.planeLookup(channel, z, t);
    const exactImage = binding.levelImages[req.level];

    try {
      if (exactImage) {
        return await this.readWindow(exactImage, [x0, y0, x1, y1], tileW, tileH, binding.sampleIndex, signal);
      }

      // Fallback: resample from the coarsest available level for this plane.
      const fallbackImage = binding.levelImages[binding.levelImages.length - 1];
      const scaleX = fallbackImage.getWidth() / lvl.width;
      const scaleY = fallbackImage.getHeight() / lvl.height;
      const win: [number, number, number, number] = [
        Math.floor(x0 * scaleX),
        Math.floor(y0 * scaleY),
        Math.max(Math.floor(x0 * scaleX) + 1, Math.ceil(x1 * scaleX)),
        Math.max(Math.floor(y0 * scaleY) + 1, Math.ceil(y1 * scaleY)),
      ];
      return await this.readWindow(fallbackImage, win, tileW, tileH, binding.sampleIndex, signal);
    } catch (err) {
      if (err instanceof SlideLoadError) throw err;
      if (signal?.aborted || isAbortError(err)) {
        throw new SlideLoadError('ABORTED', 'Tile request aborted.', { cause: err });
      }
      throw new SlideLoadError('DECODE_FAILED', `Failed to decode tile: ${String(err)}`, {
        cause: err,
      });
    }
  }

  private async readWindow(
    image: GeoTIFFImage,
    window: [number, number, number, number],
    outWidth: number,
    outHeight: number,
    sampleIndex: number,
    signal?: AbortSignal
  ): Promise<DecodedTile> {
    const needsResample =
      window[2] - window[0] !== outWidth || window[3] - window[1] !== outHeight;

    const pool = getGeotiffPool();

    if (this.metadata.renderMode === 'brightfield') {
      const pi = Number(image.fileDirectory.getValue('PhotometricInterpretation') ?? 2);
      const compression = Number(image.fileDirectory.getValue('Compression') ?? 1);
      const spp = image.getSamplesPerPixel();

      // OpenJPEG applies the codestream color transform for Aperio 33003 YCbCr JP2K tiles;
      // read directly via readRasters when non-COI fallback uses OpenJPEG to avoid double YCbCr conversion.
      const readDirectRgb = spp >= 3 && (pi === 2 || (compression === 33003 && pi === 6));
      const raster = readDirectRgb
        ? await image.readRasters({
            window,
            samples: [0, 1, 2],
            interleave: true,
            width: needsResample ? outWidth : undefined,
            height: needsResample ? outHeight : undefined,
            pool,
            signal,
          })
        : await image.readRGB({
            window,
            interleave: true,
            width: needsResample ? outWidth : undefined,
            height: needsResample ? outHeight : undefined,
            pool,
            signal,
          });

      const data = normalizeTypedArray(raster as unknown as ArrayLike<number> & ArrayBufferView);
      const dtype: PixelDtype =
        data instanceof Uint16Array ? 'uint16' : data instanceof Float32Array ? 'float32' : 'uint8';

      return {
        width: outWidth,
        height: outHeight,
        channels: 3,
        dtype,
        data,
        byteLength: data.byteLength,
      };
    }

    const rasters = await image.readRasters({
      window,
      samples: [sampleIndex],
      interleave: false,
      width: needsResample ? outWidth : undefined,
      height: needsResample ? outHeight : undefined,
      pool,
      signal,
    });
    const firstBand = (rasters as ArrayLike<ArrayLike<number> & ArrayBufferView>)[0];
    const data = normalizeTypedArray(firstBand);
    const dtype: PixelDtype =
      data instanceof Uint16Array ? 'uint16' : data instanceof Float32Array ? 'float32' : 'uint8';

    return {
      width: outWidth,
      height: outHeight,
      channels: 1,
      dtype,
      data,
      byteLength: data.byteLength,
    };
  }

  async getThumbnail(maxDim = 512): Promise<DecodedTile | ImageBitmap | null> {
    if (this.closed || this.metadata.levels.length === 0) return null;
    const lowestIdx = this.metadata.levels.length - 1;
    const lowest = this.metadata.levels[lowestIdx];
    const binding = this.planeLookup(0, 0, 0);
    const image = binding.levelImages[Math.min(lowestIdx, binding.levelImages.length - 1)];

    const scale = Math.min(1, maxDim / Math.max(lowest.width, lowest.height, 1));
    const thumbW = Math.max(1, Math.round(lowest.width * scale));
    const thumbH = Math.max(1, Math.round(lowest.height * scale));

    return this.readWindow(
      image,
      [0, 0, image.getWidth(), image.getHeight()],
      thumbW,
      thumbH,
      binding.sampleIndex
    );
  }

  async getAssociatedImage(name: string): Promise<ImageBitmap | null> {
    if (this.closed || typeof createImageBitmap === 'undefined') return null;
    const binding = this.associatedMap.get(name.toLowerCase());
    if (!binding) return null;

    const image = binding.image;
    const width = image.getWidth();
    const height = image.getHeight();
    const rgb = (await image.readRGB({
      interleave: true,
      enableAlpha: false,
      pool: getGeotiffPool(),
    })) as unknown as ArrayLike<number>;

    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0, j = 0; i < width * height * 3; i += 3, j += 4) {
      rgba[j] = rgb[i];
      rgba[j + 1] = rgb[i + 1];
      rgba[j + 2] = rgb[i + 2];
      rgba[j + 3] = 255;
    }

    const imageData = new ImageData(rgba, width, height);
    return createImageBitmap(imageData);
  }

  async sampleChannelHistogram(channel: number, z = 0): Promise<ChannelHistogram> {
    if (this.closed) {
      throw new SlideLoadError('ABORTED', 'Slide source is closed.');
    }
    const ch = Math.max(0, Math.min(this.metadata.channels.length - 1, channel));
    const safeZ = Math.max(0, Math.min(this.metadata.sizeZ - 1, z));
    const binding = this.planeLookup(ch, safeZ, 0);
    const lowestImage = binding.levelImages[binding.levelImages.length - 1];

    const rasters = await lowestImage.readRasters({
      samples: [binding.sampleIndex],
      interleave: false,
      pool: getGeotiffPool(),
    });
    const firstBand = (rasters as ArrayLike<ArrayLike<number> & ArrayBufferView>)[0];
    const data = normalizeTypedArray(firstBand);
    return computeHistogramFromArray(data);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.associatedMap.clear();
    const unique = new Set(this.tiffs);
    for (const tiff of unique) {
      try {
        await tiff.close();
      } catch {
        // Ignore close errors on blob-backed sources.
      }
    }
  }
}

async function openXeniumMorphologyFocus(entry: DatasetEntry): Promise<OmeTiffSlideSource> {
  const candidates = entry.files.filter((f) => hasAnyExtension(f.name, VISIUM_TIFF_EXTENSIONS));
  const files =
    candidates.length > 0 ? candidates : entry.primaryFile ? [entry.primaryFile] : [];

  if (files.length === 0) {
    throw new SlideLoadError('CORRUPT_HEADER', 'No morphology_focus TIFF files found in dataset.');
  }

  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const opened: Array<{ vf: VirtualFile; tiff: GeoTIFF; levelImages: GeoTIFFImage[]; ome: ParsedBioXml | null }> = [];

  try {
    for (const vf of files) {
      const tiff = await fromBlob(await vf.getFile());
      opened.push({ vf, tiff, levelImages: [], ome: null });
      const topIfds = await readAllTopLevelIfds(tiff);
      if (topIfds.length === 0) {
        throw new SlideLoadError('CORRUPT_HEADER', `Empty TIFF file: ${vf.name}`);
      }

      const primary = topIfds[0];
      let levelImages = [primary.image];
      const subIfds = await readSubIfdImages(tiff, primary.ifd);
      if (subIfds.length > 0) {
        levelImages = [primary.image, ...subIfds];
      } else if (topIfds.length > 1) {
        const reduced = topIfds
          .slice(1)
          .filter((e) => e.width < primary.width || e.height < primary.height)
          .sort((a, b) => b.width - a.width)
          .map((e) => e.image);
        levelImages = [primary.image, ...reduced];
      }

      assertNotHugeFlatTiff(vf.name, primary.width, primary.height, levelImages.length, primary.ifd);

      const ome = primary.description ? parseOmeXml(primary.description) : null;
      const slot = opened[opened.length - 1];
      slot.levelImages = levelImages;
      slot.ome = ome;
    }
  } catch (err) {
    for (const item of opened) {
      try {
        await item.tiff.close();
      } catch {
        // Ignore cleanup errors during failed open.
      }
    }
    throw err;
  }

  const primaryOme = opened.find((o) => o.ome !== null)?.ome ?? null;
  const baseImage = opened[0].levelImages[0];
  const levels = buildPyramidLevels(opened[0].levelImages);
  const dtype = getDtypeFromImage(baseImage);

  const channels: ChannelMetadata[] = [];
  const bindings: PlaneBinding[] = [];
  const matchedFiles: string[] = [];

  for (const item of opened) {
    const itemBase = basename(item.vf.name).toLowerCase();
    const omeSource = item.ome ?? primaryOme;
    const tiffDataMatches =
      omeSource?.tiffDataFiles?.filter((td) => basename(td.fileName).toLowerCase() === itemBase) ??
      [];

    matchedFiles.push(item.vf.name);

    if (tiffDataMatches.length > 0) {
      const seenC = new Set<number>();
      for (const td of tiffDataMatches) {
        if (seenC.has(td.c)) continue;
        seenC.add(td.c);
        const xmlCh = omeSource?.channels[td.c];
        const fallback = inferXeniumFocusFallback(item.vf.name, channels.length);
        channels.push({
          index: channels.length,
          name: xmlCh?.name ?? fallback.name,
          defaultColor: xmlCh?.defaultColor ?? fallback.color,
          wavelengthNm: xmlCh?.wavelengthNm,
        });
        bindings.push({
          levelImages: item.levelImages,
          sampleIndex: 0,
        });
      }
    } else if (item.levelImages[0].getSamplesPerPixel() > 1) {
      const spp = item.levelImages[0].getSamplesPerPixel();
      for (let s = 0; s < spp; s++) {
        const xmlCh = omeSource?.channels[s];
        const fallback = inferXeniumFocusFallback(item.vf.name, channels.length);
        channels.push({
          index: channels.length,
          name: xmlCh?.name ?? `${fallback.name} (${s})`,
          defaultColor: xmlCh?.defaultColor ?? DEFAULT_CHANNEL_COLORS[channels.length % DEFAULT_CHANNEL_COLORS.length],
          wavelengthNm: xmlCh?.wavelengthNm,
        });
        bindings.push({
          levelImages: item.levelImages,
          sampleIndex: s,
        });
      }
    } else {
      const fallback = inferXeniumFocusFallback(item.vf.name, channels.length);
      channels.push({
        index: channels.length,
        name: fallback.name,
        defaultColor: fallback.color,
      });
      bindings.push({
        levelImages: item.levelImages,
        sampleIndex: 0,
      });
    }
  }

  let mppX = primaryOme?.mppX;
  let mppY = primaryOme?.mppY;
  let calibrationSource = primaryOme?.calibrationSource;

  if (mppX === undefined) {
    const extraMpp = resolveExtraMetadataMpp(entry.extraMetadata);
    if (extraMpp) {
      mppX = extraMpp.mppX;
      mppY = extraMpp.mppY;
      calibrationSource = extraMpp.calibrationSource;
    }
  }

  if (mppX === undefined) {
    const resMpp = await readResolutionMpp(opened[0].levelImages[0].fileDirectory);
    if (resMpp.mppX !== undefined) {
      mppX = resMpp.mppX;
      mppY = resMpp.mppY;
      calibrationSource = resMpp.source;
    }
  }

  const properties: Record<string, string> = {
    ...(primaryOme?.properties ?? {}),
    stitchedFiles: matchedFiles.join(', '),
  };

  if (primaryOme?.tiffDataFiles) {
    const presentSet = new Set(matchedFiles.map((f) => basename(f).toLowerCase()));
    const missing = Array.from(
      new Set(
        primaryOme.tiffDataFiles
          .map((td) => basename(td.fileName))
          .filter((name) => !presentSet.has(name.toLowerCase()))
      )
    );
    if (missing.length > 0) {
      properties.missingFiles = missing.join(', ');
    }
  }

  return new OmeTiffSlideSource({
    id: entry.id,
    metadata: {
      name: entry.label,
      formatLabel: 'Xenium morphology_focus OME-TIFF',
      width: baseImage.getWidth(),
      height: baseImage.getHeight(),
      levels,
      renderMode: 'fluorescence',
      dtype,
      channels,
      sizeZ: 1,
      sizeT: 1,
      mppX,
      mppY,
      calibrationSource,
      associatedImages: [],
      properties,
      rawOmeXml: opened.find((o) => o.ome !== null)?.levelImages[0].fileDirectory.hasTag('ImageDescription')
        ? stripNulls(await opened.find((o) => o.ome !== null)!.levelImages[0].fileDirectory.loadValue('ImageDescription'))
        : undefined,
    },
    tiffs: opened.map((o) => o.tiff),
    planeLookup: (channel) => bindings[channel] ?? bindings[0],
    associatedImages: [],
  });
}

async function openQptiff(
  entry: DatasetEntry,
  fileName: string,
  tiff: GeoTIFF,
  topIfds: IfdEntry[]
): Promise<OmeTiffSlideSource> {
  const fullRes: IfdEntry[] = [];
  const reduced: IfdEntry[] = [];
  const associated: AssociatedBinding[] = [];

  const maxWidth = Math.max(...topIfds.map((e) => e.width));
  const maxHeight = Math.max(...topIfds.map((e) => e.height));

  // Track interleaved reduced IFDs directly following each full-res IFD.
  const interleavedReducedByFullIdx = new Map<number, IfdEntry[]>();
  let sawMultipleFullInRow = false;
  let lastFullIdx = -1;

  for (const e of topIfds) {
    const qpiType = e.qpi?.imageType?.toLowerCase() ?? '';
    const assocName =
      qpiType.includes('overview')
        ? 'overview'
        : qpiType.includes('thumbnail')
          ? 'thumbnail'
          : qpiType.includes('label')
            ? 'label'
            : qpiType.includes('macro')
              ? 'macro'
              : undefined;

    if (assocName) {
      associated.push({
        ref: { name: assocName, width: e.width, height: e.height },
        image: e.image,
      });
      continue;
    }

    const isReduced =
      qpiType.includes('reduced') ||
      (e.newSubfileType & 1) !== 0 ||
      (!qpiType.includes('full') && (e.width < maxWidth || e.height < maxHeight));

    if (isReduced) {
      reduced.push(e);
      if (lastFullIdx >= 0 && !sawMultipleFullInRow) {
        const list = interleavedReducedByFullIdx.get(lastFullIdx) ?? [];
        list.push(e);
        interleavedReducedByFullIdx.set(lastFullIdx, list);
      }
      continue;
    }

    if (fullRes.length > 0 && reduced.length === 0) {
      sawMultipleFullInRow = true;
    }
    lastFullIdx = fullRes.length;
    fullRes.push(e);
  }

  if (fullRes.length === 0) {
    throw new SlideLoadError('CORRUPT_HEADER', `No FullResolution biomarker IFDs found in ${fileName}.`);
  }

  const perChannelLevels: GeoTIFFImage[][] = fullRes.map((entry) => [entry.image]);

  // Attach any SubIFDs first
  for (let c = 0; c < fullRes.length; c++) {
    const subIfds = await readSubIfdImages(tiff, fullRes[c].ifd);
    if (subIfds.length > 0) {
      perChannelLevels[c] = [fullRes[c].image, ...subIfds];
    }
  }

  // Link trailing reduced-resolution pyramid IFDs when SubIFDs aren't already attached
  if (reduced.length > 0 && perChannelLevels.every((lvls) => lvls.length === 1)) {
    const tiers = groupReducedByTier(reduced);
    const matchesGrouped = tiers.every(
      (tier) => tier.length === fullRes.length || fullRes.length === 1
    );

    if (matchesGrouped) {
      for (const tier of tiers) {
        for (let c = 0; c < fullRes.length; c++) {
          const match = tier[c] ?? tier[0];
          if (match) perChannelLevels[c].push(match.image);
        }
      }
    } else if (interleavedReducedByFullIdx.size > 0) {
      for (let c = 0; c < fullRes.length; c++) {
        const list = interleavedReducedByFullIdx.get(c) ?? [];
        list.sort((a, b) => b.width - a.width);
        for (const r of list) perChannelLevels[c].push(r.image);
      }
    } else {
      for (const tier of tiers) {
        for (let c = 0; c < fullRes.length; c++) {
          const match = tier[Math.min(c, tier.length - 1)];
          if (match) perChannelLevels[c].push(match.image);
        }
      }
    }
  }

  const primary = fullRes[0];
  const levels = buildPyramidLevels(perChannelLevels[0]);
  assertNotHugeFlatTiff(fileName, primary.width, primary.height, levels.length, primary.ifd);

  const channels: ChannelMetadata[] = fullRes.map((entry, idx) => ({
    index: idx,
    name: entry.qpi?.biomarker || entry.qpi?.name || `Channel ${idx}`,
    defaultColor: entry.qpi?.color ?? DEFAULT_CHANNEL_COLORS[idx % DEFAULT_CHANNEL_COLORS.length],
  }));

  let mppX = primary.qpi?.mppX;
  let mppY = primary.qpi?.mppY;
  let calibrationSource = mppX !== undefined ? 'PerkinElmer QPI XML' : undefined;

  if (mppX === undefined) {
    const resMpp = await readResolutionMpp(primary.ifd);
    mppX = resMpp.mppX;
    mppY = resMpp.mppY;
    calibrationSource = resMpp.source;
  }

  const isRgbSingle =
    fullRes.length === 1 &&
    primary.image.getSamplesPerPixel() >= 3 &&
    Number(primary.ifd.getValue('PhotometricInterpretation') ?? 0) === 2;

  return new OmeTiffSlideSource({
    id: entry.id,
    metadata: {
      name: entry.label || fileName,
      formatLabel: 'Akoya QPTIFF',
      width: primary.width,
      height: primary.height,
      levels,
      renderMode: isRgbSingle ? 'brightfield' : 'fluorescence',
      dtype: getDtypeFromImage(primary.image),
      channels,
      sizeZ: 1,
      sizeT: 1,
      mppX,
      mppY,
      calibrationSource,
      associatedImages: associated.map((a) => a.ref),
      properties: { ...(primary.qpi?.properties ?? {}) },
    },
    tiffs: [tiff],
    planeLookup: (channel) => ({
      levelImages: perChannelLevels[channel] ?? perChannelLevels[0],
      sampleIndex: 0,
    }),
    associatedImages: associated,
  });
}

async function openSingleOmeTiff(
  entry: DatasetEntry,
  fileName: string,
  tiff: GeoTIFF,
  topIfds: IfdEntry[],
  ome: ParsedBioXml
): Promise<OmeTiffSlideSource> {
  const primary = topIfds[0];
  const baseW = primary.width;
  const baseH = primary.height;
  const spp = primary.image.getSamplesPerPixel();
  const pi = Number(primary.ifd.getValue('PhotometricInterpretation') ?? 1);

  const sizeZ = Math.max(1, ome.sizeZ ?? 1);
  const sizeT = Math.max(1, ome.sizeT ?? 1);
  const sizeC = Math.max(1, ome.sizeC ?? (ome.channels.length || spp));

  const subIfdLists = await Promise.all(topIfds.map((e) => readSubIfdImages(tiff, e.ifd)));
  const hasSubIfds = subIfdLists.some((s) => s.length > 0);

  let planeLevelImages: GeoTIFFImage[][];

  if (hasSubIfds) {
    planeLevelImages = topIfds.map((e, i) => [e.image, ...subIfdLists[i]]);
  } else {
    const fullIfds = topIfds.filter((e) => e.width === baseW && e.height === baseH && (e.newSubfileType & 1) === 0);
    const reducedIfds = topIfds.filter((e) => e.width < baseW || e.height < baseH || (e.newSubfileType & 1) !== 0);
    const tiers = groupReducedByTier(reducedIfds);

    planeLevelImages = fullIfds.map((e) => [e.image]);
    for (const tier of tiers) {
      for (let p = 0; p < planeLevelImages.length; p++) {
        const match = tier[p];
        if (match) planeLevelImages[p].push(match.image);
      }
    }
  }

  const levels = buildPyramidLevels(planeLevelImages[0]);
  assertNotHugeFlatTiff(fileName, baseW, baseH, levels.length, primary.ifd);

  const isBrightfieldRgb =
    spp >= 3 && (pi === 2 || pi === 5 || pi === 6) && (sizeC === 1 || ome.channels.length <= 1);

  const packedMultiSample = spp >= sizeC && planeLevelImages.length <= sizeZ * sizeT;
  const currentBase = basename(fileName).toLowerCase();
  const hasTiffDataFiles = Boolean(ome.tiffDataFiles && ome.tiffDataFiles.length > 0);
  const externalSiblingFiles = hasTiffDataFiles
    ? Array.from(
        new Set(
          ome
            .tiffDataFiles!.map((td) => basename(td.fileName))
            .filter((name) => name.toLowerCase() !== currentBase)
        )
      )
    : [];

  let exposedChannelIndices: number[];
  let missingFiles: string[] = [];

  if (sizeC > 1 && externalSiblingFiles.length > 0) {
    const matchingTds = ome.tiffDataFiles!.filter(
      (td) => basename(td.fileName).toLowerCase() === currentBase
    );
    const matchedChannels = Array.from(new Set(matchingTds.map((td) => td.c))).sort(
      (a, b) => a - b
    );
    if (matchedChannels.length > 0) {
      exposedChannelIndices = matchedChannels;
    } else {
      const backedCount = Math.max(
        1,
        Math.min(sizeC, Math.floor(planeLevelImages.length / (sizeZ * sizeT)))
      );
      exposedChannelIndices = Array.from({ length: backedCount }, (_, i) => i);
    }
    missingFiles = externalSiblingFiles;
  } else if (!packedMultiSample && planeLevelImages.length < sizeC * sizeZ * sizeT) {
    const backedCount = Math.max(
      1,
      Math.min(sizeC, Math.floor(planeLevelImages.length / (sizeZ * sizeT)))
    );
    exposedChannelIndices = Array.from({ length: backedCount }, (_, i) => i);
  } else {
    exposedChannelIndices = Array.from({ length: sizeC }, (_, i) => i);
  }

  const channels: ChannelMetadata[] = isBrightfieldRgb
    ? [{ index: 0, name: 'Brightfield RGB', defaultColor: [255, 255, 255] }]
    : exposedChannelIndices.map((origC, idx) => {
        const xmlCh = ome.channels[origC];
        return {
          index: idx,
          name: xmlCh?.name ?? `Channel ${origC}`,
          defaultColor:
            xmlCh?.defaultColor ?? DEFAULT_CHANNEL_COLORS[origC % DEFAULT_CHANNEL_COLORS.length],
          wavelengthNm: xmlCh?.wavelengthNm,
        };
      });

  let mppX = ome.mppX;
  let mppY = ome.mppY;
  let calibrationSource = ome.calibrationSource;

  if (mppX === undefined) {
    const extraMpp = resolveExtraMetadataMpp(entry.extraMetadata);
    if (extraMpp) {
      mppX = extraMpp.mppX;
      mppY = extraMpp.mppY;
      calibrationSource = extraMpp.calibrationSource;
    }
  }

  if (mppX === undefined) {
    const resMpp = await readResolutionMpp(primary.ifd);
    mppX = resMpp.mppX;
    mppY = resMpp.mppY;
    calibrationSource = resMpp.source;
  }

  const properties: Record<string, string> = { ...ome.properties };
  if (missingFiles.length > 0) {
    properties.missingFiles = missingFiles.join(', ');
  }

  return new OmeTiffSlideSource({
    id: entry.id,
    metadata: {
      name: entry.label || fileName,
      formatLabel: ome.formatLabel ?? 'OME-TIFF',
      width: baseW,
      height: baseH,
      levels,
      renderMode: isBrightfieldRgb ? 'brightfield' : 'fluorescence',
      dtype: getDtypeFromImage(primary.image),
      channels,
      sizeZ,
      sizeT,
      mppX,
      mppY,
      calibrationSource,
      associatedImages: [],
      properties,
      rawOmeXml: primary.description,
    },
    tiffs: [tiff],
    planeLookup: (channel, z, t) => {
      if (isBrightfieldRgb) {
        const ztIdx = parseDimensionOrderIndices(ome.dimensionOrder, 1, sizeZ, sizeT, 0, z, t);
        return {
          levelImages: planeLevelImages[ztIdx] ?? planeLevelImages[0],
          sampleIndex: 0,
        };
      }
      if (packedMultiSample) {
        const ztIdx = parseDimensionOrderIndices(ome.dimensionOrder, 1, sizeZ, sizeT, 0, z, t);
        return {
          levelImages: planeLevelImages[ztIdx] ?? planeLevelImages[0],
          sampleIndex: Math.min(exposedChannelIndices[channel] ?? channel, spp - 1),
        };
      }
      const idx = parseDimensionOrderIndices(
        ome.dimensionOrder,
        exposedChannelIndices.length,
        sizeZ,
        sizeT,
        channel,
        z,
        t
      );
      return {
        levelImages: planeLevelImages[idx] ?? planeLevelImages[0],
        sampleIndex: 0,
      };
    },
    associatedImages: [],
  });
}

async function openGenericOrAperioTiff(
  entry: DatasetEntry,
  fileName: string,
  tiff: GeoTIFF,
  topIfds: IfdEntry[]
): Promise<OmeTiffSlideSource> {
  const svs = isSvsName(fileName);
  const primary = topIfds[0];
  const aperio = primary.description ? parseAperioDescription(primary.description) : null;
  const subIfds = await readSubIfdImages(tiff, primary.ifd);

  const pyramidImages: GeoTIFFImage[] = [primary.image];
  const associated: AssociatedBinding[] = [];

  if (subIfds.length > 0) {
    pyramidImages.push(...subIfds);
  }

  for (let i = 1; i < topIfds.length; i++) {
    const e = topIfds[i];
    const assocName = classifyAssociatedImageName(e.description);
    if (assocName) {
      associated.push({
        ref: { name: assocName, width: e.width, height: e.height },
        image: e.image,
      });
      continue;
    }

    if (subIfds.length === 0) {
      const isReduced =
        (e.newSubfileType & 1) !== 0 ||
        (e.width < primary.width && e.height < primary.height && e.isTiled);
      if (isReduced) {
        pyramidImages.push(e.image);
      } else if (svs && !e.isTiled && e.width < primary.width) {
        associated.push({
          ref: { name: 'thumbnail', width: e.width, height: e.height },
          image: e.image,
        });
      }
    }
  }

  // Keep pyramid ordered descending by width
  const sortedPyramid = [
    pyramidImages[0],
    ...pyramidImages.slice(1).sort((a, b) => b.getWidth() - a.getWidth()),
  ];

  if (svs || aperio) {
    assertSupportedSvsCompressions(fileName, sortedPyramid);
  }

  const levels = buildPyramidLevels(sortedPyramid);
  assertNotHugeFlatTiff(fileName, primary.width, primary.height, levels.length, primary.ifd);

  const spp = primary.image.getSamplesPerPixel();
  const pi = Number(primary.ifd.getValue('PhotometricInterpretation') ?? 1);
  const renderMode: RenderMode =
    spp >= 3 || pi === 2 || pi === 3 || pi === 5 || pi === 6 ? 'brightfield' : 'fluorescence';

  const channels: ChannelMetadata[] =
    renderMode === 'brightfield'
      ? [{ index: 0, name: 'Brightfield RGB', defaultColor: [255, 255, 255] }]
      : Array.from({ length: spp }, (_, idx) => ({
          index: idx,
          name: spp === 1 ? 'Intensity' : `Channel ${idx}`,
          defaultColor: DEFAULT_CHANNEL_COLORS[idx % DEFAULT_CHANNEL_COLORS.length],
        }));

  let mppX = aperio?.mpp;
  let mppY = aperio?.mpp;
  let calibrationSource = mppX !== undefined ? 'Aperio ImageDescription' : undefined;

  if (mppX === undefined) {
    const extraMpp = resolveExtraMetadataMpp(entry.extraMetadata);
    if (extraMpp) {
      mppX = extraMpp.mppX;
      mppY = extraMpp.mppY;
      calibrationSource = extraMpp.calibrationSource;
    }
  }

  if (mppX === undefined) {
    const resMpp = await readResolutionMpp(primary.ifd);
    mppX = resMpp.mppX;
    mppY = resMpp.mppY;
    calibrationSource = resMpp.source;
  }

  const properties: Record<string, string> = { ...(aperio?.properties ?? {}) };
  if (aperio?.appMag) {
    properties.AppMag = aperio.appMag;
  }

  const formatLabel =
    svs || aperio ? 'Aperio SVS' : levels.length > 1 ? 'Pyramidal TIFF' : 'TIFF';

  return new OmeTiffSlideSource({
    id: entry.id,
    metadata: {
      name: entry.label || fileName,
      formatLabel,
      width: primary.width,
      height: primary.height,
      levels,
      renderMode,
      dtype: getDtypeFromImage(primary.image),
      channels,
      sizeZ: 1,
      sizeT: 1,
      mppX,
      mppY,
      calibrationSource,
      associatedImages: associated.map((a) => a.ref),
      properties,
    },
    tiffs: [tiff],
    planeLookup: (channel) => ({
      levelImages: sortedPyramid,
      sampleIndex: renderMode === 'brightfield' ? 0 : Math.min(channel, spp - 1),
    }),
    associatedImages: associated,
  });
}

export const OmeTiffAdapter: SlideSourceAdapter = {
  engine: 'ome-tiff',
  priority: 80,

  async canOpen(entry: DatasetEntry): Promise<boolean> {
    if (entry.kind === 'xenium-morphology-focus') {
      return entry.files.length > 0 || entry.primaryFile !== undefined;
    }

    if (entry.kind === 'xenium-run') {
      const target = entry.primaryFile ?? entry.files.find((f) => hasAnyExtension(f.name, VISIUM_TIFF_EXTENSIONS));
      if (!target) return false;
      if (hasAnyExtension(target.name, OPENSLIDE_EXCLUSIVE_EXTENSIONS)) return false;
      if (hasAnyExtension(target.name, VISIUM_TIFF_EXTENSIONS)) return true;
      return isTiffMagic(await readMagicBytes(target, 4));
    }

    if (entry.kind === 'visium-run') {
      const target = entry.primaryFile;
      if (!target) return false;
      if (hasAnyExtension(target.name, OPENSLIDE_EXCLUSIVE_EXTENSIONS)) return false;
      if (hasAnyExtension(target.name, VISIUM_TIFF_EXTENSIONS)) return true;
      return isTiffMagic(await readMagicBytes(target, 4));
    }

    if (entry.kind === 'single-slide') {
      const target = entry.primaryFile ?? entry.files[0];
      if (!target) return false;
      // Never hijack OpenSlide-exclusive clinical scanner formats via TIFF magic-byte fallback.
      if (hasAnyExtension(target.name, OPENSLIDE_EXCLUSIVE_EXTENSIONS)) return false;
      if (hasAnyExtension(target.name, TIFF_EXTENSIONS)) return true;
      return isTiffMagic(await readMagicBytes(target, 4));
    }

    return false;
  },

  async open(entry: DatasetEntry): Promise<SlideSource> {
    registerOpenJpegDecoders();

    const multiTiffFiles = entry.files.filter((f) => hasAnyExtension(f.name, VISIUM_TIFF_EXTENSIONS));
    if (entry.kind === 'xenium-morphology-focus' && multiTiffFiles.length > 1) {
      return openXeniumMorphologyFocus(entry);
    }

    const vf = entry.primaryFile ?? entry.files[0];
    if (!vf) {
      throw new SlideLoadError('CORRUPT_HEADER', `No TIFF file found for dataset "${entry.label}".`);
    }

    const svs = isSvsName(vf.name);

    try {
      const tiff = await fromBlob(await vf.getFile());
      const topIfds = await readAllTopLevelIfds(tiff);
      if (topIfds.length === 0) {
        throw new SlideLoadError('CORRUPT_HEADER', `${vf.name} contains no TIFF image directories.`);
      }

      if (topIfds.some((e) => e.qpi !== null && e.qpi !== undefined)) {
        return await openQptiff(entry, vf.name, tiff, topIfds);
      }

      const ome = topIfds[0].description ? parseOmeXml(topIfds[0].description) : null;
      if (ome) {
        return await openSingleOmeTiff(entry, vf.name, tiff, topIfds, ome);
      }

      return await openGenericOrAperioTiff(entry, vf.name, tiff, topIfds);
    } catch (err) {
      if (err instanceof SlideLoadError) {
        throw err;
      }
      if (svs) {
        throw new SlideLoadError(
          'FALLBACK_TO_OPENSLIDE',
          `Failed to open ${vf.name} with OME-TIFF engine; falling back to OpenSlide.`,
          { cause: err }
        );
      }
      throw new SlideLoadError(
        'CORRUPT_HEADER',
        `Failed to parse TIFF header for ${vf.name}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
  },
};
