import { SlideLoadError } from './errors';
import {
  DEFAULT_CPU_CACHE_BYTES,
  type DecodedTile,
  type TileCacheLike,
  type TileRequest,
} from './types';

export interface TileCacheOptions {
  maxBytes?: number;
  maxEntries?: number;
}

interface CacheEntry {
  tile: DecodedTile;
  slideId: string | undefined;
  byteLength: number;
}

interface InFlightEntry {
  key: string;
  slideId: string;
  controller: AbortController;
  stale: boolean;
  settled: boolean;
  waiters: number;
  promise: Promise<DecodedTile>;
  rejectStale: (err: SlideLoadError) => void;
}

const DEFAULT_MAX_ENTRIES = 4096;

export function makeTileKey(slideId: string, req: TileRequest): string {
  return JSON.stringify([
    slideId,
    req.level,
    req.col,
    req.row,
    req.channel ?? -1,
    req.z ?? 0,
    req.t ?? 0,
  ]);
}

function extractSlideIdFromKey(key: string): string | undefined {
  if (!key.startsWith('[')) return undefined;
  try {
    const parsed: unknown = JSON.parse(key);
    if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
      return parsed[0];
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export class TileCache implements TileCacheLike {
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private currentBytes = 0;

  constructor(options?: TileCacheOptions) {
    this.maxBytes = options?.maxBytes ?? DEFAULT_CPU_CACHE_BYTES;
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  get(key: string): DecodedTile | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Promote to most-recently-used position.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.tile;
  }

  set(key: string, tile: DecodedTile): void {
    this.setWithSlide(key, extractSlideIdFromKey(key), tile);
  }

  async getOrFetch(
    slideId: string,
    req: TileRequest,
    fetcher: (signal: AbortSignal) => Promise<DecodedTile>,
    externalSignal?: AbortSignal
  ): Promise<DecodedTile> {
    if (externalSignal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Tile request was aborted.');
    }

    const key = makeTileKey(slideId, req);
    const cached = this.get(key);
    if (cached !== undefined) {
      return cached;
    }

    let entry = this.inFlight.get(key);
    if (!entry) {
      const controller = new AbortController();
      let rejectStale!: (err: SlideLoadError) => void;
      let resolvePromise!: (tile: DecodedTile) => void;
      let rejectPromise!: (err: unknown) => void;

      const promise = new Promise<DecodedTile>((resolve, reject) => {
        resolvePromise = resolve;
        rejectPromise = reject;
        rejectStale = (err) => reject(err);
      });

      const created: InFlightEntry = {
        key,
        slideId,
        controller,
        stale: false,
        settled: false,
        waiters: 0,
        promise,
        rejectStale,
      };
      this.inFlight.set(key, created);
      entry = created;

      try {
        const fetchPromise = fetcher(controller.signal);
        fetchPromise.then(
          (tile) => {
            // Never insert late tiles from aborted/stale requests into the cache.
            if (created.stale || created.settled) return;
            created.settled = true;
            if (this.inFlight.get(key) === created) {
              this.inFlight.delete(key);
            }
            this.setWithSlide(key, slideId, tile);
            resolvePromise(tile);
          },
          (err) => {
            if (created.stale || created.settled) return;
            created.settled = true;
            if (this.inFlight.get(key) === created) {
              this.inFlight.delete(key);
            }
            rejectPromise(err);
          }
        );
      } catch (err) {
        created.settled = true;
        if (this.inFlight.get(key) === created) {
          this.inFlight.delete(key);
        }
        rejectPromise(err);
      }
    }

    entry.waiters++;

    if (!externalSignal) {
      return entry.promise.finally(() => {
        entry.waiters--;
      });
    }

    return new Promise<DecodedTile>((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        externalSignal.removeEventListener('abort', onAbort);
      };
      const finish = () => {
        if (done) return;
        done = true;
        cleanup();
        entry.waiters--;
      };
      const onAbort = () => {
        finish();
        if (entry.waiters <= 0 && !entry.settled && !entry.stale) {
          this.abortInFlight(entry, 'Tile request was aborted.');
        }
        reject(new SlideLoadError('ABORTED', 'Tile request was aborted.'));
      };

      externalSignal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (tile) => {
          finish();
          resolve(tile);
        },
        (err) => {
          finish();
          reject(err);
        }
      );
    });
  }

  abortForSlide(slideId: string): void {
    for (const entry of Array.from(this.inFlight.values())) {
      if (entry.slideId === slideId) {
        this.abortInFlight(entry, `Tile request aborted for slide "${slideId}".`);
      }
    }
  }

  evictForSlide(slideId: string): void {
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.slideId === slideId) {
        this.entries.delete(key);
        this.currentBytes -= entry.byteLength;
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }

  getStats(): { bytes: number; entries: number; activeRequests: number } {
    return {
      bytes: this.currentBytes,
      entries: this.entries.size,
      activeRequests: this.inFlight.size,
    };
  }

  private setWithSlide(key: string, slideId: string | undefined, tile: DecodedTile): void {
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.currentBytes -= existing.byteLength;
    }

    const byteLength = Math.max(0, tile.byteLength);
    if (byteLength > this.maxBytes || this.maxEntries <= 0) {
      return;
    }

    this.entries.set(key, { tile, slideId, byteLength });
    this.currentBytes += byteLength;

    while (this.currentBytes > this.maxBytes || this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.currentBytes -= oldest.byteLength;
      }
    }
  }

  private abortInFlight(entry: InFlightEntry, message: string): void {
    if (entry.stale) return;
    entry.stale = true;
    if (this.inFlight.get(entry.key) === entry) {
      this.inFlight.delete(entry.key);
    }
    entry.controller.abort();
    entry.rejectStale(new SlideLoadError('ABORTED', message));
  }
}
