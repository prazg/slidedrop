import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { StrictMode, createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockOverlaySpies = vi.hoisted(() => {
  const calls: string[] = [];
  return {
    calls,
    clearData: vi.fn(() => {
      calls.push('clearData');
    }),
    render: vi.fn(() => {
      calls.push('render');
    }),
    dispose: vi.fn(() => {
      calls.push('dispose');
    }),
    resize: vi.fn(),
    setCamera: vi.fn(),
    setOptions: vi.fn(),
    setTranscripts: vi.fn(),
    setCellBoundaries: vi.fn(),
    setNucleusBoundaries: vi.fn(),
    setSpots: vi.fn(),
  };
});

vi.mock('../../src/renderer/spatialOverlay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/spatialOverlay')>();
  class MockWebGLSpatialOverlay {
    resize = mockOverlaySpies.resize;
    setCamera = mockOverlaySpies.setCamera;
    setOptions = mockOverlaySpies.setOptions;
    setTranscripts = mockOverlaySpies.setTranscripts;
    setCellBoundaries = mockOverlaySpies.setCellBoundaries;
    setNucleusBoundaries = mockOverlaySpies.setNucleusBoundaries;
    setSpots = mockOverlaySpies.setSpots;
    clearData = mockOverlaySpies.clearData;
    render = mockOverlaySpies.render;
    dispose = mockOverlaySpies.dispose;
  }
  return {
    ...actual,
    WebGLSpatialOverlay: MockWebGLSpatialOverlay,
  };
});
import type {
  BridgeDatasetInfo,
  BridgeHealth,
  SlideSource,
  SpatialPickResult,
  SpatialSummary,
} from '../../src/core/types';
import { TileCache } from '../../src/core/tileCache';
import {
  BRIDGE_SESSION_STORAGE_KEY,
  useBridgeStore,
  type SpatialLayerSettings,
} from '../../src/state/bridgeStore';
import { BridgeModal } from '../../src/ui/BridgeModal';
import { DatasetDrawer } from '../../src/ui/DatasetDrawer';
import { InspectPopover } from '../../src/ui/InspectPopover';
import { InspectorPanel } from '../../src/ui/InspectorPanel';
import { SpatialTab } from '../../src/ui/SpatialTab';
import { TopBar } from '../../src/ui/TopBar';
import { ViewportCanvas, type ViewportCanvasHandle } from '../../src/ui/ViewportCanvas';

function makeHealth(overrides: Partial<BridgeHealth> = {}): BridgeHealth {
  return {
    status: 'ok',
    version: '0.2.0',
    pid: 12345,
    readers: {
      czi: { available: true, backend: 'pylibCZIrw' },
      isyntax: { available: false, backend: null, installHint: 'pip install pyisyntax' },
      vsi: { available: false, backend: null, installHint: 'Install bioformats / java' },
      openslide: { available: true, backend: 'openslide-python' },
      tiff: { available: true, backend: 'tifffile' },
      raster: { available: true, backend: 'pillow' },
      duckdb: { available: true, backend: 'duckdb' },
    },
    allowedRootsCount: 1,
    datasetCount: 2,
    ...overrides,
  };
}

function makeDatasets(): BridgeDatasetInfo[] {
  return [
    {
      id: 'xenium-1',
      label: 'Xenium Breast Cancer',
      formatLabel: 'Xenium',
      kind: 'xenium-run',
      readerAvailable: true,
      hasSpatial: true,
      spatialKind: 'xenium',
    },
    {
      id: 'czi-1',
      label: 'Zeiss Sample.czi',
      formatLabel: 'Zeiss CZI',
      kind: 'single-slide',
      readerAvailable: true,
      hasSpatial: false,
    },
  ];
}

function makeXeniumSummary(overrides: Partial<SpatialSummary> = {}): SpatialSummary {
  return {
    kind: 'xenium',
    available: true,
    hasTranscripts: true,
    hasCellBoundaries: true,
    hasNucleusBoundaries: true,
    hasSpots: false,
    totalTranscripts: 98104,
    totalCells: 1200,
    totalSpots: 0,
    mppX: 0.2125,
    mppY: 0.2125,
    genes: [
      { id: 0, name: 'EPCAM', count: 14200 },
      { id: 1, name: 'CD3E', count: 9800 },
      { id: 2, name: 'CD8A', count: 8400 },
      { id: 3, name: 'MS4A1', count: 6100 },
      { id: 4, name: 'ACTA2', count: 5400 },
      { id: 5, name: 'COL1A1', count: 3900 },
      { id: 6, name: 'CD68', count: 2700 },
    ],
    ...overrides,
  };
}

function makeVisiumHdSummary(): SpatialSummary {
  return {
    kind: 'visium-hd',
    available: true,
    hasTranscripts: false,
    hasCellBoundaries: false,
    hasNucleusBoundaries: false,
    hasSpots: true,
    totalTranscripts: 0,
    totalCells: 0,
    totalSpots: 48200,
    mppX: 0.27,
    mppY: 0.27,
    binResolutions: ['square_016um', 'square_008um', 'square_002um'],
    activeBinResolution: 'square_016um',
    genes: [],
  };
}

