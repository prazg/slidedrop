import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BridgeClient,
  parseBridgeHashFragment,
  validateLoopbackUrl,
} from '../bridge/bridgeClient';
import { SlideLoadError } from '../core/errors';
import type {
  BridgeDatasetInfo,
  BridgeHealth,
  DecodedBoundaries,
  DecodedSpots,
  DecodedTranscripts,
  SpatialPickResult,
  SpatialSummary,
} from '../core/types';
import { screenToSlide, type CameraState } from '../renderer/camera';
import { SPATIAL_GENE_PALETTE } from '../renderer/spatialOverlay';

export const BRIDGE_SESSION_STORAGE_KEY = 'slidedrop:bridge-session';
export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8765';
const DEFAULT_VIEWPORT_DEBOUNCE_MS = 120;

export interface SpatialLayerSettings {
  showTranscripts: boolean;
  showCellBoundaries: boolean;
  showNucleusBoundaries: boolean;
  showSpots: boolean;
  selectedGeneIds: number[];
  geneColorMap: Map<number, [number, number, number]>;
  minQv: number;
  pointSizePx: number;
  transcriptOpacity: number;
  boundaryOpacity: number;
  spotOpacity: number;
  inTissueOnly: boolean;
  binResolution: string | undefined;
}

export interface SpatialPickState {
  screenX: number;
  screenY: number;
  result: SpatialPickResult;
}

export interface UseBridgeStoreOptions {
  debounceMs?: number;
  fetchImpl?: typeof fetch;
  autoConnect?: boolean;
}

interface StoredBridgeSession {
  baseUrl: string;
  token: string;
}

interface ViewportSnapshot {
  camera: CameraState;
  viewW: number;
  viewH: number;
}

export function createDefaultSpatialSettings(): SpatialLayerSettings {
  return {
    showTranscripts: false,
    showCellBoundaries: false,
    showNucleusBoundaries: false,
    showSpots: false,
    selectedGeneIds: [],
    geneColorMap: new Map<number, [number, number, number]>(),
    minQv: 20,
    pointSizePx: 6,
    transcriptOpacity: 0.9,
    boundaryOpacity: 0.75,
    spotOpacity: 0.85,
    inTissueOnly: true,
    binResolution: undefined,
  };
}

export function buildInitialSpatialSettings(summary: SpatialSummary): SpatialLayerSettings {
  const settings = createDefaultSpatialSettings();
  if (!summary.available) {
    return settings;
  }

  if (summary.hasTranscripts) {
    const colorMap = new Map<number, [number, number, number]>();
    summary.genes.forEach((gene, idx) => {
      colorMap.set(gene.id, [...SPATIAL_GENE_PALETTE[idx % SPATIAL_GENE_PALETTE.length]]);
    });
    settings.selectedGeneIds = summary.genes.slice(0, 5).map((g) => g.id);
    settings.geneColorMap = colorMap;
    settings.showTranscripts = true;
    settings.showCellBoundaries = false;
    settings.showNucleusBoundaries = false;
    settings.minQv = 20;
    settings.pointSizePx = 6;
    settings.transcriptOpacity = 0.9;
    settings.boundaryOpacity = 0.75;
  }

  if (summary.hasSpots) {
    settings.showSpots = true;
    settings.binResolution = summary.activeBinResolution;
    settings.inTissueOnly = true;
    settings.spotOpacity = 0.85;
  }

  return settings;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof SlideLoadError && err.code === 'ABORTED') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  if (
    typeof DOMException !== 'undefined' &&
    err instanceof DOMException &&
    err.name === 'AbortError'
  ) {
    return true;
  }
  return false;
}

function readStoredSession(): StoredBridgeSession | null {
  try {
    const raw = window.sessionStorage.getItem(BRIDGE_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.baseUrl !== 'string' || typeof rec.token !== 'string') return null;
    const token = rec.token.trim();
    if (!token) return null;
    return { baseUrl: validateLoopbackUrl(rec.baseUrl), token };
  } catch {
    return null;
  }
}

