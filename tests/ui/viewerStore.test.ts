import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import * as discovery from '../../src/core/discovery';
import { TileCache } from '../../src/core/tileCache';
import {
  MAX_INITIAL_ACTIVE_CHANNELS,
  type ChannelHistogram,
  type SlideMetadata,
  type SlideSource,
  type VirtualFile,
} from '../../src/core/types';
import {
  buildInitialChannelConfigs,
  createDefaultRegistry,
  useViewerStore,
} from '../../src/state/viewerStore';

function makeHistogram(p01 = 120, p998 = 4800): ChannelHistogram {
  const bins = new Uint32Array(64);
  for (let i = 0; i < bins.length; i++) {
    bins[i] = i === 4 ? 120 : Math.max(0, 60 - Math.abs(i - 20) * 2);
  }
  return { bins, min: 0, max: 65535, p01, p998 };
}

function makeHighPlexSource(
  id: string,
  channelCount = 60,
  sampleImpl?: (channel: number, z?: number) => Promise<ChannelHistogram>
) {
  const channels = Array.from({ length: channelCount }, (_, i) => ({
    index: i,
    name: i === 12 ? 'CD8A' : i === 24 ? 'CD8B' : `Marker-${i + 1}`,
    defaultColor: [(i * 41) % 255, (i * 73) % 255, (i * 97) % 255] as [number, number, number],
  }));

  const metadata: SlideMetadata = {
    name: `${id}.ome.tif`,
    formatLabel: 'OME-TIFF',
    width: 8192,
    height: 8192,
    levels: [
      {
        level: 0,
        width: 8192,
        height: 8192,
        tileWidth: 256,
        tileHeight: 256,
        downsample: 1,
        cols: 32,
        rows: 32,
      },
    ],
    renderMode: 'fluorescence',
    dtype: 'uint16',
    channels,
    sizeZ: 3,
    sizeT: 1,
    mppX: 0.25,
    mppY: 0.25,
    calibrationSource: 'OME-XML',
    associatedImages: [],
    properties: {},
  };

  const sampleChannelHistogram = vi.fn(
    sampleImpl ?? (async (_channel: number, _z?: number) => makeHistogram())
  );
  const close = vi.fn(async () => {});

  const source: SlideSource = {
    id,
    engine: 'ome-tiff',
    metadata,
    getTile: vi.fn(async () => ({
      width: 256,
      height: 256,
      channels: 1 as const,
      dtype: 'uint16' as const,
      data: new Uint16Array(256 * 256),
      byteLength: 256 * 256 * 2,
    })),
    getThumbnail: vi.fn(async () => null),
    sampleChannelHistogram,
    close,
  };

  return { source, sampleChannelHistogram, close };
}

