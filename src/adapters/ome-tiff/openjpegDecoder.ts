import { addDecoder, BaseDecoder, type ImageFileDirectory } from 'geotiff';

export const JP2K_TIFF_COMPRESSIONS = [33003, 33005, 34712] as const;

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

const workers: Worker[] = [];
const pending = new Map<number, PendingDecode>();

function getAppBaseUrl(): string {
  if (currentBaseUrl) return currentBaseUrl;
  if (typeof document !== 'undefined' && document.baseURI) {
    return new URL('.', document.baseURI).href;
  }
  if (typeof location !== 'undefined' && location.href) {
    return new URL('.', location.href).href;
  }
  return './';
}

function getPoolSize(): number {
  const hc = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 2;
  return Math.min(4, Math.max(1, hc || 2));
}

function ensureWorker(): { worker: Worker; workerIndex: number } {
  const poolSize = getPoolSize();
  if (workers.length < poolSize) {
    const workerIndex = workers.length;
    const worker = new Worker(new URL('./openjpeg.worker.ts', import.meta.url), {
      type: 'module',
    });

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
      const error = new Error(event.message || 'OpenJPEG worker error');
      for (const [id, entry] of pending) {
        if (entry.workerIndex === workerIndex) {
          pending.delete(id);
          entry.reject(error);
        }
      }
    };

    worker.onmessageerror = () => {
      const error = new Error('OpenJPEG worker message deserialization failed');
      for (const [id, entry] of pending) {
        if (entry.workerIndex === workerIndex) {
          pending.delete(id);
          entry.reject(error);
        }
      }
    };

    workers.push(worker);
    return { worker, workerIndex };
  }

  const workerIndex = nextWorkerIdx % workers.length;
  nextWorkerIdx = (nextWorkerIdx + 1) % workers.length;
  return { worker: workers[workerIndex], workerIndex };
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
        baseUrl: getAppBaseUrl(),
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
}
