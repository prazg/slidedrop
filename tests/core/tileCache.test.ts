import { describe, expect, it, vi } from 'vitest';
import { SlideLoadError } from '../../src/core/errors';
import { SlideSourceRegistry } from '../../src/core/registry';
import { TileCache, makeTileKey } from '../../src/core/tileCache';
import type {
  DatasetEntry,
  DecodedTile,
  SlideSource,
  SlideSourceAdapter,
} from '../../src/core/types';

function makeTile(byteLength: number, fill = 1): DecodedTile {
  const data = new Uint8Array(byteLength);
  data.fill(fill);
  return {
    width: 1,
    height: Math.max(1, byteLength),
    channels: 1,
    dtype: 'uint8',
    data,
    byteLength,
  };
}

function makeFakeEntry(label = 'slide.ome.tif'): DatasetEntry {
  return {
    id: `single-slide:${label}`,
    label,
    kind: 'single-slide',
    files: [],
    priority: 50,
  };
}

function makeFakeSource(id: string, engine: SlideSource['engine']): SlideSource {
  return {
    id,
    engine,
    metadata: {
      name: id,
      formatLabel: engine,
      width: 100,
      height: 100,
      levels: [],
      renderMode: 'brightfield',
      dtype: 'uint8',
      channels: [],
      sizeZ: 1,
      sizeT: 1,
      associatedImages: [],
      properties: {},
    },
    getTile: async () => makeTile(1),
    getThumbnail: async () => null,
    close: async () => {},
  };
}

describe('SlideSourceRegistry', () => {
  it('orders adapters by descending priority and falls back on FALLBACK_TO_OPENSLIDE', async () => {
    const registry = new SlideSourceRegistry();
    const calls: string[] = [];

    const openSlideAdapter: SlideSourceAdapter = {
      engine: 'openslide-wasm',
      priority: 50,
      canOpen: vi.fn(async () => true),
      open: vi.fn(async (entry) => {
        calls.push('openslide');
        return makeFakeSource(entry.id, 'openslide-wasm');
      }),
    };

    const tiffAdapter: SlideSourceAdapter = {
      engine: 'ome-tiff',
      priority: 100,
      canOpen: vi.fn(async () => true),
      open: vi.fn(async () => {
        calls.push('ome-tiff');
        throw new SlideLoadError('FALLBACK_TO_OPENSLIDE', 'Handing off to OpenSlide');
      }),
    };

    const ignoredAdapter: SlideSourceAdapter = {
      engine: 'dicom-wsi',
      priority: 80,
      canOpen: vi.fn(async () => false),
      open: vi.fn(async (entry) => makeFakeSource(entry.id, 'dicom-wsi')),
    };

    registry.register(openSlideAdapter);
    registry.register(ignoredAdapter);
    registry.register(tiffAdapter);

    expect(registry.listAdapters().map((a) => a.engine)).toEqual([
      'ome-tiff',
      'dicom-wsi',
      'openslide-wasm',
    ]);

    const source = await registry.open(makeFakeEntry('weird.svs'));
    expect(source.engine).toBe('openslide-wasm');
    expect(calls).toEqual(['ome-tiff', 'openslide']);
    expect(ignoredAdapter.open).not.toHaveBeenCalled();
  });

  it('re-throws non-fallback SlideLoadError immediately', async () => {
    const registry = new SlideSourceRegistry();
    const fallback: SlideSourceAdapter = {
      engine: 'openslide-wasm',
      priority: 10,
      canOpen: vi.fn(async () => true),
      open: vi.fn(async (entry) => makeFakeSource(entry.id, 'openslide-wasm')),
    };
    const primary: SlideSourceAdapter = {
      engine: 'ome-tiff',
      priority: 100,
      canOpen: vi.fn(async () => true),
      open: vi.fn(async () => {
        throw new SlideLoadError('CORRUPT_HEADER', 'Bad TIFF header');
      }),
    };

    registry.register(fallback);
    registry.register(primary);

    await expect(registry.open(makeFakeEntry())).rejects.toMatchObject({
      code: 'CORRUPT_HEADER',
    });
    expect(fallback.open).not.toHaveBeenCalled();
  });

  it('throws UNSUPPORTED_FORMAT when no adapter can open the dataset', async () => {
    const registry = new SlideSourceRegistry();
    await expect(registry.open(makeFakeEntry('mystery.bin'))).rejects.toMatchObject({
      code: 'UNSUPPORTED_FORMAT',
    });
  });
});

describe('makeTileKey', () => {
  it('distinguishes slideId, level, col, row, channel, z, and t with defaults', () => {
    const k1 = makeTileKey('s1', { level: 0, col: 1, row: 2 });
    const k2 = makeTileKey('s1', { level: 0, col: 1, row: 2, channel: -1, z: 0, t: 0 });
    const k3 = makeTileKey('s1', { level: 0, col: 1, row: 2, channel: 0, z: 0, t: 0 });
    const k4 = makeTileKey('s1', { level: 0, col: 1, row: 2, channel: 0, z: 1, t: 0 });
    const k5 = makeTileKey('s1', { level: 0, col: 1, row: 2, channel: 0, z: 0, t: 1 });
    const k6 = makeTileKey('s2', { level: 0, col: 1, row: 2 });

    expect(k1).toBe(k2);
    expect(new Set([k1, k3, k4, k5, k6]).size).toBe(5);
  });
});

