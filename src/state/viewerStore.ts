import { useCallback, useEffect, useRef, useState } from 'react';
import { DicomWsiAdapter } from '../adapters/dicom/DicomWsiSlideSource';
import { OmeTiffAdapter } from '../adapters/ome-tiff/OmeTiffSlideSource';
import { OmeZarrAdapter } from '../adapters/ome-zarr/OmeZarrSlideSource';
import { OpenSlideWasmAdapter } from '../adapters/openslide/OpenSlideWasmSlideSource';
import { StandardRasterAdapter } from '../adapters/raster/StandardRasterSlideSource';
import {
  createSyntheticDemoSource,
  type SyntheticDemoVariant,
} from '../adapters/synthetic/SyntheticDemoSlideSource';
import { getCoiStatus, type CoiStatus } from '../core/coiBootstrap';
import { discoverDatasets } from '../core/discovery';
import { SlideLoadError } from '../core/errors';
import { SlideSourceRegistry } from '../core/registry';
import { TileCache } from '../core/tileCache';
import {
  MAX_INITIAL_ACTIVE_CHANNELS,
  type ChannelHistogram,
  type DatasetEntry,
  type SlideMetadata,
  type SlideSource,
  type UnsupportedFileNotice,
  type VirtualDirectory,
  type VirtualFile,
} from '../core/types';
import type {
  BrightfieldRenderConfig,
  ChannelRenderConfig,
} from '../renderer/tileRenderer';

export type MeasurementKind = 'distance' | 'area';

export interface MeasurementPoint {
  x: number; // level-0 slide pixels
  y: number; // level-0 slide pixels
}

export interface MeasurementItem {
  id: string;
  kind: MeasurementKind;
  points: MeasurementPoint[];
}

export type ViewerTool = 'pan' | 'distance' | 'area' | 'inspect';
export type InspectorTab = 'channels' | 'info' | 'spatial';

export interface ViewerErrorBanner {
  title: string;
  message: string;
  hint?: string;
}

export const DEFAULT_BRIGHTFIELD_CONFIG: BrightfieldRenderConfig = {
  brightness: 0,
  contrast: 1,
  gamma: 1,
  saturation: 1,
};

export function createDefaultRegistry(): SlideSourceRegistry {
  const registry = new SlideSourceRegistry();
  registry.register(OmeZarrAdapter);
  registry.register(OmeTiffAdapter);
  registry.register(OpenSlideWasmAdapter);
  registry.register(DicomWsiAdapter);
  registry.register(StandardRasterAdapter);
  return registry;
}

export function getDefaultRangeForDtype(dtype: SlideMetadata['dtype']): [number, number] {
  if (dtype === 'uint16') return [0, 65535];
  if (dtype === 'float32') return [0, 1];
  return [0, 255];
}

export function buildInitialChannelConfigs(metadata: SlideMetadata): ChannelRenderConfig[] {
  const fallbackRange = getDefaultRangeForDtype(metadata.dtype);
  return metadata.channels.map((ch, idx) => {
    const [min, max] = ch.defaultRange ?? fallbackRange;
    return {
      index: ch.index,
      visible: idx < MAX_INITIAL_ACTIVE_CHANNELS,
      color: [...ch.defaultColor] as [number, number, number],
      min,
      max,
      gamma: 1,
      opacity: 1,
    };
  });
}

function makeHistogramKey(sourceId: string, zIndex: number, channelIndex: number): string {
  return `${sourceId}:${zIndex}:${channelIndex}`;
}

