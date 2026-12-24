import { addDecoder, BaseDecoder, type ImageFileDirectory } from 'geotiff';
import { decompress as fzstdDecompress } from 'fzstd';

export const JP2K_TIFF_COMPRESSIONS = [33003, 33005, 34712] as const;
export const ZSTD_TIFF_COMPRESSION = 50000;

interface PendingDecode {
  resolve: (buffer: ArrayBuffer) => void;
  reject: (err: Error) => void;
  workerIndex: number;
}

interface WorkerDecodeSuccess {
  id: number;
  ok: true;
  buffer: ArrayBuffer;
  width: number;
  height: number;
  componentCount: number;
  bitsPerSample: number;
}

interface WorkerDecodeError {
  id: number;
  ok: false;
  error: string;
}

type WorkerDecodeResponse = WorkerDecodeSuccess | WorkerDecodeError;

let registered = false;
let currentBaseUrl: string | undefined;
let nextRequestId = 1;
let nextWorkerIdx = 0;

const workers: Array<Worker | null> = [];
const pending = new Map<number, PendingDecode>();

function getAppBaseUrl(): string {
  const originBase =
    typeof document !== 'undefined' && document.baseURI
      ? new URL('.', document.baseURI).href
      : typeof location !== 'undefined' && location.href
        ? new URL('.', location.href).href
        : 'http://localhost/';
  if (!currentBaseUrl) return originBase;
  const resolved = new URL(currentBaseUrl, originBase).href;
  return resolved.endsWith('/') ? resolved : `${resolved}/`;
}

function getPoolSize(): number {
  const hc = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 2;
  return Math.min(4, Math.max(1, hc || 2));
}

function evictWorker(workerIndex: number, failedWorker: Worker, error: Error): void {
  if (workers[workerIndex] === failedWorker) {
    workers[workerIndex] = null;
    try {
      failedWorker.terminate();
    } catch {
      // Ignore termination errors on already-dead workers.
    }
  }
  for (const [id, entry] of pending) {
    if (entry.workerIndex === workerIndex) {
      pending.delete(id);
      entry.reject(error);
    }
  }
}

function spawnWorkerAt(workerIndex: number): Worker {
  const workerUrl = new URL('assets/wasm/openjpeg-worker.js', getAppBaseUrl()).href;
  // Classic same-origin worker (no { type: 'module' }) so importScripts('./openjpegwasm_decode.js')
  // works strictly under script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:.
  const worker = new Worker(workerUrl);

  worker.onmessage = (event: MessageEvent<WorkerDecodeResponse>) => {
    const msg = event.data;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) {
      entry.resolve(msg.buffer);
    } else {
      entry.reject(new Error(`OpenJPEG decode failed: ${msg.error}`));
    }
  };

  worker.onerror = (event) => {
    evictWorker(workerIndex, worker, new Error(event.message || 'OpenJPEG worker error'));
  };

  worker.onmessageerror = () => {
    evictWorker(
      workerIndex,
      worker,
      new Error('OpenJPEG worker message deserialization failed')
    );
  };

  workers[workerIndex] = worker;
  return worker;
}

function ensureWorker(): { worker: Worker; workerIndex: number } {
  const poolSize = getPoolSize();
  const emptySlot = workers.indexOf(null);
  if (emptySlot !== -1) {
    return { worker: spawnWorkerAt(emptySlot), workerIndex: emptySlot };
  }

  if (workers.length < poolSize) {
    const workerIndex = workers.length;
    return { worker: spawnWorkerAt(workerIndex), workerIndex };
  }

  const workerIndex = nextWorkerIdx % workers.length;
  nextWorkerIdx = (nextWorkerIdx + 1) % workers.length;
  const existing = workers[workerIndex];
  if (existing) {
    return { worker: existing, workerIndex };
  }
  return { worker: spawnWorkerAt(workerIndex), workerIndex };
}

function decodeInWorkerPool(encoded: ArrayBufferLike): Promise<ArrayBuffer> {
  if (typeof Worker === 'undefined') {
    return Promise.reject(
      new Error('OpenJPEG Web Worker decoding is unavailable in this environment.')
    );
  }

  const id = nextRequestId++;
  const { worker, workerIndex } = ensureWorker();

  // Copy input into a standalone transferable ArrayBuffer so caller buffers stay intact.
  const copy = new Uint8Array(encoded.byteLength);
  copy.set(new Uint8Array(encoded));

  return new Promise<ArrayBuffer>((resolve, reject) => {
    pending.set(id, { resolve, reject, workerIndex });
    worker.postMessage(
      {
        id,
        type: 'decode',
        buffer: copy.buffer,
      },
      [copy.buffer]
    );
  });
}

class OpenJpegDecoder extends BaseDecoder {
  override decodeBlock(buffer: ArrayBufferLike): Promise<ArrayBufferLike> {
    return decodeInWorkerPool(buffer);
  }
}

class FzstdDecoder extends BaseDecoder {
  override decodeBlock(buffer: ArrayBufferLike): ArrayBufferLike {
    const out = fzstdDecompress(new Uint8Array(buffer));
    if (
      out.buffer instanceof ArrayBuffer &&
      out.byteOffset === 0 &&
      out.byteLength === out.buffer.byteLength
    ) {
      return out.buffer;
    }
    return out.slice().buffer;
  }
}

async function jp2kDecoderParameters(fileDirectory: ImageFileDirectory) {
  const isTiled = !fileDirectory.hasTag('StripOffsets');
  return {
    tileWidth: isTiled
      ? Number(await fileDirectory.loadValue('TileWidth'))
      : Number(await fileDirectory.loadValue('ImageWidth')),
    tileHeight: isTiled
      ? Number(await fileDirectory.loadValue('TileLength'))
      : Number(
          (await fileDirectory.loadValue('RowsPerStrip')) ||
            (await fileDirectory.loadValue('ImageLength'))
        ),
    planarConfiguration: Number(await fileDirectory.loadValue('PlanarConfiguration')) || 1,
    bitsPerSample: (await fileDirectory.loadValue('BitsPerSample')) ?? 8,
    predictor: 1,
    samplesPerPixel: Number(await fileDirectory.loadValue('SamplesPerPixel')) || 1,
  };
}

export function registerOpenJpegDecoders(baseUrl?: string): void {
  if (baseUrl !== undefined) {
    currentBaseUrl = baseUrl;
  }
  if (registered) return;
  registered = true;

  addDecoder(
    [...JP2K_TIFF_COMPRESSIONS],
    async () => OpenJpegDecoder,
    jp2kDecoderParameters,
    false
  );
  // Override geotiff's built-in zstddec WASM decoder (which fetches a data: URL
  // blocked by connect-src 'self') with pure-JS fzstd on the caller thread so
  // geotiff's Pool worker never falls back to zstddec.
  addDecoder(ZSTD_TIFF_COMPRESSION, async () => FzstdDecoder, undefined, false);
}