describe('TileCache', () => {
  it('enforces bounded LRU eviction by maxBytes and maxEntries, promoting on get()', () => {
    const cache = new TileCache({ maxBytes: 100, maxEntries: 3 });

    cache.set('k1', makeTile(40, 1));
    cache.set('k2', makeTile(40, 2));
    // Promote k1 to MRU so k2 is oldest
    expect(cache.get('k1')?.byteLength).toBe(40);

    // Adding k3 (40 bytes) -> total 120 > 100, must evict k2 (LRU)
    cache.set('k3', makeTile(40, 3));
    expect(cache.get('k2')).toBeUndefined();
    expect(cache.get('k1')).toBeDefined();
    expect(cache.get('k3')).toBeDefined();
    expect(cache.getStats().bytes).toBe(80);
    expect(cache.getStats().entries).toBe(2);

    // Adding a single oversized tile (> maxBytes) does not store it
    cache.set('huge', makeTile(150, 9));
    expect(cache.get('huge')).toBeUndefined();
    expect(cache.getStats().bytes).toBe(80);
    expect(cache.getStats().entries).toBe(2);

    // Enforces maxEntries even when bytes fit
    cache.clear();
    cache.set('a', makeTile(10));
    cache.set('b', makeTile(10));
    cache.set('c', makeTile(10));
    cache.set('d', makeTile(10));
    expect(cache.get('a')).toBeUndefined();
    expect(cache.getStats().entries).toBe(3);
    expect(cache.getStats().bytes).toBe(30);
  });

  it('deduplicates concurrent getOrFetch requests for the same tile key', async () => {
    const cache = new TileCache();
    let resolveFetch!: (tile: DecodedTile) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<DecodedTile>((resolve) => {
          resolveFetch = resolve;
        })
    );

    const req = { level: 1, col: 2, row: 3, channel: 0 };
    const p1 = cache.getOrFetch('slideA', req, fetcher);
    const p2 = cache.getOrFetch('slideA', req, fetcher);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cache.getStats().activeRequests).toBe(1);

    const tile = makeTile(64, 7);
    resolveFetch(tile);

    const [t1, t2] = await Promise.all([p1, p2]);
    expect(t1).toBe(tile);
    expect(t2).toBe(tile);
    expect(cache.getStats().activeRequests).toBe(0);
    expect(cache.getStats().bytes).toBe(64);
  });

  it('rejects aborted requests and never caches late stale tiles after abortForSlide (Review Focus #5)', async () => {
    const cache = new TileCache();
    let capturedSignal!: AbortSignal;
    let resolveLate!: (tile: DecodedTile) => void;

    const fetcher = vi.fn((signal: AbortSignal) => {
      capturedSignal = signal;
      return new Promise<DecodedTile>((resolve) => {
        resolveLate = resolve;
      });
    });

    const req = { level: 0, col: 0, row: 0, channel: 2 };
    const pending = cache.getOrFetch('slideX', req, fetcher);

    cache.abortForSlide('slideX');
    expect(capturedSignal.aborted).toBe(true);
    expect(cache.getStats().activeRequests).toBe(0);

    await expect(pending).rejects.toMatchObject({
      name: 'SlideLoadError',
      code: 'ABORTED',
    });

    // Fetcher ignores abort signal and resolves late with a stale tile
    resolveLate(makeTile(128, 42));
    await Promise.resolve();
    await Promise.resolve();

    expect(cache.get(makeTileKey('slideX', req))).toBeUndefined();
    expect(cache.getStats().entries).toBe(0);
    expect(cache.getStats().bytes).toBe(0);
  });

  it('evicts cached entries only for the specified slideId and handles externalSignal cancel', async () => {
    const cache = new TileCache();
    const keyA = makeTileKey('slideA', { level: 0, col: 0, row: 0 });
    const keyB = makeTileKey('slideB', { level: 0, col: 0, row: 0 });

    await cache.getOrFetch('slideA', { level: 0, col: 0, row: 0 }, async () => makeTile(32, 1));
    await cache.getOrFetch('slideB', { level: 0, col: 0, row: 0 }, async () => makeTile(32, 2));

    cache.evictForSlide('slideA');
    expect(cache.get(keyA)).toBeUndefined();
    expect(cache.get(keyB)).toBeDefined();
    expect(cache.getStats().bytes).toBe(32);

    const ext = new AbortController();
    let seenSignal!: AbortSignal;
    const p = cache.getOrFetch(
      'slideC',
      { level: 1, col: 0, row: 0 },
      (sig) => {
        seenSignal = sig;
        return new Promise<DecodedTile>(() => {});
      },
      ext.signal
    );
    ext.abort();
    expect(seenSignal.aborted).toBe(true);
    await expect(p).rejects.toBeInstanceOf(SlideLoadError);
    await expect(p).rejects.toMatchObject({ code: 'ABORTED' });
  });
});
