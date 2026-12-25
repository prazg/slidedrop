import { SlideLoadError } from '../core/errors';
import type {
  BridgeDatasetInfo,
  BridgeHealth,
  ChannelHistogram,
  DecodedBoundaries,
  DecodedSpots,
  DecodedTile,
  DecodedTranscripts,
  PixelDtype,
  SlideMetadata,
  SpatialPickResult,
  SpatialSummary,
  TileRequest,
} from '../core/types';
import {
  decodeBoundariesBinary,
  decodeSpotsBinary,
  decodeTranscriptsBinary,
} from './binaryProtocol';

export interface BridgeConfig {
  baseUrl: string;
  token: string;
}

export interface SpatialTranscriptsQuery {
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
  genes?: number[];
  minQv?: number;
  maxPoints?: number;
}

export interface SpatialBoundariesQuery {
  kind: 'cell' | 'nucleus';
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
  maxCells?: number;
}

export interface SpatialSpotsQuery {
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
  inTissueOnly?: boolean;
  binResolution?: string;
  maxSpots?: number;
}

interface RawHistogramResponse {
  bins: number[];
  min: number;
  max: number;
  p01: number;
  p998: number;
}

const LOOPBACK_URL_RE = /^http:\/\/(127\.0\.0\.1|localhost)(?::(\d{1,5}))?\/*$/;

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return true;
  }
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') {
    return true;
  }
  return false;
}

function parsePositiveIntHeader(headers: Headers, name: string): number {
  const raw = headers.get(name);
  if (raw === null || !/^\d+$/.test(raw.trim())) {
    throw new SlideLoadError('DECODE_FAILED', `Missing or invalid bridge header "${name}".`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new SlideLoadError('DECODE_FAILED', `Invalid bridge header "${name}": ${raw}.`);
  }
  return value;
}

function parseChannelsHeader(headers: Headers): 1 | 3 | 4 {
  const channels = parsePositiveIntHeader(headers, 'X-Tile-Channels');
  if (channels !== 1 && channels !== 3 && channels !== 4) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Unsupported bridge tile channel count: ${channels}.`
    );
  }
  return channels;
}

function parseDtypeHeader(headers: Headers): PixelDtype {
  const raw = headers.get('X-Tile-Dtype')?.trim().toLowerCase();
  if (raw === 'uint8' || raw === 'uint16' || raw === 'float32') {
    return raw;
  }
  throw new SlideLoadError(
    'DECODE_FAILED',
    `Missing or unsupported bridge header "X-Tile-Dtype": ${raw ?? 'missing'}.`
  );
}

function wrapTileTypedArray(
  buffer: ArrayBuffer,
  width: number,
  height: number,
  channels: 1 | 3 | 4,
  dtype: PixelDtype
): Uint8Array | Uint16Array | Float32Array {
  const bytesPerSample = dtype === 'uint8' ? 1 : dtype === 'uint16' ? 2 : 4;
  const expectedBytes = width * height * channels * bytesPerSample;
  if (buffer.byteLength !== expectedBytes) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Bridge tile byte length mismatch: expected ${expectedBytes} bytes for ${width}x${height}x${channels} ${dtype}, got ${buffer.byteLength}.`
    );
  }
  if (dtype === 'uint8') {
    return new Uint8Array(buffer);
  }
  if (dtype === 'uint16') {
    return new Uint16Array(buffer);
  }
  return new Float32Array(buffer);
}

async function decodeImageBitmapFromBlob(blob: Blob): Promise<ImageBitmap> {
  if (typeof createImageBitmap !== 'function') {
    throw new SlideLoadError(
      'DECODE_FAILED',
      'ImageBitmap decoding is unavailable in this environment.'
    );
  }
  return createImageBitmap(blob);
}

function rawTileToRgbaBitmap(tile: DecodedTile): Promise<ImageBitmap> {
  if (tile.dtype !== 'uint8' || !(tile.data instanceof Uint8Array)) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      'Raw associated image must be uint8 pixel data.'
    );
  }
  if (typeof createImageBitmap !== 'function' || typeof ImageData !== 'function') {
    throw new SlideLoadError(
      'DECODE_FAILED',
      'ImageBitmap decoding is unavailable in this environment.'
    );
  }
  const pixelCount = tile.width * tile.height;
  const rgba = new Uint8ClampedArray(new ArrayBuffer(pixelCount * 4));
  const src = tile.data;
  if (tile.channels === 4) {
    rgba.set(src);
  } else if (tile.channels === 3) {
    for (let i = 0; i < pixelCount; i++) {
      rgba[i * 4] = src[i * 3];
      rgba[i * 4 + 1] = src[i * 3 + 1];
      rgba[i * 4 + 2] = src[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    }
  } else {
    for (let i = 0; i < pixelCount; i++) {
      const v = src[i];
      rgba[i * 4] = v;
      rgba[i * 4 + 1] = v;
      rgba[i * 4 + 2] = v;
      rgba[i * 4 + 3] = 255;
    }
  }
  return createImageBitmap(new ImageData(rgba, tile.width, tile.height));
}

export function validateLoopbackUrl(rawUrl: string): string {
  const match = LOOPBACK_URL_RE.exec(rawUrl);
  if (!match) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      'Bridge URL must be strictly http://127.0.0.1[:port] or http://localhost[:port].'
    );
  }
  const host = match[1];
  const portStr = match[2];
  if (portStr !== undefined) {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new SlideLoadError('DECODE_FAILED', `Invalid bridge loopback port: ${portStr}.`);
    }
    return `http://${host}:${port}`;
  }
  return `http://${host}`;
}

export function parseBridgeHashFragment(hash: string): { baseUrl?: string; token: string } | null {
  const trimmed = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!trimmed) {
    return null;
  }
  const params = new URLSearchParams(trimmed);
  if (params.get('bridge') !== '1') {
    return null;
  }
  const token = params.get('token')?.trim() ?? '';
  if (!token) {
    return null;
  }
  const rawUrl = params.get('url');
  if (rawUrl !== null && rawUrl !== '') {
    return { baseUrl: validateLoopbackUrl(rawUrl), token };
  }
  return { token };
}

export class BridgeClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: BridgeConfig, fetchImpl?: typeof fetch) {
    this.baseUrl = validateLoopbackUrl(config.baseUrl);
    const token = config.token.trim();
    if (!token) {
      throw new SlideLoadError('DECODE_FAILED', 'Bridge session token must be non-empty.');
    }
    this.token = token;
    this.fetchImpl = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  async getHealth(signal?: AbortSignal): Promise<BridgeHealth> {
    const res = (await this.request('/api/health', signal))!;
    return this.readJson<BridgeHealth>(res, signal);
  }

  async listDatasets(signal?: AbortSignal): Promise<BridgeDatasetInfo[]> {
    const res = (await this.request('/api/datasets', signal))!;
    return this.readJson<BridgeDatasetInfo[]>(res, signal);
  }

  async getMetadata(datasetId: string, signal?: AbortSignal): Promise<SlideMetadata> {
    const res = (await this.request(
      `/api/datasets/${encodeURIComponent(datasetId)}/metadata`,
      signal
    ))!;
    return this.readJson<SlideMetadata>(res, signal);
  }

  async getTile(datasetId: string, req: TileRequest, signal?: AbortSignal): Promise<DecodedTile> {
    const params = new URLSearchParams({
      level: String(req.level),
      col: String(req.col),
      row: String(req.row),
      channel: String(req.channel ?? 0),
      z: String(req.z ?? 0),
      t: String(req.t ?? 0),
    });
    const res = (await this.request(
      `/api/datasets/${encodeURIComponent(datasetId)}/tile?${params.toString()}`,
      signal
    ))!;
    return this.decodeTileResponse(res, signal);
  }

  async getThumbnail(
    datasetId: string,
    maxDim = 512,
    signal?: AbortSignal
  ): Promise<DecodedTile | ImageBitmap | null> {
    const params = new URLSearchParams({ max_dim: String(maxDim) });
    const res = await this.request(
      `/api/datasets/${encodeURIComponent(datasetId)}/thumbnail?${params.toString()}`,
      signal,
      true
    );
    if (res === null) {
      return null;
    }
    const contentType = (res.headers.get('Content-Type') ?? '').toLowerCase();
    if (contentType.startsWith('image/')) {
      return this.readImageBitmap(res, signal);
    }
    return this.decodeTileResponse(res, signal);
  }

  async getAssociatedImage(
    datasetId: string,
    name: string,
    signal?: AbortSignal
  ): Promise<ImageBitmap | null> {
    const res = await this.request(
      `/api/datasets/${encodeURIComponent(datasetId)}/associated/${encodeURIComponent(name)}`,
      signal,
      true
    );
    if (res === null) {
      return null;
    }
    const contentType = (res.headers.get('Content-Type') ?? '').toLowerCase();
    if (contentType.startsWith('image/')) {
      return this.readImageBitmap(res, signal);
    }
    const tile = await this.decodeTileResponse(res, signal);
    if (tile.data instanceof ImageBitmap) {
      return tile.data;
    }
    return rawTileToRgbaBitmap(tile);
  }

  async sampleChannelHistogram(
    datasetId: string,
    channel: number,
    z = 0,
    signal?: AbortSignal
  ): Promise<ChannelHistogram> {
    const params = new URLSearchParams({
      channel: String(channel),
      z: String(z),
    });
    const res = (await this.request(
      `/api/datasets/${encodeURIComponent(datasetId)}/histogram?${params.toString()}`,
      signal
    ))!;
    const json = await this.readJson<RawHistogramResponse>(res, signal);
    return {
      bins: new Uint32Array(json.bins),
      min: json.min,
      max: json.max,
      p01: json.p01,
      p998: json.p998,
    };
  }

  async getSpatialSummary(datasetId: string, signal?: AbortSignal): Promise<SpatialSummary> {
    const res = (await this.request(
      `/api/datasets/${encodeURIComponent(datasetId)}/spatial/summary`,
      signal
    ))!;
    return this.readJson<SpatialSummary>(res, signal);
  }

  async getSpatialTranscripts(
    datasetId: string,
    query: SpatialTranscriptsQuery,
    signal?: AbortSignal
  ): Promise<DecodedTranscripts> {
    const params = new URLSearchParams({
      xmin: String(query.xmin),
      ymin: String(query.ymin),
      xmax: String(query.xmax),
      ymax: String(query.ymax),
    });
    if (query.genes && query.genes.length > 0) {
      params.set('genes', query.genes.join(','));
    }
    if (query.minQv !== undefined) {
      params.set('min_qv', String(query.minQv));
    }
    if (query.maxPoints !== undefined) {
      params.set('max_points', String(query.maxPoints));
    }
    const res = (await this.request(
      `/api/datasets/${encodeURIComponent(datasetId)}/spatial/transcripts?${params.toString()}`,
      signal
    ))!;
    return decodeTranscriptsBinary(await this.readArrayBuffer(res, signal));
  }

  async getSpatialBoundaries(
    datasetId: string,
    query: SpatialBoundariesQuery,
    signal?: AbortSignal
  ): Promise<DecodedBoundaries> {
    const params = new URLSearchParams({
      kind: query.kind,
      xmin: String(query.xmin),
      ymin: String(query.ymin),
      xmax: String(query.xmax),
      ymax: String(query.ymax),
    });
    if (query.maxCells !== undefined) {
      params.set('max_cells', String(query.maxCells));
    }
    const res = (await this.request(
      `/api/datasets/${encodeURIComponent(datasetId)}/spatial/boundaries?${params.toString()}`,
      signal
    ))!;
    return decodeBoundariesBinary(await this.readArrayBuffer(res, signal));
  }

  async getSpatialSpots(
    datasetId: string,
    query: SpatialSpotsQuery,
    signal?: AbortSignal
  ): Promise<DecodedSpots> {
    const params = new URLSearchParams({
      xmin: String(query.xmin),
      ymin: String(query.ymin),
      xmax: String(query.xmax),
      ymax: String(query.ymax),
    });
    if (query.inTissueOnly !== undefined) {
      params.set('in_tissue_only', String(query.inTissueOnly));
    }
    if (query.binResolution !== undefined) {
      params.set('bin_resolution', query.binResolution);
    }
    if (query.maxSpots !== undefined) {
      params.set('max_spots', String(query.maxSpots));
    }
    const res = (await this.request(
      `/api/datasets/${encodeURIComponent(datasetId)}/spatial/spots?${params.toString()}`,
      signal
    ))!;
    return decodeSpotsBinary(await this.readArrayBuffer(res, signal));
  }

  async pickSpatial(
    datasetId: string,
    x: number,
    y: number,
    radiusPx?: number,
    binResolution?: string,
    signal?: AbortSignal
  ): Promise<SpatialPickResult> {
    const params = new URLSearchParams({
      x: String(x),
      y: String(y),
    });
    if (radiusPx !== undefined) {
      params.set('radius_px', String(radiusPx));
    }
    if (binResolution !== undefined) {
      params.set('bin_resolution', binResolution);
    }
    const res = (await this.request(
      `/api/datasets/${encodeURIComponent(datasetId)}/spatial/pick?${params.toString()}`,
      signal
    ))!;
    return this.readJson<SpatialPickResult>(res, signal);
  }

  private async request(
    path: string,
    signal?: AbortSignal,
    allowNotFound = false
  ): Promise<Response | null> {
    if (signal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Bridge request aborted.');
    }

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.token}`,
        },
        signal,
      });
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw new SlideLoadError('ABORTED', 'Bridge request aborted.', { cause: err });
      }
      if (err instanceof SlideLoadError) {
        throw err;
      }
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Bridge request failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }

    if (res.status === 401) {
      throw new SlideLoadError(
        'DECODE_FAILED',
        'Bridge authentication failed — check your session token.'
      );
    }
    if (res.status === 404 && allowNotFound) {
      return null;
    }
    if (!res.ok) {
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Bridge returned HTTP ${res.status} for ${path}.`
      );
    }
    return res;
  }

  private async readArrayBuffer(res: Response, signal?: AbortSignal): Promise<ArrayBuffer> {
    try {
      return await res.arrayBuffer();
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw new SlideLoadError('ABORTED', 'Bridge request aborted.', { cause: err });
      }
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Failed reading bridge binary response: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
  }

  private async readJson<T>(res: Response, signal?: AbortSignal): Promise<T> {
    try {
      return (await res.json()) as T;
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw new SlideLoadError('ABORTED', 'Bridge request aborted.', { cause: err });
      }
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Failed parsing bridge JSON response: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
  }

  private async readImageBitmap(res: Response, signal?: AbortSignal): Promise<ImageBitmap> {
    try {
      const blob = await res.blob();
      return await decodeImageBitmapFromBlob(blob);
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw new SlideLoadError('ABORTED', 'Bridge request aborted.', { cause: err });
      }
      if (err instanceof SlideLoadError) {
        throw err;
      }
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Failed decoding bridge image response: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
  }

  private async decodeTileResponse(res: Response, signal?: AbortSignal): Promise<DecodedTile> {
    const contentType = (res.headers.get('Content-Type') ?? '').toLowerCase();
    if (contentType.startsWith('image/')) {
      const bitmap = await this.readImageBitmap(res, signal);
      return {
        width: bitmap.width,
        height: bitmap.height,
        channels: 4,
        dtype: 'uint8',
        data: bitmap,
        byteLength: bitmap.width * bitmap.height * 4,
      };
    }

    if (contentType.startsWith('application/octet-stream')) {
      const width = parsePositiveIntHeader(res.headers, 'X-Tile-Width');
      const height = parsePositiveIntHeader(res.headers, 'X-Tile-Height');
      const channels = parseChannelsHeader(res.headers);
      const dtype = parseDtypeHeader(res.headers);
      const buffer = await this.readArrayBuffer(res, signal);
      const data = wrapTileTypedArray(buffer, width, height, channels, dtype);
      return {
        width,
        height,
        channels,
        dtype,
        data,
        byteLength: buffer.byteLength,
      };
    }

    throw new SlideLoadError(
      'DECODE_FAILED',
      `Unsupported bridge tile Content-Type: "${contentType || 'missing'}".`
    );
  }
}