function writeStoredSession(session: StoredBridgeSession): void {
  try {
    window.sessionStorage.setItem(BRIDGE_SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Ignore storage quota/privacy-mode errors.
  }
}

function clearStoredSession(): void {
  try {
    window.sessionStorage.removeItem(BRIDGE_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function computeViewportBBox(vp: ViewportSnapshot): {
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
} {
  const { camera, viewW, viewH } = vp;
  const corners = [
    screenToSlide(camera, viewW, viewH, 0, 0),
    screenToSlide(camera, viewW, viewH, viewW, 0),
    screenToSlide(camera, viewW, viewH, viewW, viewH),
    screenToSlide(camera, viewW, viewH, 0, viewH),
  ];

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of corners) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const padX = Math.max(1, (maxX - minX) * 0.1);
  const padY = Math.max(1, (maxY - minY) * 0.1);
  const xmin = Math.max(0, minX - padX);
  const ymin = Math.max(0, minY - padY);
  const xmax = Math.max(xmin + 1, maxX + padX);
  const ymax = Math.max(ymin + 1, maxY + padY);
  return { xmin, ymin, xmax, ymax };
}

function toErrorMessage(err: unknown): string {
  if (err instanceof SlideLoadError) return err.userMessage;
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

const FETCH_AFFECTING_KEYS: ReadonlyArray<keyof SpatialLayerSettings> = [
  'showTranscripts',
  'showCellBoundaries',
  'showNucleusBoundaries',
  'showSpots',
  'selectedGeneIds',
  'minQv',
  'inTissueOnly',
  'binResolution',
];

export function useBridgeStore(options: UseBridgeStoreOptions = {}) {
  const debounceMs = options.debounceMs ?? DEFAULT_VIEWPORT_DEBOUNCE_MS;
  const fetchImpl = options.fetchImpl;
  const autoConnect = options.autoConnect ?? true;

  const [baseUrl, setBaseUrl] = useState(DEFAULT_BRIDGE_URL);
  const [client, setClient] = useState<BridgeClient | null>(null);
  const [health, setHealth] = useState<BridgeHealth | null>(null);
  const [datasets, setDatasets] = useState<BridgeDatasetInfo[]>([]);
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeSpatialDatasetId, setActiveSpatialDatasetId] = useState<string | null>(null);
  const [spatialSummary, setSpatialSummary] = useState<SpatialSummary | null>(null);
  const [spatialSettings, setSpatialSettings] = useState<SpatialLayerSettings>(
    createDefaultSpatialSettings
  );
  const [transcripts, setTranscripts] = useState<DecodedTranscripts | null>(null);
  const [cellBoundaries, setCellBoundaries] = useState<DecodedBoundaries | null>(null);
  const [nucleusBoundaries, setNucleusBoundaries] = useState<DecodedBoundaries | null>(null);
  const [spots, setSpots] = useState<DecodedSpots | null>(null);
  const [pickState, setPickState] = useState<SpatialPickState | null>(null);
  const [spatialLoading, setSpatialLoading] = useState(false);
  const [spatialError, setSpatialError] = useState<string | null>(null);

  const clientRef = useRef<BridgeClient | null>(null);
  const datasetsRef = useRef<BridgeDatasetInfo[]>([]);
  const activeSpatialDatasetIdRef = useRef<string | null>(null);
  const spatialSummaryRef = useRef<SpatialSummary | null>(null);
  const spatialSettingsRef = useRef<SpatialLayerSettings>(spatialSettings);
  const lastViewportRef = useRef<ViewportSnapshot | null>(null);

  const connectSeqRef = useRef(0);
  const connectAbortRef = useRef<AbortController | null>(null);
  const spatialGenRef = useRef(0);
  const summaryAbortRef = useRef<AbortController | null>(null);
  const viewportAbortRef = useRef<AbortController | null>(null);
  const pickAbortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const autoConnectParsedRef = useRef(false);
  const pendingAutoConnectRef = useRef<{
    baseUrl: string;
    token: string;
    silent: boolean;
  } | null>(null);
  const mountedRef = useRef(true);

  clientRef.current = client;
  datasetsRef.current = datasets;
  activeSpatialDatasetIdRef.current = activeSpatialDatasetId;
  spatialSummaryRef.current = spatialSummary;
  spatialSettingsRef.current = spatialSettings;

  const clearDebounceTimer = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const abortSpatialRequests = useCallback(() => {
    clearDebounceTimer();
    summaryAbortRef.current?.abort();
    summaryAbortRef.current = null;
    viewportAbortRef.current?.abort();
    viewportAbortRef.current = null;
    pickAbortRef.current?.abort();
    pickAbortRef.current = null;
  }, [clearDebounceTimer]);

  const resetSpatialState = useCallback(
    (nextDatasetId: string | null) => {
      abortSpatialRequests();
      spatialGenRef.current += 1;
      activeSpatialDatasetIdRef.current = nextDatasetId;
      spatialSummaryRef.current = null;
      lastViewportRef.current = null;
      const defaultSettings = createDefaultSpatialSettings();
      spatialSettingsRef.current = defaultSettings;

      setActiveSpatialDatasetId(nextDatasetId);
      setSpatialSummary(null);
      setSpatialSettings(defaultSettings);
      setTranscripts(null);
      setCellBoundaries(null);
      setNucleusBoundaries(null);
      setSpots(null);
      setPickState(null);
      setSpatialLoading(false);
      setSpatialError(null);
    },
    [abortSpatialRequests]
  );

  const fetchSpatialForViewport = useCallback(
    (vp: ViewportSnapshot) => {
      const activeClient = clientRef.current;
      const datasetId = activeSpatialDatasetIdRef.current;
      const summary = spatialSummaryRef.current;
      const settings = spatialSettingsRef.current;

      if (!activeClient || !datasetId || !summary?.available) {
        return;
      }
      if (vp.viewW <= 0 || vp.viewH <= 0) {
        return;
      }

      viewportAbortRef.current?.abort();
      const controller = new AbortController();
      viewportAbortRef.current = controller;
      const gen = spatialGenRef.current;
      const bbox = computeViewportBBox(vp);

      const needTranscripts =
        summary.hasTranscripts &&
        settings.showTranscripts &&
        settings.selectedGeneIds.length > 0;
      const needCellBoundaries =
        summary.hasCellBoundaries && settings.showCellBoundaries;
      const needNucleusBoundaries =
        summary.hasNucleusBoundaries && settings.showNucleusBoundaries;
      const needSpots = summary.hasSpots && settings.showSpots;

      if (!needTranscripts) setTranscripts(null);
      if (!needCellBoundaries) setCellBoundaries(null);
      if (!needNucleusBoundaries) setNucleusBoundaries(null);
      if (!needSpots) setSpots(null);

      if (
        !needTranscripts &&
        !needCellBoundaries &&
        !needNucleusBoundaries &&
        !needSpots
      ) {
        setSpatialError(null);
        return;
      }

      const isCurrent = () =>
        mountedRef.current &&
        gen === spatialGenRef.current &&
        !controller.signal.aborted;

      const handleLayerError = (err: unknown) => {
        if (!isCurrent() || isAbortError(err, controller.signal)) return;
        setSpatialError(toErrorMessage(err));
      };

      setSpatialError(null);

      if (needTranscripts) {
        void activeClient
          .getSpatialTranscripts(
            datasetId,
            {
              ...bbox,
              genes: settings.selectedGeneIds,
              minQv: settings.minQv,
            },
            controller.signal
          )
          .then((data) => {
            if (!isCurrent()) return;
            setTranscripts(data);
          })
          .catch(handleLayerError);
      }

      if (needCellBoundaries) {
        void activeClient
          .getSpatialBoundaries(
            datasetId,
            {
              kind: 'cell',
              ...bbox,
            },
            controller.signal
          )
          .then((data) => {
            if (!isCurrent()) return;
            setCellBoundaries(data);
          })
          .catch(handleLayerError);
      }

      if (needNucleusBoundaries) {
        void activeClient
          .getSpatialBoundaries(
            datasetId,
            {
              kind: 'nucleus',
              ...bbox,
            },
            controller.signal
          )
          .then((data) => {
            if (!isCurrent()) return;
            setNucleusBoundaries(data);
          })
          .catch(handleLayerError);
      }

      if (needSpots) {
        void activeClient
          .getSpatialSpots(
            datasetId,
            {
              ...bbox,
              inTissueOnly: settings.inTissueOnly,
              binResolution: settings.binResolution,
            },
            controller.signal
          )
          .then((data) => {
            if (!isCurrent()) return;
            setSpots(data);
          })
          .catch(handleLayerError);
      }
    },
    []
  );

  const connectInternal = useCallback(
    async (rawUrl: string, rawToken: string, silent: boolean): Promise<boolean> => {
      let validatedUrl: string;
      try {
        validatedUrl = validateLoopbackUrl(rawUrl.trim());
      } catch (err) {
        if (silent) {
          clearStoredSession();
        } else {
          setError(toErrorMessage(err));
        }
        return false;
      }

      const trimmedToken = rawToken.trim();
      if (!trimmedToken) {
        if (silent) {
          clearStoredSession();
        } else {
          setError('Bridge session token must be non-empty.');
        }
        return false;
      }

      connectAbortRef.current?.abort();
      const controller = new AbortController();
      connectAbortRef.current = controller;
      const seq = ++connectSeqRef.current;

      setConnecting(true);
      setBaseUrl(validatedUrl);
      if (!silent) {
        setError(null);
      }

      let nextClient: BridgeClient;
      try {
        nextClient = new BridgeClient(
          { baseUrl: validatedUrl, token: trimmedToken },
          fetchImpl
        );
      } catch (err) {
        if (seq === connectSeqRef.current && mountedRef.current) {
          setConnecting(false);
          if (silent) clearStoredSession();
          else setError(toErrorMessage(err));
        }
        return false;
      }

      try {
        const [nextHealth, nextDatasets] = await Promise.all([
          nextClient.getHealth(controller.signal),
          nextClient.listDatasets(controller.signal),
        ]);

        if (!mountedRef.current || seq !== connectSeqRef.current || controller.signal.aborted) {
          if (mountedRef.current && seq === connectSeqRef.current) {
            setConnecting(false);
          }
          return false;
        }

        pendingAutoConnectRef.current = null;
        writeStoredSession({ baseUrl: validatedUrl, token: trimmedToken });
        clientRef.current = nextClient;
        datasetsRef.current = nextDatasets;
        setClient(nextClient);
        setHealth(nextHealth);
        setDatasets(nextDatasets);
        setConnected(true);
        setConnecting(false);
        setError(null);
        return true;
      } catch (err) {
        if (isAbortError(err, controller.signal)) {
          if (mountedRef.current && seq === connectSeqRef.current) {
            setConnecting(false);
          }
          return false;
        }
        if (!mountedRef.current || seq !== connectSeqRef.current) {
          return false;
        }
        pendingAutoConnectRef.current = null;
        clearStoredSession();
        clientRef.current = null;
        datasetsRef.current = [];
        setClient(null);
        setHealth(null);
        setDatasets([]);
        setConnected(false);
        setConnecting(false);
        if (!silent) {
          setError(toErrorMessage(err));
        }
        return false;
      }
    },
    [fetchImpl]
  );

  const connect = useCallback(
    async (rawUrl: string, token: string): Promise<boolean> => {
      pendingAutoConnectRef.current = null;
      return connectInternal(rawUrl, token, false);
    },
    [connectInternal]
  );

  const disconnect = useCallback(() => {
    pendingAutoConnectRef.current = null;
    connectSeqRef.current += 1;
    connectAbortRef.current?.abort();
    connectAbortRef.current = null;
    clearStoredSession();
    resetSpatialState(null);

    clientRef.current = null;
    datasetsRef.current = [];
    setClient(null);
    setHealth(null);
    setDatasets([]);
    setConnected(false);
    setConnecting(false);
    setError(null);
  }, [resetSpatialState]);

  const refreshDatasets = useCallback(async (): Promise<BridgeDatasetInfo[]> => {
    const activeClient = clientRef.current;
    if (!activeClient) return [];
    const seq = connectSeqRef.current;
    try {
      const [nextHealth, nextDatasets] = await Promise.all([
        activeClient.getHealth(),
        activeClient.listDatasets(),
      ]);
      if (!mountedRef.current || seq !== connectSeqRef.current) return [];
      datasetsRef.current = nextDatasets;
      setHealth(nextHealth);
      setDatasets(nextDatasets);
      return nextDatasets;
    } catch (err) {
      if (mountedRef.current && seq === connectSeqRef.current) {
        setError(toErrorMessage(err));
      }
      return [];
    }
  }, []);

  const attachSpatialForBridgeDataset = useCallback(
    async (datasetId: string | null): Promise<void> => {
      resetSpatialState(datasetId);
      const activeClient = clientRef.current;
      if (!datasetId || !activeClient) {
        return;
      }

      const info = datasetsRef.current.find((d) => d.id === datasetId);
      if (info && !info.hasSpatial) {
        return;
      }

      const gen = spatialGenRef.current;
      const controller = new AbortController();
      summaryAbortRef.current = controller;
      setSpatialLoading(true);

      try {
        const summary = await activeClient.getSpatialSummary(datasetId, controller.signal);
        if (!mountedRef.current || gen !== spatialGenRef.current || controller.signal.aborted) {
          return;
        }
        const initialSettings = buildInitialSpatialSettings(summary);
        spatialSummaryRef.current = summary;
        spatialSettingsRef.current = initialSettings;
        setSpatialSummary(summary);
        setSpatialSettings(initialSettings);
        setSpatialLoading(false);

        if (summary.available && lastViewportRef.current) {
          fetchSpatialForViewport(lastViewportRef.current);
        }
      } catch (err) {
        if (
          !mountedRef.current ||
          gen !== spatialGenRef.current ||
          isAbortError(err, controller.signal)
        ) {
          return;
        }
        setSpatialError(toErrorMessage(err));
        setSpatialLoading(false);
      }
    },
    [fetchSpatialForViewport, resetSpatialState]
  );

  const updateViewport = useCallback(
    (camera: CameraState, viewW: number, viewH: number) => {
      const vp: ViewportSnapshot = {
        camera: { ...camera },
        viewW,
        viewH,
      };
      lastViewportRef.current = vp;
      if (viewW <= 0 || viewH <= 0) return;
      if (
        !clientRef.current ||
        !activeSpatialDatasetIdRef.current ||
        !spatialSummaryRef.current?.available
      ) {
        return;
      }

      clearDebounceTimer();
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        fetchSpatialForViewport(vp);
      }, debounceMs);
    },
    [clearDebounceTimer, debounceMs, fetchSpatialForViewport]
  );

  const clearPick = useCallback(() => {
    pickAbortRef.current?.abort();
    pickAbortRef.current = null;
    setPickState(null);
  }, []);

  const updateSpatialSettings = useCallback(
    (patch: Partial<SpatialLayerSettings>) => {
      const prev = spatialSettingsRef.current;
      const next: SpatialLayerSettings = {
        ...prev,
        ...patch,
      };
      spatialSettingsRef.current = next;
      setSpatialSettings(next);

      if (patch.binResolution !== undefined && patch.binResolution !== prev.binResolution) {
        clearPick();
      }

      const needsRefetch = FETCH_AFFECTING_KEYS.some((key) => patch[key] !== undefined);
      if (needsRefetch && lastViewportRef.current) {
        clearDebounceTimer();
        fetchSpatialForViewport(lastViewportRef.current);
      }
    },
    [clearDebounceTimer, clearPick, fetchSpatialForViewport]
  );

  const toggleGene = useCallback(
    (geneId: number) => {
      const prev = spatialSettingsRef.current;
      const exists = prev.selectedGeneIds.includes(geneId);
      const selectedGeneIds = exists
        ? prev.selectedGeneIds.filter((id) => id !== geneId)
        : [...prev.selectedGeneIds, geneId];

      let geneColorMap = prev.geneColorMap;
      if (!exists && !geneColorMap.has(geneId)) {
        geneColorMap = new Map(geneColorMap);
        const paletteIdx =
          spatialSummaryRef.current?.genes.findIndex((g) => g.id === geneId) ?? geneId;
        const safeIdx = paletteIdx >= 0 ? paletteIdx : geneId;
        geneColorMap.set(geneId, [
          ...SPATIAL_GENE_PALETTE[safeIdx % SPATIAL_GENE_PALETTE.length],
        ]);
      }

      updateSpatialSettings({ selectedGeneIds, geneColorMap });
    },
    [updateSpatialSettings]
  );

  const selectTop5Genes = useCallback(() => {
    const summary = spatialSummaryRef.current;
    if (!summary) return;
    const prev = spatialSettingsRef.current;
    const geneColorMap = new Map(prev.geneColorMap);
    const top5 = summary.genes.slice(0, 5);
    top5.forEach((gene, idx) => {
      if (!geneColorMap.has(gene.id)) {
        geneColorMap.set(gene.id, [
          ...SPATIAL_GENE_PALETTE[idx % SPATIAL_GENE_PALETTE.length],
        ]);
      }
    });
    updateSpatialSettings({
      selectedGeneIds: top5.map((g) => g.id),
      geneColorMap,
    });
  }, [updateSpatialSettings]);

  const clearGenes = useCallback(() => {
    updateSpatialSettings({ selectedGeneIds: [] });
  }, [updateSpatialSettings]);

  const setGeneColor = useCallback((geneId: number, rgb: [number, number, number]) => {
    const prev = spatialSettingsRef.current;
    const nextMap = new Map(prev.geneColorMap);
    nextMap.set(geneId, [rgb[0], rgb[1], rgb[2]]);
    const next: SpatialLayerSettings = { ...prev, geneColorMap: nextMap };
    spatialSettingsRef.current = next;
    setSpatialSettings(next);
  }, []);

  const pickAt = useCallback(
    async (
      slideX: number,
      slideY: number,
      screenX: number,
      screenY: number,
      zoom: number
    ): Promise<SpatialPickResult | null> => {
      const activeClient = clientRef.current;
      const datasetId = activeSpatialDatasetIdRef.current;
      const summary = spatialSummaryRef.current;
      if (!activeClient || !datasetId || !summary?.available) {
        return null;
      }

      pickAbortRef.current?.abort();
      const controller = new AbortController();
      pickAbortRef.current = controller;
      const gen = spatialGenRef.current;
      const radiusPx = Math.max(12, 24 / Math.max(zoom, 0.05));

      try {
        const result = await activeClient.pickSpatial(
          datasetId,
          slideX,
          slideY,
          radiusPx,
          spatialSettingsRef.current.binResolution,
          controller.signal
        );
        if (!mountedRef.current || gen !== spatialGenRef.current || controller.signal.aborted) {
          return null;
        }
        setPickState({ screenX, screenY, result });
        return result;
      } catch (err) {
        if (
          !mountedRef.current ||
          gen !== spatialGenRef.current ||
          isAbortError(err, controller.signal)
        ) {
          return null;
        }
        setSpatialError(toErrorMessage(err));
        return null;
      }
    },
    []
  );

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  // Auto-connect from URL hash fragment (scrubbing immediately) or sessionStorage.
  // Cache the parsed intent so React 18 <StrictMode> remount can cleanly retry after
  // Mount 1's simulated unmount aborts the first attempt.
  useEffect(() => {
    mountedRef.current = true;
    if (!autoConnect) {
      return () => {
        mountedRef.current = false;
      };
    }

    if (!autoConnectParsedRef.current) {
      autoConnectParsedRef.current = true;

      const rawHash = window.location.hash;
      if (rawHash && rawHash.includes('bridge=')) {
        let parsed: { baseUrl?: string; token: string } | null = null;
        let parseError: string | null = null;
        try {
          parsed = parseBridgeHashFragment(rawHash);
        } catch (err) {
          parseError = toErrorMessage(err);
        }

        if (parsed || parseError) {
          // Scrub hash fragment immediately so the session token never remains in history or Referer.
          window.history.replaceState(
            null,
            '',
            `${window.location.pathname}${window.location.search}`
          );
        }

        if (parseError) {
          setError(parseError);
        } else if (parsed) {
          let targetUrl: string;
          try {
            targetUrl = parsed.baseUrl ?? validateLoopbackUrl(window.location.origin);
            pendingAutoConnectRef.current = {
              baseUrl: targetUrl,
              token: parsed.token,
              silent: false,
            };
          } catch (err) {
            setError(toErrorMessage(err));
          }
        }
      } else {
        const stored = readStoredSession();
        if (stored) {
          pendingAutoConnectRef.current = {
            baseUrl: stored.baseUrl,
            token: stored.token,
            silent: true,
          };
        }
      }
    }

    const intent = pendingAutoConnectRef.current;
    if (
      intent &&
      !clientRef.current &&
      (!connectAbortRef.current || connectAbortRef.current.signal.aborted)
    ) {
      void connectInternal(intent.baseUrl, intent.token, intent.silent);
    }

    return () => {
      mountedRef.current = false;
    };
  }, [autoConnect, connectInternal]);

  // Abort pending timers and requests on unmount
  useEffect(() => {
    return () => {
      mountedRef.current = false;
      connectAbortRef.current?.abort();
      abortSpatialRequests();
    };
  }, [abortSpatialRequests]);

  return {
    baseUrl,
    client,
    health,
    datasets,
    connected,
    connecting,
    error,
    activeSpatialDatasetId,
    spatialSummary,
    spatialSettings,
    transcripts,
    cellBoundaries,
    nucleusBoundaries,
    spots,
    pickState,
    spatialLoading,
    spatialError,
    connect,
    disconnect,
    refreshDatasets,
    attachSpatialForBridgeDataset,
    updateViewport,
    updateSpatialSettings,
    toggleGene,
    selectTop5Genes,
    clearGenes,
    setGeneColor,
    pickAt,
    clearPick,
    clearError,
  };
}
