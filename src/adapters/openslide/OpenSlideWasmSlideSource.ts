import { SlideLoadError } from '../../core/errors';
import type {
  AssociatedImageRef,
  DatasetEntry,
  DecodedTile,
  PyramidLevel,
  SlideMetadata,
  SlideSource,
  SlideSourceAdapter,
  TileRequest,
  VirtualFile,
} from '../../core/types';

export const OPENSLIDE_EXTENSIONS = [
  '.ndpi',
  '.mrxs',
  '.scn',
  '.bif',
  '.vms',
  '.vmu',
  '.svs',
  '.dcm',
] as const;

const OPENSLIDE_NON_DICOM_EXTENSIONS = new Set<string>(
  OPENSLIDE_EXTENSIONS.filter((ext) => ext !== '.dcm')
);

const DEFAULT_TILE_SIZE = 512;
const MAX_THUMBNAIL_SOURCE_DIM = 2048;

export interface OpenSlideHandle {
  getLevelCount(): Promise<number>;
  getLevelDimensions(level: number): Promise<[number, number]>;
  getLevelDownsample(level: number): Promise<number>;
  getPropertyNames(): Promise<string[]>;
  getPropertyValue(name: string): Promise<string | null>;
  getAssociatedImageNames(): Promise<string[]>;
  getAssociatedImageDimensions?(name: string): Promise<[number, number] | null>;
  readAssociatedImage(
    name: string
  ): Promise<{ width: number; height: number; data: Uint8ClampedArray | Uint8Array } | null>;
  readRegion(
    x: number,
    y: number,
    level: number,
    width: number,
    height: number,
    signal?: AbortSignal
  ): Promise<Uint8ClampedArray | Uint8Array>;
  close(): Promise<void>;
}

export interface OpenSlideBackend {
  openFiles(files: File[], primaryFileName?: string): Promise<OpenSlideHandle>;
  dispose?(): Promise<void>;
}

interface MountedEntry {
  path: string;
  file: File;
}

interface InternalOpenSlideBackend extends OpenSlideBackend {
  openEntries?(entries: MountedEntry[]): Promise<OpenSlideHandle>;
}

const VENDOR_LABELS: Record<string, string> = {
  aperio: 'Aperio SVS (OpenSlide)',
  hamamatsu: 'Hamamatsu NDPI/VMS (OpenSlide)',
  mirax: '3DHISTECH MIRAX (OpenSlide)',
  leica: 'Leica SCN (OpenSlide)',
  ventana: 'Ventana BIF (OpenSlide)',
  philips: 'Philips TIFF (OpenSlide)',
  sakura: 'Sakura SVSlide (OpenSlide)',
  trestle: 'Trestle (OpenSlide)',
  dicom: 'DICOM WSI (OpenSlide)',
  'generic-tiff': 'Generic TIFF (OpenSlide)',
};