function encodeTranscriptsPayload(count = 2): ArrayBuffer {
  const headerSize = 16;
  const buf = new ArrayBuffer(headerSize + count * 10);
  const view = new DataView(buf);
  // MAGIC_SDTR = 'SDTR'
  view.setUint8(0, 0x53);
  view.setUint8(1, 0x44);
  view.setUint8(2, 0x54);
  view.setUint8(3, 0x52);
  view.setUint16(4, 1, true); // version
  view.setUint16(6, 0, true); // flags
  view.setUint32(8, count, true); // returnedCount
  view.setUint32(12, count, true); // totalInViewport
  // Planar arrays: x (Float32), y (Float32), geneIdx (Uint16)
  let off = headerSize;
  for (let i = 0; i < count; i++) {
    view.setFloat32(off, 100 + i * 10, true);
    off += 4;
  }
  for (let i = 0; i < count; i++) {
    view.setFloat32(off, 200 + i * 10, true);
    off += 4;
  }
  for (let i = 0; i < count; i++) {
    view.setUint16(off, i, true);
    off += 2;
  }
  return buf;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('useBridgeStore token hygiene & lifecycle', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('auto-connects from hash fragment #bridge=1&token=secret-tok, scrubs hash via history.replaceState, persists to sessionStorage only, never localStorage', async () => {
    window.history.replaceState(null, '', '/viewer?foo=1#bridge=1&token=secret-tok&url=http://127.0.0.1:8765');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    const health = makeHealth();
    const datasets = makeDatasets();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer secret-tok');
      if (url.endsWith('/api/health')) return jsonResponse(health);
      if (url.endsWith('/api/datasets')) return jsonResponse(datasets);
      return jsonResponse({ error: 'not found' }, 404);
    });

    const { result } = renderHook(() => useBridgeStore({ fetchImpl: fetchMock as typeof fetch }));

    await waitFor(() => {
      expect(result.current.connected).toBe(true);
    });

    expect(window.location.hash).toBe('');
    expect(replaceSpy).toHaveBeenCalledWith(null, '', '/viewer?foo=1');
    expect(window.sessionStorage.getItem(BRIDGE_SESSION_STORAGE_KEY)).toBe(
      JSON.stringify({ baseUrl: 'http://127.0.0.1:8765', token: 'secret-tok' })
    );
    expect(window.localStorage.length).toBe(0);
    expect(result.current.health?.version).toBe('0.2.0');
    expect(result.current.datasets).toHaveLength(2);
  });

  it('aborts in-flight getSpatialTranscripts and discards late-resolving buffer when switching away (Review Focus #5)', async () => {
    const health = makeHealth();
    const datasets = makeDatasets();
    const summary = makeXeniumSummary();

    let capturedSignal: AbortSignal | undefined;
    let resolveTranscripts!: (res: Response) => void;
    const transcriptsPromise = new Promise<Response>((resolve) => {
      resolveTranscripts = resolve;
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/health')) return jsonResponse(health);
      if (url.endsWith('/api/datasets')) return jsonResponse(datasets);
      if (url.includes('/spatial/summary')) return jsonResponse(summary);
      if (url.includes('/spatial/transcripts')) {
        capturedSignal = init?.signal ?? undefined;
        return transcriptsPromise;
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const { result } = renderHook(() =>
      useBridgeStore({
        fetchImpl: fetchMock as typeof fetch,
        debounceMs: 0,
        autoConnect: false,
      })
    );

    await act(async () => {
      await result.current.connect('http://127.0.0.1:8765', 'tok-123');
    });

    await act(async () => {
      await result.current.attachSpatialForBridgeDataset('xenium-1');
    });

    expect(result.current.spatialSummary?.kind).toBe('xenium');
    expect(result.current.spatialSettings.selectedGeneIds).toEqual([0, 1, 2, 3, 4]);

    // Trigger viewport spatial transcripts fetch
    act(() => {
      result.current.updateViewport(
        { centerX: 500, centerY: 500, zoom: 1, rotationRad: 0 },
        800,
        600
      );
    });

    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);
    });

    // Switch away from the bridge dataset while transcripts fetch is still in-flight
    await act(async () => {
      await result.current.attachSpatialForBridgeDataset(null);
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(result.current.spatialSummary).toBeNull();
    expect(result.current.transcripts).toBeNull();

    // Now resolve the late transcripts response — state MUST remain null!
    await act(async () => {
      resolveTranscripts(
        new Response(encodeTranscriptsPayload(2), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.transcripts).toBeNull();
    expect(result.current.spatialSummary).toBeNull();
  });

  it('clears stale sessionStorage credentials when silent auto-reconnect returns 401', async () => {
    window.sessionStorage.setItem(
      BRIDGE_SESSION_STORAGE_KEY,
      JSON.stringify({ baseUrl: 'http://127.0.0.1:8765', token: 'expired-tok' })
    );

    const fetchMock = vi.fn(async () => jsonResponse({ error: 'unauthorized' }, 401));
    const { result } = renderHook(() => useBridgeStore({ fetchImpl: fetchMock as typeof fetch }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
      expect(window.sessionStorage.getItem(BRIDGE_SESSION_STORAGE_KEY)).toBeNull();
    });
    expect(result.current.connected).toBe(false);
    expect(window.localStorage.length).toBe(0);
  });

  it('auto-connects cleanly from #bridge=1&token=strict-tok under React <StrictMode>', async () => {
    window.history.replaceState(
      null,
      '',
      '/?mode=dev#bridge=1&token=strict-tok&url=http://127.0.0.1:8765'
    );

    const health = makeHealth();
    const datasets = makeDatasets();
    const abortAwareFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      return new Promise<Response>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        signal?.addEventListener('abort', onAbort, { once: true });
        queueMicrotask(() => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const url = String(input);
          if (url.endsWith('/api/health')) resolve(jsonResponse(health));
          else if (url.endsWith('/api/datasets')) resolve(jsonResponse(datasets));
          else resolve(jsonResponse({ error: 'not found' }, 404));
        });
      });
    });

    const { result } = renderHook(
      () => useBridgeStore({ fetchImpl: abortAwareFetch as typeof fetch }),
      { wrapper: StrictMode }
    );

    await waitFor(() => {
      expect(result.current.connected).toBe(true);
    });
    expect(result.current.connecting).toBe(false);
    expect(window.location.hash).toBe('');
    expect(window.sessionStorage.getItem(BRIDGE_SESSION_STORAGE_KEY)).toBe(
      JSON.stringify({ baseUrl: 'http://127.0.0.1:8765', token: 'strict-tok' })
    );
    expect(window.localStorage.length).toBe(0);
  });

  it('disconnect() aborts in-flight spatial requests and clears session and spatial state', async () => {
    const health = makeHealth();
    const datasets = makeDatasets();
    const summary = makeXeniumSummary();
    let transcriptSignal: AbortSignal | undefined;
    let resolveTranscripts!: (res: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/health')) return jsonResponse(health);
      if (url.endsWith('/api/datasets')) return jsonResponse(datasets);
      if (url.includes('/spatial/summary')) return jsonResponse(summary);
      if (url.includes('/spatial/transcripts')) {
        transcriptSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveTranscripts = resolve;
        });
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const { result } = renderHook(() =>
      useBridgeStore({
        fetchImpl: fetchMock as typeof fetch,
        debounceMs: 0,
        autoConnect: false,
      })
    );

    await act(async () => {
      await result.current.connect('http://127.0.0.1:8765', 'tok-disc');
      await result.current.attachSpatialForBridgeDataset('xenium-1');
    });

    act(() => {
      result.current.updateViewport(
        { centerX: 500, centerY: 500, zoom: 1, rotationRad: 0 },
        800,
        600
      );
    });

    await waitFor(() => {
      expect(transcriptSignal).toBeDefined();
    });

    act(() => {
      result.current.disconnect();
    });

    expect(transcriptSignal?.aborted).toBe(true);
    expect(result.current.connected).toBe(false);
    expect(result.current.health).toBeNull();
    expect(result.current.datasets).toEqual([]);
    expect(result.current.spatialSummary).toBeNull();
    expect(result.current.transcripts).toBeNull();
    expect(result.current.pickState).toBeNull();
    expect(window.sessionStorage.getItem(BRIDGE_SESSION_STORAGE_KEY)).toBeNull();

    await act(async () => {
      resolveTranscripts(
        new Response(encodeTranscriptsPayload(2), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      );
      await Promise.resolve();
    });
    expect(result.current.transcripts).toBeNull();
  });

  it('rapid pan aborts prior viewport fetch and discards late-resolving response', async () => {
    const health = makeHealth();
    const datasets = makeDatasets();
    const summary = makeXeniumSummary();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/health')) return jsonResponse(health);
      if (url.endsWith('/api/datasets')) return jsonResponse(datasets);
      if (url.includes('/spatial/summary')) return jsonResponse(summary);
      if (url.includes('/spatial/transcripts')) {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const { result } = renderHook(() =>
      useBridgeStore({
        fetchImpl: fetchMock as typeof fetch,
        debounceMs: 0,
        autoConnect: false,
      })
    );

    await act(async () => {
      await result.current.connect('http://127.0.0.1:8765', 'tok-pan');
      await result.current.attachSpatialForBridgeDataset('xenium-1');
    });

    act(() => {
      result.current.updateViewport(
        { centerX: 500, centerY: 500, zoom: 1, rotationRad: 0 },
        800,
        600
      );
    });
    await waitFor(() => expect(resolvers).toHaveLength(1));

    act(() => {
      result.current.updateViewport(
        { centerX: 2500, centerY: 2500, zoom: 1, rotationRad: 0 },
        800,
        600
      );
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));

    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);

    // Resolve second viewport first (count = 3), then stale first viewport (count = 1)
    await act(async () => {
      resolvers[1](
        new Response(encodeTranscriptsPayload(3), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.transcripts?.returnedCount).toBe(3);

    await act(async () => {
      resolvers[0](
        new Response(encodeTranscriptsPayload(1), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.transcripts?.returnedCount).toBe(3);
  });

  it('clears lastViewportRef when switching bridge:A -> bridge:B so Slide B does not query with Slide A bbox', async () => {
    const health = makeHealth();
    const datasets: BridgeDatasetInfo[] = [
      {
        id: 'xenium-a',
        label: 'Xenium A',
        formatLabel: 'Xenium',
        kind: 'xenium-run',
        readerAvailable: true,
        hasSpatial: true,
        spatialKind: 'xenium',
      },
      {
        id: 'xenium-b',
        label: 'Xenium B',
        formatLabel: 'Xenium',
        kind: 'xenium-run',
        readerAvailable: true,
        hasSpatial: true,
        spatialKind: 'xenium',
      },
    ];
    const summary = makeXeniumSummary();
    const transcriptUrls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/health')) return jsonResponse(health);
      if (url.endsWith('/api/datasets')) return jsonResponse(datasets);
      if (url.includes('/spatial/summary')) return jsonResponse(summary);
      if (url.includes('/spatial/transcripts')) {
        transcriptUrls.push(url);
        return new Response(encodeTranscriptsPayload(2), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const { result } = renderHook(() =>
      useBridgeStore({
        fetchImpl: fetchMock as typeof fetch,
        debounceMs: 0,
        autoConnect: false,
      })
    );

    await act(async () => {
      await result.current.connect('http://127.0.0.1:8765', 'tok-ab');
      await result.current.attachSpatialForBridgeDataset('xenium-a');
    });

    act(() => {
      result.current.updateViewport(
        { centerX: 5000, centerY: 5000, zoom: 1, rotationRad: 0 },
        800,
        600
      );
    });
    await waitFor(() => expect(transcriptUrls).toHaveLength(1));
    expect(transcriptUrls[0]).toContain('/xenium-a/');

    // Switch to Slide B without sending a new updateViewport — must NOT query Slide B with Slide A bbox
    await act(async () => {
      await result.current.attachSpatialForBridgeDataset('xenium-b');
      await Promise.resolve();
    });
    expect(transcriptUrls).toHaveLength(1);
    expect(transcriptUrls.some((u) => u.includes('/xenium-b/'))).toBe(false);
  });

  it('aborts in-flight pickAt and clears pickState when binResolution changes', async () => {
    const health = makeHealth();
    const datasets: BridgeDatasetInfo[] = [
      {
        id: 'vhd-1',
        label: 'Visium HD',
        formatLabel: 'Visium HD',
        kind: 'visium-run',
        readerAvailable: true,
        hasSpatial: true,
        spatialKind: 'visium-hd',
      },
    ];
    let pickSignal: AbortSignal | undefined;
    let resolvePick!: (res: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/health')) return jsonResponse(health);
      if (url.endsWith('/api/datasets')) return jsonResponse(datasets);
      if (url.includes('/spatial/summary')) return jsonResponse(makeVisiumHdSummary());
      if (url.includes('/spatial/pick')) {
        pickSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolvePick = resolve;
        });
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const { result } = renderHook(() =>
      useBridgeStore({
        fetchImpl: fetchMock as typeof fetch,
        debounceMs: 0,
        autoConnect: false,
      })
    );

    await act(async () => {
      await result.current.connect('http://127.0.0.1:8765', 'tok-pick');
      await result.current.attachSpatialForBridgeDataset('vhd-1');
    });

    let pickPromise!: Promise<SpatialPickResult | null>;
    act(() => {
      pickPromise = result.current.pickAt(100, 100, 200, 200, 1);
    });
    await waitFor(() => expect(pickSignal).toBeDefined());
    expect(pickSignal?.aborted).toBe(false);

    act(() => {
      result.current.updateSpatialSettings({ binResolution: 'square_008um' });
    });
    expect(pickSignal?.aborted).toBe(true);
    expect(result.current.pickState).toBeNull();

    await act(async () => {
      resolvePick(jsonResponse({ kind: 'spot', id: 'late', x: 100, y: 100, inTissue: true }));
      await pickPromise;
    });
    expect(result.current.pickState).toBeNull();
  });
});

describe('BridgeModal', () => {
  it('rejects non-loopback URL (https://evil.example) with a clear error', async () => {
    const onConnect = vi.fn(async () => true);
    render(
      <BridgeModal
        open={true}
        onClose={vi.fn()}
        connected={false}
        connecting={false}
        baseUrl="http://127.0.0.1:8765"
        health={null}
        error={null}
        onConnect={onConnect}
        onDisconnect={vi.fn()}
      />
    );

    expect(screen.getByTestId('bridge-modal')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('bridge-url-input'), {
      target: { value: 'https://evil.example' },
    });
    fireEvent.change(screen.getByTestId('bridge-token-input'), {
      target: { value: 'abc-token' },
    });
    fireEvent.click(screen.getByTestId('bridge-connect-btn'));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/127\.0\.0\.1|localhost|loopback/i);
    });
    expect(onConnect).not.toHaveBeenCalled();
  });

  it('renders reader capability pills with backend names and install hints when connected', () => {
    render(
      <BridgeModal
        open={true}
        onClose={vi.fn()}
        connected={true}
        connecting={false}
        baseUrl="http://127.0.0.1:8765"
        health={makeHealth()}
        error={null}
        onConnect={vi.fn(async () => true)}
        onDisconnect={vi.fn()}
      />
    );

    expect(screen.getByTestId('bridge-disconnect-btn')).toBeInTheDocument();
    expect(screen.getByText('CZI')).toBeInTheDocument();
    expect(screen.getByText('pylibCZIrw')).toBeInTheDocument();
    expect(screen.getByText('iSyntax')).toBeInTheDocument();
    expect(screen.getByText('pip install pyisyntax')).toBeInTheDocument();
    expect(screen.getByText('VSI')).toBeInTheDocument();
    expect(screen.getByText('OpenSlide')).toBeInTheDocument();
    expect(screen.getByText('TIFF')).toBeInTheDocument();
    expect(screen.getByText('Raster')).toBeInTheDocument();
    expect(screen.getByText('DuckDB')).toBeInTheDocument();
    expect(
      screen.getByText(/uv run --project bridge slidedrop-bridge serve/i)
    ).toBeInTheDocument();
  });
});

describe('SpatialTab', () => {
  function makeSettings(overrides: Partial<SpatialLayerSettings> = {}): SpatialLayerSettings {
    return {
      showTranscripts: true,
      showCellBoundaries: false,
      showNucleusBoundaries: false,
      showSpots: false,
      selectedGeneIds: [0, 1, 2, 3, 4],
      geneColorMap: new Map<number, [number, number, number]>([
        [0, [239, 68, 68]],
        [1, [59, 130, 246]],
        [2, [16, 185, 129]],
        [3, [245, 158, 11]],
        [4, [168, 85, 247]],
      ]),
      minQv: 20,
      pointSizePx: 6,
      transcriptOpacity: 0.9,
      boundaryOpacity: 0.75,
      spotOpacity: 0.85,
      inTissueOnly: true,
      binResolution: undefined,
      ...overrides,
    };
  }

  it('filters genes via gene-search, supports Top 5 / Clear, and updates qv-slider', () => {
    const onUpdateSettings = vi.fn();
    const onToggleGene = vi.fn();
    const onSelectTop5Genes = vi.fn();
    const onClearGenes = vi.fn();

    render(
      <SpatialTab
        summary={makeXeniumSummary()}
        settings={makeSettings()}
        transcripts={{
          returnedCount: 18420,
          totalInViewport: 98104,
          subsampled: true,
          x: new Float32Array(0),
          y: new Float32Array(0),
          geneIdx: new Uint16Array(0),
        }}
        cellBoundaries={null}
        nucleusBoundaries={null}
        spots={null}
        onUpdateSettings={onUpdateSettings}
        onToggleGene={onToggleGene}
        onSelectTop5Genes={onSelectTop5Genes}
        onClearGenes={onClearGenes}
        onSetGeneColor={vi.fn()}
      />
    );

    expect(screen.getByTestId('spatial-counts')).toHaveTextContent(
      /18,420 \/ 98,104 transcripts \(LOD\)/i
    );

    const search = screen.getByTestId('gene-search');
    fireEvent.change(search, { target: { value: 'CD' } });
    expect(screen.getByText('CD3E')).toBeInTheDocument();
    expect(screen.getByText('CD8A')).toBeInTheDocument();
    expect(screen.getByText('CD68')).toBeInTheDocument();
    expect(screen.queryByText('EPCAM')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Top 5/i }));
    expect(onSelectTop5Genes).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /^Clear$/i }));
    expect(onClearGenes).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByTestId('qv-slider'), { target: { value: '30' } });
    expect(onUpdateSettings).toHaveBeenCalledWith({ minQv: 30 });
  });

  it('switches Visium HD bin-resolution-select', () => {
    const onUpdateSettings = vi.fn();
    render(
      <SpatialTab
        summary={makeVisiumHdSummary()}
        settings={makeSettings({
          showTranscripts: false,
          showSpots: true,
          selectedGeneIds: [],
          binResolution: 'square_016um',
        })}
        transcripts={null}
        cellBoundaries={null}
        nucleusBoundaries={null}
        spots={null}
        onUpdateSettings={onUpdateSettings}
        onToggleGene={vi.fn()}
        onSelectTop5Genes={vi.fn()}
        onClearGenes={vi.fn()}
        onSetGeneColor={vi.fn()}
      />
    );

    const select = screen.getByTestId('bin-resolution-select') as HTMLSelectElement;
    expect(select.value).toBe('square_016um');
    fireEvent.change(select, { target: { value: 'square_008um' } });
    expect(onUpdateSettings).toHaveBeenCalledWith({ binResolution: 'square_008um' });
    expect(screen.getByTestId('toggle-spots')).toBeInTheDocument();
  });

  it('displays uncalibrated warning banner when summary.available is false', () => {
    render(
      <SpatialTab
        summary={makeXeniumSummary({
          available: false,
          warning: 'Legacy csv.gz transcripts detected — uncalibrated without Parquet export.',
        })}
        settings={makeSettings({ showTranscripts: false })}
        transcripts={null}
        cellBoundaries={null}
        nucleusBoundaries={null}
        spots={null}
        onUpdateSettings={vi.fn()}
        onToggleGene={vi.fn()}
        onSelectTop5Genes={vi.fn()}
        onClearGenes={vi.fn()}
        onSetGeneColor={vi.fn()}
      />
    );

    expect(
      screen.getByText(/Legacy csv\.gz transcripts detected/i)
    ).toBeInTheDocument();
    expect(screen.getByTestId('toggle-transcripts')).toBeDisabled();
  });
});

