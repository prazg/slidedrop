import { decompress as zstdDecompress } from 'fzstd';
import * as zarr from 'zarrita';
import { normalizePath } from '../../core/vfs';
import type { VirtualDirectory } from '../../core/types';

/**
 * Zarrita `AsyncReadable` store backed by a local `VirtualDirectory`.
 * Only reads requested file byte ranges via `VirtualFile.slice()`.
 */
export class LocalZarrStore {
  private readonly directory: VirtualDirectory;
  private readonly prefix: string;

  constructor(directory: VirtualDirectory, subPrefix = '') {
    this.directory = directory;
    this.prefix = normalizePath(subPrefix);
  }

  async get(key: `/${string}`): Promise<Uint8Array | undefined> {
    const normalizedKey = normalizePath(key);
    const relPath = this.prefix
      ? normalizedKey
        ? `${this.prefix}/${normalizedKey}`
        : this.prefix
      : normalizedKey;

    if (!relPath) {
      return undefined;
    }

    const vf = await this.directory.getFileByRelativePath(relPath);
    if (!vf) {
      return undefined;
    }

    const buffer = await vf.slice(0, vf.size);
    return new Uint8Array(buffer);
  }
}

interface CodecLike {
  kind: 'bytes_to_bytes';
  encode(data: Uint8Array): Uint8Array | Promise<Uint8Array>;
  decode(data: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

interface CodecEntryLike {
  kind: 'bytes_to_bytes';
  fromConfig(config: unknown, meta: unknown): CodecLike;
}

async function decompressGzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('DecompressionStream is not available to decode gzip Zarr chunks.');
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const stream = new Response(copy).body!.pipeThrough(new DecompressionStream('gzip'));
  const out = await new Response(stream).arrayBuffer();
  return new Uint8Array(out);
}

function createZstdCodecEntry(): CodecEntryLike {
  return {
    kind: 'bytes_to_bytes',
    fromConfig: () => ({
      kind: 'bytes_to_bytes',
      encode: () => {
        throw new Error('Zstd encoding is not supported by SlideDrop.');
      },
      decode: (bytes: Uint8Array): Uint8Array => {
        return zstdDecompress(bytes);
      },
    }),
  };
}

function createGzipCodecEntry(): CodecEntryLike {
  return {
    kind: 'bytes_to_bytes',
    fromConfig: () => ({
      kind: 'bytes_to_bytes',
      encode: () => {
        throw new Error('Gzip encoding is not supported by SlideDrop.');
      },
      decode: (bytes: Uint8Array): Promise<Uint8Array> => decompressGzip(bytes),
    }),
  };
}

let codecsRegistered = false;

/**
 * Registers offline-capable Zstd (`fzstd`), targeted Blosc (`numcodecs/blosc`),
 * and native `DecompressionStream` Gzip codecs with `zarrita`'s codec registry.
 * Avoids importing the full `numcodecs` barrel. Safe to call repeatedly.
 */
export function registerZarrCodecs(): void {
  if (codecsRegistered) {
    return;
  }
  codecsRegistered = true;

  const zstdLoader = async () => createZstdCodecEntry();

  const bloscLoader = async () => {
    const mod = await import('numcodecs/blosc');
    const Blosc = mod.default;
    return {
      kind: 'bytes_to_bytes' as const,
      fromConfig: (config: unknown) => {
        const cfg = (config ?? {}) as Record<string, unknown>;
        const instance = Blosc.fromConfig({
          id: typeof cfg.id === 'string' ? cfg.id : 'blosc',
          blocksize: typeof cfg.blocksize === 'number' ? cfg.blocksize : undefined,
          clevel: typeof cfg.clevel === 'number' ? cfg.clevel : undefined,
          cname: typeof cfg.cname === 'string' ? cfg.cname : undefined,
          shuffle: typeof cfg.shuffle === 'number' ? cfg.shuffle : undefined,
        });
        return {
          kind: 'bytes_to_bytes' as const,
          encode: (data: Uint8Array) => instance.encode(data),
          decode: (data: Uint8Array) => instance.decode(data),
        };
      },
    };
  };

  const gzipLoader = async () => createGzipCodecEntry();

  zarr.registry.set('zstd', zstdLoader);
  zarr.registry.set('numcodecs.zstd', zstdLoader);
  zarr.registry.set('blosc', bloscLoader);
  zarr.registry.set('numcodecs.blosc', bloscLoader);
  zarr.registry.set('gzip', gzipLoader);
  zarr.registry.set('numcodecs.gzip', gzipLoader);
}