function toErrorBanner(err: unknown, contextLabel: string): ViewerErrorBanner {
  if (err instanceof SlideLoadError) {
    return {
      title: `Unable to open ${contextLabel}`,
      message: err.userMessage,
      hint: err.hint,
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return {
    title: `Unable to open ${contextLabel}`,
    message: msg || 'An unexpected error occurred while reading the local file.',
  };
}

export interface UseViewerStoreOptions {
  registry?: SlideSourceRegistry;
  tileCache?: TileCache;
}

export function useViewerStore(options?: UseViewerStoreOptions) {
  const registryRef = useRef<SlideSourceRegistry>(
    options?.registry ?? createDefaultRegistry()
  );
  const tileCacheRef = useRef<TileCache>(options?.tileCache ?? new TileCache());

  const [datasets, setDatasets] = useState<DatasetEntry[]>([]);
  const [unsupported, setUnsupported] = useState<UnsupportedFileNotice[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [activeDatasetId, setActiveDatasetId] = useState<string | null>(null);

  const [source, setSource] = useState<SlideSource | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadingLabel, setLoadingLabel] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<ViewerErrorBanner | null>(null);

  const [channelConfigs, setChannelConfigs] = useState<ChannelRenderConfig[]>([]);
  const [brightfieldConfig, setBrightfieldConfigState] = useState<BrightfieldRenderConfig>({
    ...DEFAULT_BRIGHTFIELD_CONFIG,
  });
  const [zIndex, setZIndexState] = useState(0);
  const [tIndex, setTIndexState] = useState(0);

  const [histograms, setHistograms] = useState<Record<string, ChannelHistogram>>({});
  const [histogramLoadingKeys, setHistogramLoadingKeys] = useState<Record<string, boolean>>({});

  const [tool, setTool] = useState<ViewerTool>('pan');
  const [activeTab, setActiveTab] = useState<InspectorTab>('channels');
  const [measurements, setMeasurements] = useState<MeasurementItem[]>([]);
  const [cursorSlidePos, setCursorSlidePos] = useState<MeasurementPoint | null>(null);
  const [coiStatus, setCoiStatus] = useState<CoiStatus>(() => getCoiStatus());

  const sourceRef = useRef<SlideSource | null>(null);
  const datasetsRef = useRef<DatasetEntry[]>([]);
  const channelConfigsRef = useRef<ChannelRenderConfig[]>([]);
  const zIndexRef = useRef(0);
  const openSeqRef = useRef(0);
  const histogramCacheRef = useRef(new Map<string, ChannelHistogram>());
  const histogramInFlightRef = useRef(new Map<string, Promise<ChannelHistogram | null>>());

  sourceRef.current = source;
  datasetsRef.current = datasets;
  channelConfigsRef.current = channelConfigs;
  zIndexRef.current = zIndex;

  useEffect(() => {
    let active = true;
    const refresh = () => {
      if (active) setCoiStatus(getCoiStatus());
    };
    refresh();

    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    if (sw) {
      sw.addEventListener?.('controllerchange', refresh);
      if (sw.ready && typeof sw.ready.then === 'function') {
        void sw.ready.then(refresh).catch(() => {});
      }
    }

    return () => {
      active = false;
      sw?.removeEventListener?.('controllerchange', refresh);
    };
  }, []);

  useEffect(() => {
    const cache = tileCacheRef.current;
    return () => {
      openSeqRef.current += 1;
      const active = sourceRef.current;
      if (active) {
        cache.abortForSlide(active.id);
        cache.evictForSlide(active.id);
        void active.close().catch(() => {});
        sourceRef.current = null;
      }
    };
  }, []);

  const releaseSource = useCallback(async (prev: SlideSource | null) => {
    if (!prev) return;
    tileCacheRef.current.abortForSlide(prev.id);
    tileCacheRef.current.evictForSlide(prev.id);
    try {
      await prev.close();
    } catch {
      // Ignore cleanup errors on already-closed handles.
    }
  }, []);

  const applyNewSource = useCallback(
    async (nextSource: SlideSource, datasetId: string | null) => {
      const prev = sourceRef.current;
      sourceRef.current = nextSource;

      histogramCacheRef.current.clear();
      histogramInFlightRef.current.clear();
      setHistograms({});
      setHistogramLoadingKeys({});

      setSource(nextSource);
      setActiveDatasetId(datasetId);
      setChannelConfigs(buildInitialChannelConfigs(nextSource.metadata));
      setBrightfieldConfigState({ ...DEFAULT_BRIGHTFIELD_CONFIG });
      setZIndexState(0);
      setTIndexState(0);
      setMeasurements([]);
      setCursorSlidePos(null);
      setTool('pan');
      setErrorBanner(null);

      if (prev && prev !== nextSource) {
        await releaseSource(prev);
      }
    },
    [releaseSource]
  );

  const openSlideSource = useCallback(
    async (nextSource: SlideSource, datasetId: string | null = null) => {
      openSeqRef.current += 1;
      setIsLoading(false);
      setLoadingLabel(null);
      await applyNewSource(nextSource, datasetId);
    },
    [applyNewSource]
  );

  const openExternalSource = useCallback(
    async (nextSource: SlideSource, activeId?: string) => {
      await openSlideSource(nextSource, activeId ?? null);
    },
    [openSlideSource]
  );

  const openDatasetEntry = useCallback(
    async (entry: DatasetEntry) => {
      const seq = ++openSeqRef.current;
      setIsLoading(true);
      setLoadingLabel(entry.label);
      setErrorBanner(null);

      try {
        const opened = await registryRef.current.open(entry);
        if (seq !== openSeqRef.current) {
          await opened.close().catch(() => {});
          return;
        }
        await applyNewSource(opened, entry.id);
      } catch (err) {
        if (seq !== openSeqRef.current) return;
        setErrorBanner(toErrorBanner(err, entry.label));
      } finally {
        if (seq === openSeqRef.current) {
          setIsLoading(false);
          setLoadingLabel(null);
        }
      }
    },
    [applyNewSource]
  );

  const selectDataset = useCallback(
    async (datasetId: string) => {
      const entry = datasetsRef.current.find((d) => d.id === datasetId);
      if (!entry) return;
      await openDatasetEntry(entry);
    },
    [openDatasetEntry]
  );

  const ingestFilesAndDirs = useCallback(
    async (
      files: VirtualFile[],
      directories: VirtualDirectory[],
      autoOpenFirst = true
    ) => {
      if (files.length === 0 && directories.length === 0) return;

      const seq = ++openSeqRef.current;
      setIsLoading(true);
      setLoadingLabel('Scanning local files…');
      setErrorBanner(null);

      try {
        const result = await discoverDatasets({ files, directories });
        if (seq !== openSeqRef.current) return;

        setDatasets((prev) => {
          const seen = new Set(prev.map((d) => d.id));
          const merged = [...prev];
          for (const d of result.datasets) {
            if (!seen.has(d.id)) {
              merged.push(d);
              seen.add(d.id);
            } else {
              const idx = merged.findIndex((x) => x.id === d.id);
              if (idx >= 0) merged[idx] = d;
            }
          }
          return merged.sort((a, b) => b.priority - a.priority);
        });
        setUnsupported((prev) => {
          const seen = new Set(prev.map((u) => u.path));
          return [...prev, ...result.unsupported.filter((u) => !seen.has(u.path))];
        });
        setWarnings((prev) => {
          const seen = new Set(prev);
          return [...prev, ...result.warnings.filter((w) => !seen.has(w))];
        });

        if (autoOpenFirst && result.datasets.length > 0) {
          await openDatasetEntry(result.datasets[0]);
          return;
        }
        if (result.datasets.length === 0 && result.unsupported.length > 0) {
          const first = result.unsupported[0];
          setErrorBanner({
            title: `Unsupported format: ${first.formatName}`,
            message: first.reason,
            hint: first.conversionHint,
          });
        } else if (result.datasets.length === 0 && result.warnings.length > 0) {
          setErrorBanner({
            title: 'No openable slide detected',
            message: result.warnings[0],
          });
        } else if (result.datasets.length === 0) {
          setErrorBanner({
            title: 'No supported slide files found',
            message:
              'Drop a pyramidal OME-TIFF, OME-Zarr folder, Xenium run directory, DICOM WSI, vendor WSI (.svs/.ndpi/.mrxs/.scn/.bif), or PNG/JPEG image.',
          });
        }
      } catch (err) {
        if (seq !== openSeqRef.current) return;
        setErrorBanner(toErrorBanner(err, 'local files'));
      } finally {
        if (seq === openSeqRef.current) {
          setIsLoading(false);
          setLoadingLabel(null);
        }
      }
    },
    [openDatasetEntry]
  );

  const openDemo = useCallback(
    async (variant: SyntheticDemoVariant) => {
      const seq = ++openSeqRef.current;
      setIsLoading(true);
      setLoadingLabel(
        variant === 'he-wsi'
          ? 'Preparing H&E Tissue WSI demo…'
          : 'Preparing Xenium 4-Ch Multiplex demo…'
      );
      setErrorBanner(null);

      try {
        const demoSource = createSyntheticDemoSource(variant);
        if (seq !== openSeqRef.current) {
          await demoSource.close().catch(() => {});
          return;
        }
        await applyNewSource(demoSource, `demo:${variant}`);
      } catch (err) {
        if (seq !== openSeqRef.current) return;
        setErrorBanner(toErrorBanner(err, variant));
      } finally {
        if (seq === openSeqRef.current) {
          setIsLoading(false);
          setLoadingLabel(null);
        }
      }
    },
    [applyNewSource]
  );

  const returnToLanding = useCallback(async () => {
    openSeqRef.current += 1;
    const prev = sourceRef.current;
    sourceRef.current = null;
    histogramCacheRef.current.clear();
    histogramInFlightRef.current.clear();
    setHistograms({});
    setHistogramLoadingKeys({});
    setSource(null);
    setActiveDatasetId(null);
    setChannelConfigs([]);
    setBrightfieldConfigState({ ...DEFAULT_BRIGHTFIELD_CONFIG });
    setZIndexState(0);
    setTIndexState(0);
    setMeasurements([]);
    setCursorSlidePos(null);
    setTool('pan');
    setIsLoading(false);
    setLoadingLabel(null);
    setErrorBanner(null);
    await releaseSource(prev);
  }, [releaseSource]);

  const setChannelConfig = useCallback(
    (channelIndex: number, patch: Partial<ChannelRenderConfig>) => {
      setChannelConfigs((prev) =>
        prev.map((cfg) => (cfg.index === channelIndex ? { ...cfg, ...patch } : cfg))
      );
    },
    []
  );

  const toggleChannelVisibility = useCallback((channelIndex: number) => {
    setChannelConfigs((prev) =>
      prev.map((cfg) =>
        cfg.index === channelIndex ? { ...cfg, visible: !cfg.visible } : cfg
      )
    );
  }, []);

  const setAllChannelsVisible = useCallback((visible: boolean) => {
    setChannelConfigs((prev) => prev.map((cfg) => ({ ...cfg, visible })));
  }, []);

  const resetChannels = useCallback(() => {
    const active = sourceRef.current;
    if (!active) return;
    setChannelConfigs(buildInitialChannelConfigs(active.metadata));
  }, []);

  const ensureChannelHistogram = useCallback(
    async (channelIndex: number): Promise<ChannelHistogram | null> => {
      const active = sourceRef.current;
      if (!active || typeof active.sampleChannelHistogram !== 'function') {
        return null;
      }

      const z = zIndexRef.current;
      const key = makeHistogramKey(active.id, z, channelIndex);
      const cached = histogramCacheRef.current.get(key);
      if (cached) {
        return cached;
      }

      const existing = histogramInFlightRef.current.get(key);
      if (existing) {
        return existing;
      }

      setHistogramLoadingKeys((prev) => ({ ...prev, [key]: true }));
      let promise!: Promise<ChannelHistogram | null>;
      promise = active
        .sampleChannelHistogram(channelIndex, z)
        .then((hist) => {
          if (sourceRef.current === active) {
            histogramCacheRef.current.set(key, hist);
            setHistograms((prev) => ({ ...prev, [key]: hist }));
          }
          return hist;
        })
        .catch(() => null)
        .finally(() => {
          if (histogramInFlightRef.current.get(key) === promise) {
            histogramInFlightRef.current.delete(key);
            setHistogramLoadingKeys((prev) => {
              if (!prev[key]) return prev;
              const next = { ...prev };
              delete next[key];
              return next;
            });
          }
        });

      histogramInFlightRef.current.set(key, promise);
      return promise;
    },
    []
  );

  const getChannelHistogram = useCallback(
    (channelIndex: number): ChannelHistogram | undefined => {
      const active = sourceRef.current;
      if (!active) return undefined;
      return histograms[makeHistogramKey(active.id, zIndex, channelIndex)];
    },
    [histograms, zIndex]
  );

  const isChannelHistogramLoading = useCallback(
    (channelIndex: number): boolean => {
      const active = sourceRef.current;
      if (!active) return false;
      return Boolean(
        histogramLoadingKeys[makeHistogramKey(active.id, zIndex, channelIndex)]
      );
    },
    [histogramLoadingKeys, zIndex]
  );

  const autoContrastChannel = useCallback(
    async (channelIndex: number): Promise<void> => {
      const active = sourceRef.current;
      if (!active) return;
      const hist = await ensureChannelHistogram(channelIndex);
      if (!hist || sourceRef.current !== active) return;
      const minSpan = active.metadata.dtype === 'float32' ? 1e-4 : 1;
      const nextMin = hist.p01;
      const nextMax = Math.max(hist.p998, nextMin + minSpan);
      setChannelConfig(channelIndex, { min: nextMin, max: nextMax });
    },
    [ensureChannelHistogram, setChannelConfig]
  );

  const autoContrastVisibleChannels = useCallback(async (): Promise<void> => {
    const visible = channelConfigsRef.current.filter((c) => c.visible);
    await Promise.all(visible.map((c) => autoContrastChannel(c.index)));
  }, [autoContrastChannel]);

  const setBrightfieldConfig = useCallback((patch: Partial<BrightfieldRenderConfig>) => {
    setBrightfieldConfigState((prev) => ({ ...prev, ...patch }));
  }, []);

  const resetBrightfield = useCallback(() => {
    setBrightfieldConfigState({ ...DEFAULT_BRIGHTFIELD_CONFIG });
  }, []);

  const setZIndex = useCallback((z: number) => {
    const active = sourceRef.current;
    const maxZ = active ? Math.max(0, active.metadata.sizeZ - 1) : 0;
    const clamped = Math.max(0, Math.min(maxZ, Math.round(z)));
    setZIndexState(clamped);
  }, []);

  const addMeasurement = useCallback((item: MeasurementItem) => {
    setMeasurements((prev) => [...prev, item]);
  }, []);

  const removeMeasurement = useCallback((id: string) => {
    setMeasurements((prev) => prev.filter((m) => m.id !== id));
  }, []);

  const clearMeasurements = useCallback(() => {
    setMeasurements([]);
  }, []);

  const setErrorMessage = useCallback(
    (message: string, title = 'Unable to open dropped files', hint?: string) => {
      setErrorBanner({ title, message, hint });
    },
    []
  );

  const clearError = useCallback(() => {
    setErrorBanner(null);
  }, []);

  const dismissWarning = useCallback((index: number) => {
    setWarnings((prev) => prev.filter((_, idx) => idx !== index));
  }, []);

  const clearWarnings = useCallback(() => {
    setWarnings([]);
  }, []);

  return {
    registry: registryRef.current,
    tileCache: tileCacheRef.current,
    datasets,
    unsupported,
    warnings,
    activeDatasetId,
    source,
    isLoading,
    loadingLabel,
    errorBanner,
    channelConfigs,
    brightfieldConfig,
    zIndex,
    tIndex,
    histograms,
    tool,
    activeTab,
    measurements,
    cursorSlidePos,
    coiStatus,
    ingestFilesAndDirs,
    selectDataset,
    openSlideSource,
    openExternalSource,
    openDemo,
    returnToLanding,
    setChannelConfig,
    toggleChannelVisibility,
    setAllChannelsVisible,
    resetChannels,
    ensureChannelHistogram,
    getChannelHistogram,
    isChannelHistogramLoading,
    autoContrastChannel,
    autoContrastVisibleChannels,
    setBrightfieldConfig,
    resetBrightfield,
    setZIndex,
    setTool,
    setActiveTab,
    addMeasurement,
    removeMeasurement,
    clearMeasurements,
    setErrorMessage,
    clearError,
    dismissWarning,
    clearWarnings,
    setCursorSlidePos,
  };
}
