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

async function decompressGzipFallback(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'function') {
    const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    copy.set(bytes);
    const stream = new Response(copy).body!.pipeThrough(new DecompressionStream('gzip'));
    const out = await new Response(stream).arrayBuffer();
    return new Uint8Array(out);
  }
  throw new Error('No gzip decompressor available in this environment.');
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

let codecsRegistered = false;

/**
 * Registers offline-capable Zstd (`fzstd`), Blosc (`numcodecs`), and Gzip
 * (`numcodecs` with `DecompressionStream` fallback) codecs with `zarrita`'s
 * codec registry. Safe to call repeatedly.
 */
export function registerZarrCodecs(): void {
  if (codecsRegistered) {
    return;
  }
  codecsRegistered = true;

  const zstdLoader = async () => createZstdCodecEntry();

  const bloscLoader = async () => {
    const { Blosc } = await import('numcodecs');
    return {
      kind: 'bytes_to_bytes' as const,
      fromConfig: (config: unknown) => {
        const instance = Blosc.fromConfig(
          (config ?? {}) as Parameters<typeof Blosc.fromConfig>[0]
        );
        return {
          kind: 'bytes_to_bytes' as const,
          encode: (data: Uint8Array) => instance.encode(data),
          decode: (data: Uint8Array) => instance.decode(data),
        };
      },
    };
  };

  const gzipLoader = async () => {
    try {
      const { GZip } = await import('numcodecs');
      return {
        kind: 'bytes_to_bytes' as const,
        fromConfig: (config: unknown) => {
          const cfg = (config ?? {}) as Record<string, unknown>;
          const instance = GZip.fromConfig({
            id: typeof cfg.id === 'string' ? cfg.id : 'gzip',
            level: typeof cfg.level === 'number' ? cfg.level : 1,
          });
          return {
            kind: 'bytes_to_bytes' as const,
            encode: (data: Uint8Array) => instance.encode(data),
            decode: (data: Uint8Array) => instance.decode(data),
          };
        },
      };
    } catch {
      return {
        kind: 'bytes_to_bytes' as const,
        fromConfig: () => ({
          kind: 'bytes_to_bytes' as const,
          encode: () => {
            throw new Error('Gzip encoding is not supported by SlideDrop.');
          },
          decode: (bytes: Uint8Array) => decompressGzipFallback(bytes),
        }),
      };
    }
  };

  zarr.registry.set('zstd', zstdLoader);
  zarr.registry.set('numcodecs.zstd', zstdLoader);
  zarr.registry.set('blosc', bloscLoader);
  zarr.registry.set('numcodecs.blosc', bloscLoader);
  zarr.registry.set('gzip', gzipLoader);
  zarr.registry.set('numcodecs.gzip', gzipLoader);
}