function getExtension(nameOrPath: string): string {
  const base = nameOrPath.split(/[\\/]/).pop() ?? nameOrPath;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

function defaultIsCrossOriginIsolated(): boolean {
  return (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
}

function formatVendorLabel(vendor: string | undefined): string {
  if (!vendor) return 'OpenSlide WSI';
  const normalized = vendor.trim().toLowerCase();
  if (!normalized) return 'OpenSlide WSI';
  return VENDOR_LABELS[normalized] ?? `${vendor} (OpenSlide)`;
}

function parsePositiveFloat(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function resolveOpenSlideAssetUrls(): {
  workerUrl: string;
  wasmJsUrl: string;
  wasmBinaryUrl: string;
} {
  const docBase =
    typeof document !== 'undefined' && document.baseURI
      ? document.baseURI
      : typeof globalThis.location !== 'undefined' && globalThis.location.href
        ? globalThis.location.href
        : 'http://localhost/';
  const envBase = (import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env?.BASE_URL;
  const rawBase = envBase || './';
  const resolvedBase = new URL(rawBase, docBase).href;
  const normalizedBase = resolvedBase.endsWith('/') ? resolvedBase : `${resolvedBase}/`;

  // Dynamically resolve standalone LGPL-2.1 worker and WASM assets relative to
  // baseURI/BASE_URL so Vite never bundles or inlines them into the MIT bundle.
  return {
    workerUrl: new URL('assets/openslide/worker.js', normalizedBase).href,
    wasmJsUrl: new URL('assets/openslide/openslide.js', normalizedBase).href,
    wasmBinaryUrl: new URL('assets/openslide/openslide.wasm', normalizedBase).href,
  };
}

function wrapNativeSlide(slide: {
  levelCount: number;
  levelDimensions: readonly { readonly width: number; readonly height: number }[];
  levelDownsamples: readonly number[];
  properties: ReadonlyMap<string, string>;
  associatedImageNames: readonly string[];
  getAssociatedImageDimensions(name: string): Promise<{ width: number; height: number }>;
  readAssociatedImage(name: string): Promise<ImageData>;
  readRegion(
    x: number,
    y: number,
    level: number,
    width: number,
    height: number,
    options?: { signal?: AbortSignal }
  ): Promise<ImageData>;
  close(): Promise<void>;
}): OpenSlideHandle {
  return {
    async getLevelCount() {
      return slide.levelCount;
    },
    async getLevelDimensions(level: number): Promise<[number, number]> {
      const dims = slide.levelDimensions[level];
      return dims ? [dims.width, dims.height] : [0, 0];
    },
    async getLevelDownsample(level: number): Promise<number> {
      return slide.levelDownsamples[level] ?? 1;
    },
    async getPropertyNames(): Promise<string[]> {
      return Array.from(slide.properties.keys());
    },
    async getPropertyValue(name: string): Promise<string | null> {
      return slide.properties.get(name) ?? null;
    },
    async getAssociatedImageNames(): Promise<string[]> {
      return [...slide.associatedImageNames];
    },
    async getAssociatedImageDimensions(name: string): Promise<[number, number] | null> {
      const dims = await slide.getAssociatedImageDimensions(name);
      return dims ? [dims.width, dims.height] : null;
    },
    async readAssociatedImage(name: string) {
      const img = await slide.readAssociatedImage(name);
      return { width: img.width, height: img.height, data: img.data };
    },
    async readRegion(
      x: number,
      y: number,
      level: number,
      width: number,
      height: number,
      signal?: AbortSignal
    ) {
      const img = await slide.readRegion(
        x,
        y,
        level,
        width,
        height,
        signal ? { signal } : undefined
      );
      return img.data;
    },
    async close() {
      await slide.close();
    },
  };
}

let cachedWasmBinaryUrl: string | null = null;
let cachedWasmBinaryPromise: Promise<ArrayBuffer> | null = null;

function loadOpenSlideWasmBinary(wasmBinaryUrl: string): Promise<ArrayBuffer> {
  if (!cachedWasmBinaryPromise || cachedWasmBinaryUrl !== wasmBinaryUrl) {
    cachedWasmBinaryUrl = wasmBinaryUrl;
    cachedWasmBinaryPromise = fetch(wasmBinaryUrl)
      .then(async (response) => {
        if (!response.ok) {
          cachedWasmBinaryPromise = null;
          cachedWasmBinaryUrl = null;
          throw new SlideLoadError(
            'DECODE_FAILED',
            `Failed to fetch OpenSlide WASM binary (${response.status}).`,
            { hint: 'Ensure assets/openslide/openslide.wasm is served alongside the application.' }
          );
        }
        return await response.arrayBuffer();
      })
      .catch((err) => {
        cachedWasmBinaryPromise = null;
        cachedWasmBinaryUrl = null;
        throw err;
      });
  }
  return cachedWasmBinaryPromise;
}

async function createDefaultOpenSlideBackend(): Promise<InternalOpenSlideBackend> {
  const { OpenSlide } = await import('@computationalpathologygroup/openslide-js');
  const { workerUrl, wasmJsUrl, wasmBinaryUrl } = resolveOpenSlideAssetUrls();
  const cachedBinary = await loadOpenSlideWasmBinary(wasmBinaryUrl);

  // @computationalpathologygroup/openslide-js pins each opened slide to 1 worker,
  // so spawn only 1 WASM worker per backend instance and pass a copy of the cached binary.
  const openslide = await OpenSlide.initialize({
    workerCount: 1,
    workerFactory: () => new Worker(workerUrl, { type: 'module' }),
    wasmUrl: wasmJsUrl,
    wasmBinary: cachedBinary.slice(0),
  });

  return {
    async openFiles(files: File[], primaryFileName?: string): Promise<OpenSlideHandle> {
      const ordered = primaryFileName
        ? [
            ...files.filter((file) => file.name === primaryFileName),
            ...files.filter((file) => file.name !== primaryFileName),
          ]
        : files;
      const slide = await openslide.open(ordered.length === 1 ? ordered[0] : ordered);
      return wrapNativeSlide(slide);
    },
    async openEntries(entries: MountedEntry[]): Promise<OpenSlideHandle> {
      const hasNestedPaths = entries.some((entry) => entry.path.includes('/'));
      const slide = hasNestedPaths
        ? await openslide.open(entries)
        : await openslide.open(
            entries.length === 1 ? entries[0].file : entries.map((entry) => entry.file)
          );
      return wrapNativeSlide(slide);
    },
    async dispose() {
      openslide.terminate();
    },
  };
}

function normalizeRelativePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '');
}

async function resolveDatasetFiles(entry: DatasetEntry): Promise<{
  virtualFiles: VirtualFile[];
  primaryFile: VirtualFile;
}> {
  let virtualFiles = entry.files.length > 0 ? [...entry.files] : [];
  if (virtualFiles.length === 0 && entry.directory) {
    virtualFiles = await entry.directory.listFiles();
  }

  if (entry.primaryFile && !virtualFiles.some((f) => f.path === entry.primaryFile?.path)) {
    virtualFiles.unshift(entry.primaryFile);
  }

  if (virtualFiles.length === 0) {
    throw new SlideLoadError(
      'CORRUPT_HEADER',
      `No files available to open "${entry.label}" with OpenSlide-WASM.`
    );
  }

  const primaryFile =
    entry.primaryFile ??
    virtualFiles.find((f) =>
      (OPENSLIDE_EXTENSIONS as readonly string[]).includes(getExtension(f.name))
    ) ??
    virtualFiles[0];

  const ordered = [
    primaryFile,
    ...virtualFiles.filter((f) => f !== primaryFile && f.path !== primaryFile.path),
  ];

  return { virtualFiles: ordered, primaryFile };
}

function buildMountedEntries(
  virtualFiles: VirtualFile[],
  files: File[],
  primaryFile: VirtualFile
): MountedEntry[] {
  const primaryPath = normalizeRelativePath(primaryFile.path || primaryFile.name);
  const slashIdx = primaryPath.lastIndexOf('/');
  const commonPrefix = slashIdx >= 0 ? primaryPath.slice(0, slashIdx + 1) : '';

  return virtualFiles.map((vf, idx) => {
    const rawPath = normalizeRelativePath(vf.path || vf.name);
    const relativePath =
      commonPrefix && rawPath.startsWith(commonPrefix)
        ? rawPath.slice(commonPrefix.length)
        : rawPath;
    return {
      path: relativePath || vf.name,
      file: files[idx],
    };
  });
}

function toUint8Array(data: Uint8ClampedArray | Uint8Array): Uint8Array {
  if (data instanceof Uint8Array) {
    return data;
  }
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export class OpenSlideWasmSlideSource implements SlideSource {
  readonly id: string;
  readonly engine = 'openslide-wasm' as const;
  readonly metadata: SlideMetadata;

  private readonly handle: OpenSlideHandle;
  private readonly backend?: OpenSlideBackend;
  private closed = false;

  constructor(
    id: string,
    handle: OpenSlideHandle,
    metadata: SlideMetadata,
    backend?: OpenSlideBackend
  ) {
    this.id = id;
    this.handle = handle;
    this.metadata = metadata;
    this.backend = backend;
  }

  async getTile(req: TileRequest, signal?: AbortSignal): Promise<DecodedTile> {
    if (this.closed) {
      throw new SlideLoadError('ABORTED', 'Slide source has been closed.');
    }
    if (signal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Tile request was aborted.');
    }

    const levelInfo = this.metadata.levels[req.level];
    if (!levelInfo) {
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Requested pyramid level ${req.level} is out of range.`
      );
    }

    const xL = req.col * levelInfo.tileWidth;
    const yL = req.row * levelInfo.tileHeight;
    const width = Math.min(levelInfo.tileWidth, levelInfo.width - xL);
    const height = Math.min(levelInfo.tileHeight, levelInfo.height - yL);

    if (req.col < 0 || req.row < 0 || width <= 0 || height <= 0) {
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Tile (${req.col}, ${req.row}) at level ${req.level} is out of bounds.`
      );
    }

    const x0 = Math.round(xL * levelInfo.downsample);
    const y0 = Math.round(yL * levelInfo.downsample);

    let raw: Uint8ClampedArray | Uint8Array;
    try {
      raw = signal
        ? await this.handle.readRegion(x0, y0, req.level, width, height, signal)
        : await this.handle.readRegion(x0, y0, req.level, width, height);
    } catch (err) {
      if (
        signal?.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        throw new SlideLoadError('ABORTED', 'Tile request was aborted.', { cause: err });
      }
      throw new SlideLoadError(
        'DECODE_FAILED',
        `OpenSlide failed to read tile (${req.col}, ${req.row}) at level ${req.level}.`,
        { cause: err }
      );
    }

    if (signal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Tile request was aborted.');
    }

    const data = toUint8Array(raw);
    return {
      width,
      height,
      channels: 4,
      dtype: 'uint8',
      data,
      byteLength: data.byteLength,
    };
  }

  async getThumbnail(maxDim = 512): Promise<DecodedTile | ImageBitmap | null> {
    if (this.closed || this.metadata.levels.length === 0) {
      return null;
    }

    const cappedMaxDim = Math.max(1, Math.floor(maxDim));

    if (this.metadata.associatedImages.some((img) => img.name === 'thumbnail')) {
      try {
        const assoc = await this.handle.readAssociatedImage('thumbnail');
        if (assoc) {
          const data = toUint8Array(assoc.data);
          return {
            width: assoc.width,
            height: assoc.height,
            channels: 4,
            dtype: 'uint8',
            data,
            byteLength: data.byteLength,
          };
        }
      } catch {
        // Fall through to bounded pyramid read if embedded thumbnail cannot be decoded.
      }
    }

    let chosen = this.metadata.levels[this.metadata.levels.length - 1];
    for (let i = this.metadata.levels.length - 1; i >= 0; i--) {
      const candidate = this.metadata.levels[i];
      if (Math.max(candidate.width, candidate.height) <= cappedMaxDim) {
        chosen = candidate;
      } else {
        break;
      }
    }

    if (
      chosen.width > MAX_THUMBNAIL_SOURCE_DIM ||
      chosen.height > MAX_THUMBNAIL_SOURCE_DIM
    ) {
      const width = Math.min(cappedMaxDim, chosen.width);
      const height = Math.min(cappedMaxDim, chosen.height);
      const xL = Math.floor((chosen.width - width) / 2);
      const yL = Math.floor((chosen.height - height) / 2);
      const x0 = Math.round(xL * chosen.downsample);
      const y0 = Math.round(yL * chosen.downsample);
      const raw = await this.handle.readRegion(x0, y0, chosen.level, width, height);
      const data = toUint8Array(raw);
      return {
        width,
        height,
        channels: 4,
        dtype: 'uint8',
        data,
        byteLength: data.byteLength,
      };
    }

    const raw = await this.handle.readRegion(0, 0, chosen.level, chosen.width, chosen.height);
    const data = toUint8Array(raw);
    return {
      width: chosen.width,
      height: chosen.height,
      channels: 4,
      dtype: 'uint8',
      data,
      byteLength: data.byteLength,
    };
  }

  async getAssociatedImage(name: string): Promise<ImageBitmap | null> {
    if (this.closed) return null;
    const img = await this.handle.readAssociatedImage(name);
    if (!img) return null;

    if (typeof createImageBitmap !== 'function' || typeof ImageData !== 'function') {
      return null;
    }

    const copy: Uint8ClampedArray<ArrayBuffer> = new Uint8ClampedArray(img.data.byteLength);
    copy.set(img.data);
    return await createImageBitmap(new ImageData(copy, img.width, img.height));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.handle.close();
    } finally {
      await this.backend?.dispose?.();
    }
  }
}

export function createOpenSlideWasmAdapter(
  backendFactory?: () => Promise<OpenSlideBackend>,
  isCrossOriginIsolated: () => boolean = defaultIsCrossOriginIsolated
): SlideSourceAdapter {
  const resolveBackend = backendFactory ?? createDefaultOpenSlideBackend;

  return {
    engine: 'openslide-wasm',
    priority: 70,

    async canOpen(entry: DatasetEntry): Promise<boolean> {
      if (entry.kind === 'dicom-wsi') {
        return isCrossOriginIsolated();
      }
      if (entry.kind === 'mirax' || entry.kind === 'hamamatsu-vms') {
        return true;
      }
      if (entry.kind === 'single-slide') {
        const candidateName = entry.primaryFile?.name ?? entry.files[0]?.name ?? entry.label;
        const ext = getExtension(candidateName);
        if (ext === '.dcm') {
          return isCrossOriginIsolated();
        }
        return OPENSLIDE_NON_DICOM_EXTENSIONS.has(ext);
      }
      return false;
    },

    async open(entry: DatasetEntry): Promise<SlideSource> {
      if (!isCrossOriginIsolated()) {
        throw new SlideLoadError(
          'COI_REQUIRED_FOR_OPENSLIDE',
          'Clinical WSI formats (.ndpi, .mrxs, .scn, .bif, .vms) require Cross-Origin Isolation (SharedArrayBuffer) for OpenSlide-WASM.',
          {
            hint: 'Use desktop Chrome or Edge, or reload once after the local Service Worker activates.',
          }
        );
      }

      const { virtualFiles, primaryFile } = await resolveDatasetFiles(entry);
      const files = await Promise.all(virtualFiles.map((vf) => vf.getFile()));

      let backend: InternalOpenSlideBackend | undefined;
      let handle: OpenSlideHandle | undefined;

      try {
        backend = await resolveBackend();
        if (typeof backend.openEntries === 'function') {
          const mountedEntries = buildMountedEntries(virtualFiles, files, primaryFile);
          handle = await backend.openEntries(mountedEntries);
        } else {
          handle = await backend.openFiles(files, primaryFile.name);
        }

        const levelCount = await handle.getLevelCount();
        if (levelCount <= 0) {
          throw new SlideLoadError(
            'CORRUPT_HEADER',
            `Slide "${entry.label}" reported zero pyramid levels.`
          );
        }

        const levels: PyramidLevel[] = [];
        for (let level = 0; level < levelCount; level++) {
          const [width, height] = await handle.getLevelDimensions(level);
          const downsample = await handle.getLevelDownsample(level);
          const tileWidth = DEFAULT_TILE_SIZE;
          const tileHeight = DEFAULT_TILE_SIZE;
          levels.push({
            level,
            width,
            height,
            tileWidth,
            tileHeight,
            downsample,
            cols: Math.max(1, Math.ceil(width / tileWidth)),
            rows: Math.max(1, Math.ceil(height / tileHeight)),
          });
        }

        const propertyNames = await handle.getPropertyNames();
        const properties: Record<string, string> = {};
        for (const name of propertyNames) {
          const value = await handle.getPropertyValue(name);
          if (value !== null) {
            properties[name] = value;
          }
        }

        const mppX = parsePositiveFloat(properties['openslide.mpp-x']);
        const mppY = parsePositiveFloat(properties['openslide.mpp-y']);

        const associatedNames = await handle.getAssociatedImageNames();
        const associatedImages: AssociatedImageRef[] = [];
        for (const name of associatedNames) {
          const ref: AssociatedImageRef = { name };
          if (typeof handle.getAssociatedImageDimensions === 'function') {
            try {
              const dims = await handle.getAssociatedImageDimensions(name);
              if (dims) {
                ref.width = dims[0];
                ref.height = dims[1];
              }
            } catch {
              // Ignore metadata error for optional associated image dimensions.
            }
          }
          associatedImages.push(ref);
        }

        const metadata: SlideMetadata = {
          name: entry.label || primaryFile.name,
          formatLabel: formatVendorLabel(properties['openslide.vendor']),
          width: levels[0].width,
          height: levels[0].height,
          levels,
          renderMode: 'brightfield',
          dtype: 'uint8',
          channels: [
            {
              index: 0,
              name: 'Brightfield RGB',
              defaultColor: [255, 255, 255],
            },
          ],
          sizeZ: 1,
          sizeT: 1,
          mppX,
          mppY,
          calibrationSource: mppX !== undefined || mppY !== undefined ? 'OpenSlide' : undefined,
          associatedImages,
          properties,
        };

        return new OpenSlideWasmSlideSource(entry.id, handle, metadata, backend);
      } catch (err) {
        await handle?.close().catch(() => {});
        await backend?.dispose?.().catch(() => {});
        if (err instanceof SlideLoadError) {
          throw err;
        }
        throw new SlideLoadError(
          'DECODE_FAILED',
          `Failed to open "${entry.label}" with OpenSlide-WASM.`,
          {
            hint: 'Verify the slide file and any companion files (e.g. MIRAX Slidedat.ini / Data*.dat) are complete and readable.',
            cause: err,
          }
        );
      }
    },
  };
}

export const OpenSlideWasmAdapter: SlideSourceAdapter = createOpenSlideWasmAdapter();
