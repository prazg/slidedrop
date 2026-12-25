export const MAX_INITIAL_ACTIVE_CHANNELS = 6;
export const DEFAULT_CPU_CACHE_BYTES = 256 * 1024 * 1024;
export const DEFAULT_GPU_CACHE_BYTES = 256 * 1024 * 1024;

export interface VirtualFile {
  readonly name: string;
  readonly path: string; // normalized POSIX relative path (forward slashes, no leading slash)
  readonly size: number;
  slice(start: number, end: number): Promise<ArrayBuffer>;
  getFile(): Promise<File>;
}

export interface VirtualDirectory {
  readonly name: string;
  readonly path: string;
  readonly isLazyHandle: boolean;
  listFiles(): Promise<VirtualFile[]>;
  getFileByRelativePath(relPath: string): Promise<VirtualFile | undefined>;
}

export type EngineKind =
  | 'ome-tiff'
  | 'ome-zarr'
  | 'openslide-wasm'
  | 'dicom-wsi'
  | 'raster'
  | 'synthetic'
  | 'local-bridge';

export type RenderMode = 'brightfield' | 'fluorescence';

export type PixelDtype = 'uint8' | 'uint16' | 'float32';

export interface PyramidLevel {
  level: number;
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
  downsample: number;
  cols: number;
  rows: number;
}

export interface ChannelMetadata {
  index: number;
  name: string;
  defaultColor: [number, number, number];
  defaultRange?: [number, number];
  wavelengthNm?: number;
}

export interface ChannelHistogram {
  bins: Uint32Array;
  min: number;
  max: number;
  p01: number;
  p998: number;
}

export interface AssociatedImageRef {
  name: string;
  width?: number;
  height?: number;
}

export interface SlideMetadata {
  name: string;
  formatLabel: string;
  width: number;
  height: number;
  levels: PyramidLevel[];
  renderMode: RenderMode;
  dtype: PixelDtype;
  channels: ChannelMetadata[];
  sizeZ: number;
  sizeT: number;
  mppX?: number;
  mppY?: number;
  calibrationSource?: string;
  associatedImages: AssociatedImageRef[];
  properties: Record<string, string>;
  rawOmeXml?: string;
}

export interface TileRequest {
  level: number;
  col: number;
  row: number;
  channel?: number;
  z?: number;
  t?: number;
}

export interface DecodedTile {
  width: number;
  height: number;
  channels: 1 | 3 | 4;
  dtype: PixelDtype;
  data: Uint8Array | Uint16Array | Float32Array | ImageBitmap;
  byteLength: number;
}

export interface SlideSource {
  readonly id: string;
  readonly engine: EngineKind;
  readonly metadata: SlideMetadata;
  getTile(req: TileRequest, signal?: AbortSignal): Promise<DecodedTile>;
  getThumbnail(maxDim?: number): Promise<DecodedTile | ImageBitmap | null>;
  getAssociatedImage?(name: string): Promise<ImageBitmap | null>;
  sampleChannelHistogram?(channel: number, z?: number): Promise<ChannelHistogram>;
  close(): Promise<void>;
}

export interface TileCacheLike {
  get(key: string): DecodedTile | undefined;
  set(key: string, tile: DecodedTile): void;
  getOrFetch(
    slideId: string,
    req: TileRequest,
    fetcher: (signal: AbortSignal) => Promise<DecodedTile>,
    externalSignal?: AbortSignal
  ): Promise<DecodedTile>;
  abortForSlide(slideId: string): void;
  evictForSlide(slideId: string): void;
  clear(): void;
  getStats(): { bytes: number; entries: number; activeRequests: number };
}

export type DatasetKind =
  | 'xenium-run'
  | 'xenium-morphology-focus'
  | 'visium-run'
  | 'ome-zarr'
  | 'mirax'
  | 'hamamatsu-vms'
  | 'dicom-wsi'
  | 'single-slide';

export interface DatasetEntry {
  id: string;
  label: string;
  kind: DatasetKind;
  group?: string;
  primaryFile?: VirtualFile;
  files: VirtualFile[];
  directory?: VirtualDirectory;
  extraMetadata?: Record<string, string>;
  priority: number;
}

export interface UnsupportedFileNotice {
  path: string;
  extension: string;
  formatName: string;
  reason: string;
  conversionHint: string;
}

export interface SlideSourceAdapter {
  readonly engine: EngineKind;
  readonly priority: number;
  canOpen(entry: DatasetEntry): Promise<boolean>;
  open(entry: DatasetEntry): Promise<SlideSource>;
}

export interface BridgeReaderCapability {
  available: boolean;
  backend: string | null;
  installHint?: string;
}

export interface BridgeHealth {
  status: 'ok';
  version: string;
  pid: number;
  readers: Record<string, BridgeReaderCapability>;
  allowedRootsCount: number;
  datasetCount: number;
}

export interface BridgeDatasetInfo {
  id: string;
  label: string;
  formatLabel: string;
  kind: string;
  group?: string;
  sceneIndex?: number;
  readerAvailable: boolean;
  installHint?: string;
  hasSpatial: boolean;
  spatialKind?: 'xenium' | 'visium' | 'visium-hd';
}

export interface SpatialGeneInfo {
  id: number;
  name: string;
  count: number;
}

export interface SpatialSummary {
  kind: 'xenium' | 'visium' | 'visium-hd';
  available: boolean;
  warning?: string;
  hasTranscripts: boolean;
  hasCellBoundaries: boolean;
  hasNucleusBoundaries: boolean;
  hasSpots: boolean;
  totalTranscripts: number;
  totalCells: number;
  totalSpots: number;
  mppX?: number;
  mppY?: number;
  binResolutions?: string[];
  activeBinResolution?: string;
  genes: SpatialGeneInfo[];
}

export interface SpatialPickResult {
  kind: 'cell' | 'spot' | 'none';
  id?: string;
  x: number;
  y: number;
  distancePx?: number;
  cellAreaUm2?: number;
  nucleusAreaUm2?: number;
  transcriptCount?: number;
  topGenes?: Array<{ name: string; count: number }>;
  arrayRow?: number;
  arrayCol?: number;
  inTissue?: boolean;
}

export interface DecodedTranscripts {
  returnedCount: number;
  totalInViewport: number;
  subsampled: boolean;
  x: Float32Array;
  y: Float32Array;
  geneIdx: Uint16Array;
}

export interface DecodedBoundaries {
  polygonCount: number;
  vertexCount: number;
  truncated: boolean;
  offsets: Uint32Array;
  xy: Float32Array;
}

export interface DecodedSpots {
  returnedCount: number;
  totalInViewport: number;
  subsampled: boolean;
  isSquareBin: boolean;
  spotRadiusPx: number;
  x: Float32Array;
  y: Float32Array;
  inTissue: Uint8Array;
}