describe('InspectPopover', () => {
  it('renders Xenium cell ID, areas, transcript count, and top expressed genes', () => {
    const pick: { screenX: number; screenY: number; result: SpatialPickResult } = {
      screenX: 300,
      screenY: 220,
      result: {
        kind: 'cell',
        id: 'cell-4209',
        x: 1500,
        y: 2200,
        transcriptCount: 84,
        cellAreaUm2: 142.6,
        nucleusAreaUm2: 48.2,
        topGenes: [
          { name: 'EPCAM', count: 22 },
          { name: 'CD3E', count: 14 },
          { name: 'ACTA2', count: 6 },
        ],
      },
    };

    const onClose = vi.fn();
    render(
      <InspectPopover
        pick={pick}
        viewportWidth={800}
        viewportHeight={600}
        onClose={onClose}
      />
    );

    const card = screen.getByTestId('inspect-popover');
    expect(card).toHaveTextContent('Cell cell-4209');
    expect(card).toHaveTextContent('84');
    expect(card).toHaveTextContent('142.6');
    expect(card).toHaveTextContent('48.2');
    expect(card).toHaveTextContent('EPCAM');
    expect(card).toHaveTextContent('22');
    expect(card).toHaveTextContent('CD3E');

    fireEvent.click(screen.getByRole('button', { name: /Close inspect popover/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders Visium spot details and empty none state, and stops pointer propagation', () => {
    const parentPointerDown = vi.fn();
    const { rerender } = render(
      <div onPointerDown={parentPointerDown}>
        <InspectPopover
          pick={{
            screenX: 790,
            screenY: 590,
            result: {
              kind: 'spot',
              id: 'AAACAAGTATCTCCCA-1',
              x: 4200,
              y: 3800,
              arrayRow: 50,
              arrayCol: 102,
              inTissue: true,
            },
          }}
          viewportWidth={800}
          viewportHeight={600}
          onClose={vi.fn()}
        />
      </div>
    );

    const spotCard = screen.getByTestId('inspect-popover');
    expect(spotCard).toHaveTextContent('Spot AAACAAGTATCTCCCA-1');
    expect(spotCard).toHaveTextContent('(50, 102)');
    expect(spotCard).toHaveTextContent('Yes');
    fireEvent.pointerDown(spotCard);
    expect(parentPointerDown).not.toHaveBeenCalled();

    rerender(
      <InspectPopover
        pick={{
          screenX: 10,
          screenY: 10,
          result: { kind: 'none', x: 100, y: 100 },
        }}
        viewportWidth={800}
        viewportHeight={600}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByTestId('inspect-popover')).toHaveTextContent(
      /No cell or spot within radius/i
    );
  });
});

describe('TopBar, DatasetDrawer, InspectorPanel, and ViewportCanvas spatial wiring', () => {
  const minimalSource: SlideSource = {
    id: 'bridge:xenium-1',
    engine: 'local-bridge',
    metadata: {
      name: 'Xenium Breast Cancer',
      formatLabel: 'Xenium',
      width: 4000,
      height: 3000,
      levels: [
        {
          level: 0,
          width: 4000,
          height: 3000,
          tileWidth: 256,
          tileHeight: 256,
          downsample: 1,
          cols: 16,
          rows: 12,
        },
      ],
      renderMode: 'fluorescence',
      dtype: 'uint16',
      channels: [{ index: 0, name: 'DAPI', defaultColor: [0, 128, 255] }],
      sizeZ: 1,
      sizeT: 1,
      mppX: 0.2125,
      mppY: 0.2125,
      associatedImages: [],
      properties: {},
    },
    getTile: vi.fn(async () => ({
      width: 256,
      height: 256,
      channels: 1 as const,
      dtype: 'uint16' as const,
      data: new Uint16Array(256 * 256),
      byteLength: 256 * 256 * 2,
    })),
    getThumbnail: vi.fn(async () => null),
    close: vi.fn(async () => {}),
  };

  it('shows Bridge status and Inspect tool in TopBar when spatial overlays are active', () => {
    const onOpenBridgeModal = vi.fn();
    const onToolChange = vi.fn();
    const coi = {
      isolated: true,
      offlineReady: false,
      serviceWorkerSupported: false,
      reloadAttempted: false,
    };

    const { rerender } = render(
      <TopBar
        source={minimalSource}
        coiStatus={coi}
        tool="pan"
        measurementCount={0}
        bridgeConnected={false}
        hasSpatialOverlays={false}
        onGoHome={vi.fn()}
        onOpenFiles={vi.fn()}
        onOpenFolder={vi.fn()}
        onOpenBridgeModal={onOpenBridgeModal}
        onToolChange={onToolChange}
        onFit={vi.fn()}
        onZoomOneToOne={vi.fn()}
        onRotate90={vi.fn()}
        onSnapshot={vi.fn()}
        onClearMeasurements={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />
    );

    expect(screen.getByTestId('bridge-btn')).toHaveTextContent(/^Bridge$/);
    expect(screen.queryByTestId('tool-inspect')).not.toBeInTheDocument();

    rerender(
      <TopBar
        source={minimalSource}
        coiStatus={coi}
        tool="pan"
        measurementCount={0}
        bridgeConnected={true}
        hasSpatialOverlays={true}
        onGoHome={vi.fn()}
        onOpenFiles={vi.fn()}
        onOpenFolder={vi.fn()}
        onOpenBridgeModal={onOpenBridgeModal}
        onToolChange={onToolChange}
        onFit={vi.fn()}
        onZoomOneToOne={vi.fn()}
        onRotate90={vi.fn()}
        onSnapshot={vi.fn()}
        onClearMeasurements={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />
    );

    expect(screen.getByTestId('bridge-btn')).toHaveTextContent(/Bridge · 127\.0\.0\.1/);
    fireEvent.click(screen.getByTestId('tool-inspect'));
    expect(onToolChange).toHaveBeenCalledWith('inspect');
    fireEvent.click(screen.getByTestId('bridge-btn'));
    expect(onOpenBridgeModal).toHaveBeenCalledTimes(1);
  });

  it('lists bridge datasets with unavailable installHint and upgrades unsupported .czi card in DatasetDrawer', () => {
    const onSelectBridgeDataset = vi.fn();
    const onOpenBridgeModal = vi.fn();
    render(
      <DatasetDrawer
        datasets={[]}
        unsupported={[
          {
            path: 'sample.czi',
            extension: '.czi',
            formatName: 'Zeiss CZI',
            reason: 'Browser cannot decode CZI directly.',
            conversionHint: 'Use bioformats2raw.',
          },
        ]}
        activeDatasetId="bridge:xenium-1"
        bridgeConnected={true}
        bridgeDatasets={[
          ...makeDatasets(),
          {
            id: 'isyntax-1',
            label: 'Philips.isyntax',
            formatLabel: 'iSyntax',
            kind: 'single-slide',
            readerAvailable: false,
            installHint: 'pip install pyisyntax',
            hasSpatial: false,
          },
        ]}
        open={true}
        onToggleOpen={vi.fn()}
        onSelectDataset={vi.fn()}
        onSelectBridgeDataset={onSelectBridgeDataset}
        onOpenBridgeModal={onOpenBridgeModal}
        onOpenDemo={vi.fn()}
        onOpenFolder={vi.fn()}
      />
    );

    expect(screen.getByText(/Local Bridge \(127\.0\.0\.1\)/i)).toBeInTheDocument();
    expect(screen.getByText('Xenium Breast Cancer')).toBeInTheDocument();
    expect(screen.getByText('pip install pyisyntax')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Philips\.isyntax/i })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /Zeiss Sample\.czi/i }));
    expect(onSelectBridgeDataset).toHaveBeenCalledWith('czi-1');

    fireEvent.click(screen.getByRole('button', { name: /Connect Local Bridge/i }));
    expect(onOpenBridgeModal).toHaveBeenCalledTimes(1);
  });

  it('auto-shows Spatial tab in InspectorPanel when spatialSummary is present', () => {
    const { rerender } = render(
      <InspectorPanel
        source={minimalSource}
        channelConfigs={[]}
        brightfieldConfig={{ brightness: 0, contrast: 1, gamma: 1, saturation: 1 }}
        activeTab="channels"
        zIndex={0}
        spatialSummary={null}
        getChannelHistogram={() => undefined}
        isChannelHistogramLoading={() => false}
        onTabChange={vi.fn()}
        onToggleChannel={vi.fn()}
        onUpdateChannel={vi.fn()}
        onRequestHistogram={async () => null}
        onAutoContrastChannel={async () => {}}
        onAllChannelsOff={vi.fn()}
        onResetChannels={vi.fn()}
        onAutoContrastVisible={async () => {}}
        onUpdateBrightfield={vi.fn()}
        onResetBrightfield={vi.fn()}
        open={true}
        onToggleOpen={vi.fn()}
      />
    );

    expect(screen.queryByTestId('tab-spatial')).not.toBeInTheDocument();

    rerender(
      <InspectorPanel
        source={minimalSource}
        channelConfigs={[]}
        brightfieldConfig={{ brightness: 0, contrast: 1, gamma: 1, saturation: 1 }}
        activeTab="spatial"
        zIndex={0}
        spatialSummary={makeXeniumSummary()}
        spatialSettings={{
          showTranscripts: true,
          showCellBoundaries: false,
          showNucleusBoundaries: false,
          showSpots: false,
          selectedGeneIds: [0],
          geneColorMap: new Map([[0, [239, 68, 68]]]),
          minQv: 20,
          pointSizePx: 6,
          transcriptOpacity: 0.9,
          boundaryOpacity: 0.75,
          spotOpacity: 0.85,
          inTissueOnly: true,
          binResolution: undefined,
        }}
        getChannelHistogram={() => undefined}
        isChannelHistogramLoading={() => false}
        onTabChange={vi.fn()}
        onToggleChannel={vi.fn()}
        onUpdateChannel={vi.fn()}
        onRequestHistogram={async () => null}
        onAutoContrastChannel={async () => {}}
        onAllChannelsOff={vi.fn()}
        onResetChannels={vi.fn()}
        onAutoContrastVisible={async () => {}}
        onUpdateBrightfield={vi.fn()}
        onResetBrightfield={vi.fn()}
        open={true}
        onToggleOpen={vi.fn()}
      />
    );

    expect(screen.getByTestId('tab-spatial')).toBeInTheDocument();
    expect(screen.getByTestId('gene-search')).toBeInTheDocument();
  });

  it('layers spatial-overlay-canvas with pointer-events-none and dispatches onInspectPoint on clean click', () => {
    const cache = new TileCache();
    const onInspectPoint = vi.fn();

    render(
      <ViewportCanvas
        source={minimalSource}
        tileCache={cache}
        channelConfigs={[]}
        brightfieldConfig={{ brightness: 0, contrast: 1, gamma: 1, saturation: 1 }}
        zIndex={0}
        tool="inspect"
        measurements={[]}
        cursorSlidePos={null}
        hasSpatialOverlays={true}
        onZChange={vi.fn()}
        onAddMeasurement={vi.fn()}
        onRemoveMeasurement={vi.fn()}
        onCursorMove={vi.fn()}
        onInspectPoint={onInspectPoint}
      />
    );

    const overlayCanvas = screen.getByTestId('spatial-overlay-canvas');
    expect(overlayCanvas).toHaveClass('pointer-events-none');

    const viewportCanvas = screen.getByTestId('viewport-canvas');
    Object.defineProperty(viewportCanvas, 'setPointerCapture', {
      value: vi.fn(),
      configurable: true,
    });
    fireEvent.pointerDown(viewportCanvas, { button: 0, pointerId: 1, clientX: 250, clientY: 180 });
    fireEvent.pointerUp(viewportCanvas, { button: 0, pointerId: 1, clientX: 250, clientY: 180 });

    expect(onInspectPoint).toHaveBeenCalledTimes(1);
  });

  it('calls clearData(), render(), dispose() on overlay teardown and gates getOverlayCanvas() on hasSpatialOverlays', () => {
    mockOverlaySpies.calls.length = 0;
    mockOverlaySpies.clearData.mockClear();
    mockOverlaySpies.render.mockClear();
    mockOverlaySpies.dispose.mockClear();

    const cache = new TileCache();
    const ref = createRef<ViewportCanvasHandle>();
    const baseProps = {
      source: minimalSource,
      tileCache: cache,
      channelConfigs: [],
      brightfieldConfig: { brightness: 0, contrast: 1, gamma: 1, saturation: 1 },
      zIndex: 0,
      tool: 'pan' as const,
      measurements: [],
      cursorSlidePos: null,
      onZChange: vi.fn(),
      onAddMeasurement: vi.fn(),
      onRemoveMeasurement: vi.fn(),
      onCursorMove: vi.fn(),
    };

    const { rerender, unmount } = render(
      <ViewportCanvas ref={ref} {...baseProps} hasSpatialOverlays={true} />
    );

    const overlayCanvas = screen.getByTestId('spatial-overlay-canvas');
    expect(ref.current?.getOverlayCanvas()).toBe(overlayCanvas);

    mockOverlaySpies.calls.length = 0;
    rerender(<ViewportCanvas ref={ref} {...baseProps} hasSpatialOverlays={false} />);

    expect(ref.current?.getOverlayCanvas()).toBeNull();
    expect(mockOverlaySpies.clearData).toHaveBeenCalledTimes(1);
    expect(mockOverlaySpies.render).toHaveBeenCalledTimes(1);
    expect(mockOverlaySpies.dispose).toHaveBeenCalledTimes(1);
    expect(mockOverlaySpies.calls.slice(0, 3)).toEqual(['clearData', 'render', 'dispose']);

    unmount();
  });
});