describe('viewerStore', () => {
  it('registers all 5 real slide adapters in priority order', () => {
    const registry = createDefaultRegistry();
    const engines = registry.listAdapters().map((a) => a.engine);
    expect(engines).toEqual([
      'ome-zarr',
      'ome-tiff',
      'openslide-wasm',
      'dicom-wsi',
      'raster',
    ]);
  });

  it('caps initial visible channels at MAX_INITIAL_ACTIVE_CHANNELS and selects dtype defaults', () => {
    const { source } = makeHighPlexSource('cap-test', 60);
    source.metadata.channels[0].defaultRange = [50, 2000];
    const cfgs = buildInitialChannelConfigs(source.metadata);
    expect(cfgs).toHaveLength(60);
    expect(cfgs.filter((c) => c.visible)).toHaveLength(MAX_INITIAL_ACTIVE_CHANNELS);
    expect(cfgs[0].min).toBe(50);
    expect(cfgs[0].max).toBe(2000);
    expect(cfgs[1].min).toBe(0);
    expect(cfgs[1].max).toBe(65535);
    expect(cfgs[5].visible).toBe(true);
    expect(cfgs[6].visible).toBe(false);
    expect(cfgs[0].gamma).toBe(1);
    expect(cfgs[0].opacity).toBe(1);

    const u8Cfgs = buildInitialChannelConfigs({ ...source.metadata, dtype: 'uint8', channels: source.metadata.channels.slice(0, 2).map((c) => ({ ...c, defaultRange: undefined })) });
    expect(u8Cfgs[0].max).toBe(255);

    const f32Cfgs = buildInitialChannelConfigs({ ...source.metadata, dtype: 'float32', channels: source.metadata.channels.slice(0, 2).map((c) => ({ ...c, defaultRange: undefined })) });
    expect(f32Cfgs[0].max).toBe(1);
  });

  it('opens a 60-channel slide with exactly 6 active channels and 0 eager histogram calls', async () => {
    const { source, sampleChannelHistogram } = makeHighPlexSource('high-plex-1', 60);
    const { result } = renderHook(() => useViewerStore());

    await act(async () => {
      await result.current.openSlideSource(source);
    });

    expect(result.current.source?.id).toBe('high-plex-1');
    expect(result.current.channelConfigs).toHaveLength(60);
    expect(result.current.channelConfigs.filter((c) => c.visible)).toHaveLength(6);
    expect(sampleChannelHistogram).not.toHaveBeenCalled();
  });

  it('lazily fetches, caches, and deduplicates histograms and applies auto-contrast', async () => {
    let resolveDeferred!: (h: ChannelHistogram) => void;
    const sampleFn = vi.fn((ch: number, z?: number) => {
      if (ch === 2 && z === 0) {
        return new Promise<ChannelHistogram>((resolve) => {
          resolveDeferred = resolve;
        });
      }
      return Promise.resolve(makeHistogram(250 + ch, 9000 + (z ?? 0) * 100));
    });

    const { source } = makeHighPlexSource('hist-cache', 60, sampleFn);
    const { result } = renderHook(() => useViewerStore());

    await act(async () => {
      await result.current.openSlideSource(source);
    });

    // First fetch invokes sampleChannelHistogram once
    await act(async () => {
      await result.current.ensureChannelHistogram(0);
    });
    expect(sampleFn).toHaveBeenCalledTimes(1);
    expect(sampleFn).toHaveBeenCalledWith(0, 0);

    // Second fetch hits cache
    await act(async () => {
      await result.current.ensureChannelHistogram(0);
    });
    expect(sampleFn).toHaveBeenCalledTimes(1);

    // Concurrent calls for the same channel deduplicate
    let p1!: Promise<ChannelHistogram | null>;
    let p2!: Promise<ChannelHistogram | null>;
    await act(async () => {
      p1 = result.current.ensureChannelHistogram(2);
      p2 = result.current.ensureChannelHistogram(2);
      resolveDeferred(makeHistogram(100, 3000));
      await Promise.all([p1, p2]);
    });
    expect(sampleFn).toHaveBeenCalledTimes(2);

    // Auto-contrast sets [p01, Math.max(p998, p01 + 1)]
    await act(async () => {
      await result.current.autoContrastChannel(1);
    });
    expect(sampleFn).toHaveBeenCalledTimes(3);
    expect(result.current.channelConfigs[1].min).toBe(251);
    expect(result.current.channelConfigs[1].max).toBe(9000);

    // Changing Z-index fetches histogram for the new Z-plane
    act(() => {
      result.current.setZIndex(1);
    });
    await act(async () => {
      await result.current.ensureChannelHistogram(0);
    });
    expect(sampleFn).toHaveBeenCalledTimes(4);
    expect(sampleFn).toHaveBeenLastCalledWith(0, 1);
  });

  it('closes previous SlideSource, evicts its tiles, and resets measurements on slide switch and returnToLanding', async () => {
    const cache = new TileCache();
    const evictSpy = vi.spyOn(cache, 'evictForSlide');
    const abortSpy = vi.spyOn(cache, 'abortForSlide');

    const first = makeHighPlexSource('slide-a', 10);
    const second = makeHighPlexSource('slide-b', 4);
    const { result } = renderHook(() => useViewerStore({ tileCache: cache }));

    await act(async () => {
      await result.current.openSlideSource(first.source);
    });
    act(() => {
      result.current.addMeasurement({
        id: 'm1',
        kind: 'distance',
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 100 },
        ],
      });
      result.current.setZIndex(2);
    });
    expect(result.current.measurements).toHaveLength(1);

    await act(async () => {
      await result.current.openSlideSource(second.source);
    });

    expect(abortSpy).toHaveBeenCalledWith('slide-a');
    expect(evictSpy).toHaveBeenCalledWith('slide-a');
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(result.current.source?.id).toBe('slide-b');
    expect(result.current.measurements).toHaveLength(0);
    expect(result.current.zIndex).toBe(0);
    expect(result.current.channelConfigs).toHaveLength(4);

    await act(async () => {
      await result.current.returnToLanding();
    });
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(evictSpy).toHaveBeenCalledWith('slide-b');
    expect(result.current.source).toBeNull();
  });

  it('supports All Off, Reset, and Auto-Contrast Visible channels', async () => {
    const sampleFn = vi.fn(async (ch: number) => makeHistogram(50, 50 + (ch === 0 ? 0 : 1200)));
    const { source } = makeHighPlexSource('bulk-ops', 20, sampleFn);
    const { result } = renderHook(() => useViewerStore());

    await act(async () => {
      await result.current.openSlideSource(source);
    });
    act(() => {
      result.current.setAllChannelsVisible(false);
    });
    expect(result.current.channelConfigs.filter((c) => c.visible)).toHaveLength(0);

    act(() => {
      result.current.resetChannels();
    });
    expect(result.current.channelConfigs.filter((c) => c.visible)).toHaveLength(6);

    await act(async () => {
      await result.current.autoContrastVisibleChannels();
    });
    expect(sampleFn).toHaveBeenCalledTimes(6);
    // Degenerate p998 == p01 clamps max to p01 + 1
    expect(result.current.channelConfigs[0].min).toBe(50);
    expect(result.current.channelConfigs[0].max).toBe(51);
    expect(result.current.channelConfigs[1].max).toBe(1250);
  });

  it('guards lazy histogram cache, loading state, and auto-contrast by source object identity across same-ID re-opens', async () => {
    let resolveA!: (h: ChannelHistogram) => void;
    let resolveB!: (h: ChannelHistogram) => void;

    const slideA = makeHighPlexSource(
      'shared-id',
      4,
      () =>
        new Promise<ChannelHistogram>((resolve) => {
          resolveA = resolve;
        })
    );
    const slideB = makeHighPlexSource(
      'shared-id',
      4,
      () =>
        new Promise<ChannelHistogram>((resolve) => {
          resolveB = resolve;
        })
    );

    const { result } = renderHook(() => useViewerStore());

    await act(async () => {
      await result.current.openSlideSource(slideA.source);
    });

    // Start in-flight histogram + auto-contrast on Slide A
    let autoPromiseA!: Promise<void>;
    act(() => {
      autoPromiseA = result.current.autoContrastChannel(0);
    });
    expect(result.current.isChannelHistogramLoading(0)).toBe(true);

    // Re-open Slide B with the exact same id ('shared-id')
    await act(async () => {
      await result.current.openSlideSource(slideB.source);
    });
    expect(result.current.isChannelHistogramLoading(0)).toBe(false);

    // Start in-flight histogram on Slide B
    let promiseB!: Promise<ChannelHistogram | null>;
    act(() => {
      promiseB = result.current.ensureChannelHistogram(0);
    });
    expect(result.current.isChannelHistogramLoading(0)).toBe(true);

    // Resolve stale Slide A request: must NOT cache, clear Slide B loading, or alter Slide B range
    const histA = makeHistogram(999, 1999);
    await act(async () => {
      resolveA(histA);
      await autoPromiseA;
    });

    expect(result.current.getChannelHistogram(0)).toBeUndefined();
    expect(result.current.isChannelHistogramLoading(0)).toBe(true);
    expect(result.current.channelConfigs[0].min).toBe(0);
    expect(result.current.channelConfigs[0].max).toBe(65535);

    // Now resolve Slide B request: commits cleanly
    const histB = makeHistogram(42, 4200);
    await act(async () => {
      resolveB(histB);
      await promiseB;
    });

    expect(result.current.getChannelHistogram(0)).toEqual(histB);
    expect(result.current.isChannelHistogramLoading(0)).toBe(false);
  });

  it('ignores stale ingestFilesAndDirs scan completions and supports setErrorMessage', async () => {
    let resolveScan!: (res: discovery.DiscoveryResult) => void;
    const discoverSpy = vi
      .spyOn(discovery, 'discoverDatasets')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveScan = resolve;
          })
      );

    try {
      const { result } = renderHook(() => useViewerStore());
      const fakeFile: VirtualFile = {
        name: 'slow.ome.tif',
        path: 'slow.ome.tif',
        size: 16,
        slice: async () => new ArrayBuffer(0),
        getFile: async () => new File([], 'slow.ome.tif'),
      };

      let scanPromise!: Promise<void>;
      act(() => {
        scanPromise = result.current.ingestFilesAndDirs([fakeFile], [], true);
      });
      expect(result.current.isLoading).toBe(true);

      const newer = makeHighPlexSource('newer-slide', 3);
      await act(async () => {
        await result.current.openSlideSource(newer.source);
      });
      expect(result.current.source?.id).toBe('newer-slide');
      expect(result.current.isLoading).toBe(false);

      await act(async () => {
        resolveScan({
          datasets: [
            {
              id: 'stale-ds',
              label: 'slow.ome.tif',
              kind: 'single-slide',
              primaryFile: fakeFile,
              files: [fakeFile],
              priority: 50,
            },
          ],
          unsupported: [],
          warnings: ['stale warning'],
        });
        await scanPromise;
      });

      expect(result.current.source?.id).toBe('newer-slide');
      expect(result.current.datasets).toHaveLength(0);
      expect(result.current.warnings).toHaveLength(0);

      act(() => {
        result.current.setErrorMessage('Dropped handle unreadable');
      });
      expect(result.current.errorBanner).toMatchObject({
        message: 'Dropped handle unreadable',
      });
    } finally {
      discoverSpy.mockRestore();
    }
  });

  it('refreshes coiStatus.offlineReady when serviceWorker fires controllerchange', async () => {
    let listener: (() => void) | null = null;
    const fakeSw = {
      controller: null as ServiceWorker | null,
      register: vi.fn(),
      ready: new Promise<ServiceWorkerRegistration>(() => {}),
      addEventListener: vi.fn((type: string, cb: () => void) => {
        if (type === 'controllerchange') listener = cb;
      }),
      removeEventListener: vi.fn((type: string, cb: () => void) => {
        if (type === 'controllerchange' && listener === cb) listener = null;
      }),
    };
    const origSw = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    Object.defineProperty(navigator, 'serviceWorker', {
      value: fakeSw,
      configurable: true,
    });

    try {
      const { result, unmount } = renderHook(() => useViewerStore());
      expect(result.current.coiStatus.offlineReady).toBe(false);

      fakeSw.controller = {} as ServiceWorker;
      act(() => {
        listener?.();
      });
      expect(result.current.coiStatus.offlineReady).toBe(true);

      unmount();
      expect(fakeSw.removeEventListener).toHaveBeenCalledWith(
        'controllerchange',
        expect.any(Function)
      );
    } finally {
      if (origSw) Object.defineProperty(navigator, 'serviceWorker', origSw);
      else delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    }
  });
});
