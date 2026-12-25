import { AlertCircle, AlertTriangle, Loader2, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LocalBridgeSlideSource } from './adapters/bridge/LocalBridgeSlideSource';
import {
  createVirtualDirectoryFromHandle,
  ingestDataTransfer,
  ingestFileList,
} from './core/vfs';
import { exportViewportSnapshot } from './renderer/snapshot';
import { useBridgeStore } from './state/bridgeStore';
import { useViewerStore } from './state/viewerStore';
import { BridgeModal } from './ui/BridgeModal';
import { DatasetDrawer } from './ui/DatasetDrawer';
import { DropLanding } from './ui/DropLanding';
import { InspectorPanel } from './ui/InspectorPanel';
import { ShortcutModal } from './ui/ShortcutModal';
import { TopBar } from './ui/TopBar';
import {
  ViewportCanvas,
  type ViewportCanvasHandle,
} from './ui/ViewportCanvas';

interface WindowWithDirectoryPicker extends Window {
  showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT') {
    return (target as HTMLInputElement).type.toLowerCase() !== 'checkbox';
  }
  return tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function App() {
  const store = useViewerStore();
  const bridge = useBridgeStore();
  const viewportRef = useRef<ViewportCanvasHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const bridgeOpenSeqRef = useRef(0);

  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [minimapVisible, setMinimapVisible] = useState(true);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [bridgeModalOpen, setBridgeModalOpen] = useState(false);
  const [bridgeOpeningLabel, setBridgeOpeningLabel] = useState<string | null>(null);
  const [snapshotNotice, setSnapshotNotice] = useState<string | null>(null);

  const hasSpatialOverlays = Boolean(bridge.spatialSummary?.available);

  const spatialData = useMemo(
    () => ({
      transcripts: bridge.transcripts,
      cellBoundaries: bridge.cellBoundaries,
      nucleusBoundaries: bridge.nucleusBoundaries,
      spots: bridge.spots,
    }),
    [bridge.transcripts, bridge.cellBoundaries, bridge.nucleusBoundaries, bridge.spots]
  );

  // Immediately clear/abort spatial state whenever leaving a bridge slide.
  useEffect(() => {
    const isBridgeActive =
      typeof store.activeDatasetId === 'string' &&
      store.activeDatasetId.startsWith('bridge:');
    if (!isBridgeActive) {
      if (bridge.activeSpatialDatasetId !== null) {
        void bridge.attachSpatialForBridgeDataset(null);
      }
      if (store.tool === 'inspect') {
        store.setTool('pan');
      }
    }
  }, [
    store.activeDatasetId,
    store.tool,
    store.setTool,
    bridge.activeSpatialDatasetId,
    bridge.attachSpatialForBridgeDataset,
  ]);

  useEffect(() => {
    if (bridge.spatialSummary === null && store.activeTab === 'spatial') {
      store.setActiveTab('channels');
    }
    if (!hasSpatialOverlays && store.tool === 'inspect') {
      store.setTool('pan');
    }
  }, [
    bridge.spatialSummary,
    hasSpatialOverlays,
    store.activeTab,
    store.setActiveTab,
    store.tool,
    store.setTool,
  ]);

  const openBridgeDatasetWithClient = useCallback(
    async (
      activeClient: NonNullable<typeof bridge.client>,
      datasetList: typeof bridge.datasets,
      datasetId: string
    ) => {
      const seq = ++bridgeOpenSeqRef.current;
      const info = datasetList.find((d) => d.id === datasetId);
      void bridge.attachSpatialForBridgeDataset(null);
      setBridgeOpeningLabel(info?.label ?? datasetId);
      store.clearError();

      try {
        const nextSource = await LocalBridgeSlideSource.open(activeClient, datasetId);
        if (seq !== bridgeOpenSeqRef.current) {
          await nextSource.close().catch(() => {});
          return;
        }
        await store.openExternalSource(nextSource, `bridge:${datasetId}`);
        if (seq !== bridgeOpenSeqRef.current) return;
        await bridge.attachSpatialForBridgeDataset(datasetId);
        if (seq === bridgeOpenSeqRef.current && info?.hasSpatial) {
          store.setActiveTab('spatial');
        }
        setBridgeModalOpen(false);
      } catch (err) {
        if (seq !== bridgeOpenSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        store.setErrorMessage(msg, `Unable to open ${info?.label ?? datasetId}`);
      } finally {
        if (seq === bridgeOpenSeqRef.current) {
          setBridgeOpeningLabel(null);
        }
      }
    },
    [bridge, store]
  );

  const handleSelectBridgeDataset = useCallback(
    async (datasetId: string) => {
      const activeClient = bridge.client;
      if (!activeClient) return;
      await openBridgeDatasetWithClient(activeClient, bridge.datasets, datasetId);
    },
    [bridge.client, bridge.datasets, openBridgeDatasetWithClient]
  );

  const handleDisconnectBridge = useCallback(() => {
    bridgeOpenSeqRef.current += 1;
    setBridgeOpeningLabel(null);
    const activeIsBridge =
      typeof store.activeDatasetId === 'string' &&
      store.activeDatasetId.startsWith('bridge:');
    bridge.disconnect();
    if (activeIsBridge) {
      void store.returnToLanding();
    }
  }, [bridge, store]);

  const cancelBridgeOpening = useCallback(() => {
    bridgeOpenSeqRef.current += 1;
    setBridgeOpeningLabel(null);
    void bridge.attachSpatialForBridgeDataset(null);
  }, [bridge]);

  const handleConnectBridge = useCallback(
    async (url: string, token: string): Promise<boolean> => {
      const activeIsBridge =
        typeof store.activeDatasetId === 'string' &&
        store.activeDatasetId.startsWith('bridge:');
      const previousDatasetId = activeIsBridge
        ? store.activeDatasetId!.slice('bridge:'.length)
        : null;

      const ok = await bridge.connect(url, token);
      if (!ok) {
        if (activeIsBridge) {
          cancelBridgeOpening();
          void store.returnToLanding();
        }
        return false;
      }

      if (activeIsBridge && previousDatasetId) {
        const freshClient = bridge.getClient();
        const freshDatasets = bridge.getDatasets();
        if (freshClient && freshDatasets.some((d) => d.id === previousDatasetId)) {
          await openBridgeDatasetWithClient(freshClient, freshDatasets, previousDatasetId);
        } else {
          cancelBridgeOpening();
          void store.returnToLanding();
        }
      }
      return true;
    },
    [bridge, cancelBridgeOpening, openBridgeDatasetWithClient, store]
  );

  const handleOpenFiles = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleOpenFolder = useCallback(async () => {
    const picker = (window as WindowWithDirectoryPicker).showDirectoryPicker;
    if (typeof picker === 'function') {
      try {
        const handle = await picker();
        cancelBridgeOpening();
        const dir = createVirtualDirectoryFromHandle(handle);
        await store.ingestFilesAndDirs([], [dir], true);
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        // Fall through to webkitdirectory input on unsupported/blocked picker contexts.
      }
    }
    folderInputRef.current?.click();
  }, [cancelBridgeOpening, store]);

  const handleFileInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (files && files.length > 0) {
        cancelBridgeOpening();
        const vfsFiles = ingestFileList(files);
        await store.ingestFilesAndDirs(vfsFiles, [], true);
      }
      e.target.value = '';
    },
    [cancelBridgeOpening, store]
  );

  const handleSnapshot = useCallback(async () => {
    const canvas = viewportRef.current?.getCanvas();
    const active = store.source;
    if (!canvas || !active) return;

    const cam = viewportRef.current?.getCamera();
    const activeChannels =
      active.metadata.renderMode === 'fluorescence'
        ? store.channelConfigs
            .filter((c) => c.visible && c.opacity > 0)
            .map((c) => ({
              name:
                active.metadata.channels.find((m) => m.index === c.index)?.name ??
                `Ch ${c.index + 1}`,
              color: c.color,
            }))
        : undefined;

    try {
      const overlayCanvas = viewportRef.current?.getOverlayCanvas() ?? null;
      const blob = await exportViewportSnapshot(canvas, {
        mppX: active.metadata.mppX,
        zoom: cam?.zoom ?? 1,
        includeScaleBar: true,
        activeChannels,
        overlayCanvas,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stem = active.metadata.name.replace(/\.[^.]+$/, '') || 'slidedrop';
      a.href = url;
      a.download = `${stem}-snapshot.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setSnapshotNotice('Snapshot saved');
      window.setTimeout(() => setSnapshotNotice(null), 1800);
    } catch {
      setSnapshotNotice('Snapshot failed');
      window.setTimeout(() => setSnapshotNotice(null), 2400);
    }
  }, [store.source, store.channelConfigs]);

  // Global drag-and-drop listeners across the whole application
  useEffect(() => {
    const hasFiles = (dt: DataTransfer | null): boolean => {
      if (!dt) return false;
      return Array.from(dt.types).includes('Files');
    };

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setIsDraggingOver(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDraggingOver(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      if (!e.dataTransfer) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDraggingOver(false);
      cancelBridgeOpening();

      void (async () => {
        try {
          const ingested = await ingestDataTransfer(e.dataTransfer!);
          await store.ingestFilesAndDirs(ingested.files, ingested.directories, true);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          store.setErrorMessage(msg || 'Failed to read dropped files or folder.');
        }
      })();
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [cancelBridgeOpening, store.ingestFilesAndDirs, store.setErrorMessage]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) {
        if (e.key === 'Escape') {
          (e.target as HTMLElement).blur();
        }
        return;
      }

      if (e.key === '?') {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }

      if (e.key === 'Escape') {
        if (bridgeModalOpen) {
          setBridgeModalOpen(false);
          return;
        }
        if (shortcutsOpen) {
          setShortcutsOpen(false);
          return;
        }
        if (bridge.pickState) {
          bridge.clearPick();
          return;
        }
        viewportRef.current?.cancelDraftMeasurement();
        store.setTool('pan');
        return;
      }

      if (!store.source) return;

      if (e.key === 'Enter' && (store.tool === 'distance' || store.tool === 'area')) {
        e.preventDefault();
        viewportRef.current?.commitDraftMeasurement();
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        viewportRef.current?.zoomIn();
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        viewportRef.current?.zoomOut();
        return;
      }

      const lower = e.key.toLowerCase();
      if (lower === 'v') {
        store.setTool('pan');
      } else if (lower === 'd') {
        store.setTool('distance');
      } else if (lower === 'a') {
        store.setTool('area');
      } else if (lower === 'p' && hasSpatialOverlays) {
        store.setTool('inspect');
      } else if (e.key === '0' || lower === 'f') {
        viewportRef.current?.fitToSlide();
      } else if (e.key === '1') {
        viewportRef.current?.zoomOneToOne();
      } else if (lower === 'r') {
        viewportRef.current?.resetRotation();
      } else if (lower === 'm') {
        setMinimapVisible((v) => !v);
      } else if (lower === 'i') {
        setInspectorOpen((v) => !v);
      } else if (e.key === '[' && store.source.metadata.sizeZ > 1) {
        store.setZIndex(store.zIndex - 1);
      } else if (e.key === ']' && store.source.metadata.sizeZ > 1) {
        store.setZIndex(store.zIndex + 1);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [bridgeModalOpen, bridge.pickState, bridge.clearPick, hasSpatialOverlays, shortcutsOpen, store]);

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-[#0B0E14] text-slate-100">
      {/* Hidden inputs remain mounted across all views so files/folders can be loaded from any state */}
      <input
        ref={fileInputRef}
        data-testid="file-input"
        type="file"
        multiple
        onChange={(e) => void handleFileInputChange(e)}
        className="sr-only"
        aria-hidden="true"
        tabIndex={-1}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        // @ts-expect-error webkitdirectory is supported across Chromium/Firefox/Safari
        webkitdirectory=""
        onChange={(e) => void handleFileInputChange(e)}
        className="sr-only"
        aria-hidden="true"
        tabIndex={-1}
      />

      <TopBar
        source={store.source}
        coiStatus={store.coiStatus}
        tool={store.tool}
        measurementCount={store.measurements.length}
        bridgeConnected={bridge.connected}
        hasSpatialOverlays={hasSpatialOverlays}
        onGoHome={() => {
          cancelBridgeOpening();
          void store.returnToLanding();
        }}
        onOpenFiles={handleOpenFiles}
        onOpenFolder={() => void handleOpenFolder()}
        onOpenBridgeModal={() => setBridgeModalOpen(true)}
        onToolChange={store.setTool}
        onFit={() => viewportRef.current?.fitToSlide()}
        onZoomOneToOne={() => viewportRef.current?.zoomOneToOne()}
        onRotate90={() => viewportRef.current?.rotate90()}
        onSnapshot={() => void handleSnapshot()}
        onClearMeasurements={store.clearMeasurements}
        onOpenShortcuts={() => setShortcutsOpen(true)}
      />

      {/* Error & Warning banners */}
      {store.errorBanner && (
        <div
          role="alert"
          className="flex shrink-0 items-start justify-between gap-3 border-b border-rose-500/35 bg-rose-950/60 px-4 py-2.5 text-xs text-rose-100"
        >
          <div className="flex min-w-0 items-start gap-2.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div className="min-w-0">
              <div className="font-semibold">{store.errorBanner.title}</div>
              <p className="mt-0.5 text-rose-200/90">{store.errorBanner.message}</p>
              {store.errorBanner.hint && (
                <p className="mt-1 font-mono text-[11px] text-rose-200/75">
                  {store.errorBanner.hint}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={store.clearError}
            aria-label="Dismiss error"
            className="shrink-0 rounded p-1 text-rose-300 transition hover:bg-white/10"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {store.warnings.length > 0 && (
        <div className="flex shrink-0 flex-col divide-y divide-amber-500/20 border-b border-amber-500/30 bg-amber-950/40">
          {store.warnings.map((msg, idx) => (
            <div
              key={`${idx}-${msg.slice(0, 24)}`}
              className="flex items-center justify-between gap-3 px-4 py-1.5 text-[11px] text-amber-200"
            >
              <div className="flex min-w-0 items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span className="truncate" title={msg}>
                  {msg}
                </span>
              </div>
              <button
                type="button"
                onClick={() => store.dismissWarning(idx)}
                aria-label="Dismiss warning"
                className="shrink-0 rounded p-0.5 text-amber-300 transition hover:bg-white/10"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Main workspace area */}
      {store.source ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <DatasetDrawer
            datasets={store.datasets}
            unsupported={store.unsupported}
            activeDatasetId={store.activeDatasetId}
            bridgeDatasets={bridge.datasets}
            bridgeConnected={bridge.connected}
            open={drawerOpen}
            onToggleOpen={() => setDrawerOpen((v) => !v)}
            onSelectDataset={(id) => {
              cancelBridgeOpening();
              void store.selectDataset(id);
            }}
            onSelectBridgeDataset={(id) => void handleSelectBridgeDataset(id)}
            onOpenBridgeModal={() => setBridgeModalOpen(true)}
            onOpenDemo={(variant) => {
              cancelBridgeOpening();
              void store.openDemo(variant);
            }}
            onOpenFolder={() => void handleOpenFolder()}
          />

          <ViewportCanvas
            ref={viewportRef}
            source={store.source}
            tileCache={store.tileCache}
            channelConfigs={store.channelConfigs}
            brightfieldConfig={store.brightfieldConfig}
            zIndex={store.zIndex}
            tool={store.tool}
            measurements={store.measurements}
            cursorSlidePos={store.cursorSlidePos}
            minimapVisible={minimapVisible}
            hasSpatialOverlays={hasSpatialOverlays}
            spatialData={spatialData}
            spatialSettings={bridge.spatialSettings}
            pickState={bridge.pickState}
            onZChange={store.setZIndex}
            onAddMeasurement={store.addMeasurement}
            onRemoveMeasurement={store.removeMeasurement}
            onCursorMove={store.setCursorSlidePos}
            onViewportChange={bridge.updateViewport}
            onInspectPoint={(sx, sy, px, py, zoom) =>
              void bridge.pickAt(sx, sy, px, py, zoom)
            }
            onDismissPick={bridge.clearPick}
          />

          <InspectorPanel
            source={store.source}
            channelConfigs={store.channelConfigs}
            brightfieldConfig={store.brightfieldConfig}
            activeTab={store.activeTab}
            zIndex={store.zIndex}
            spatialSummary={bridge.spatialSummary}
            spatialSettings={bridge.spatialSettings}
            spatialTranscripts={bridge.transcripts}
            spatialCellBoundaries={bridge.cellBoundaries}
            spatialNucleusBoundaries={bridge.nucleusBoundaries}
            spatialSpots={bridge.spots}
            spatialLoading={bridge.spatialLoading}
            spatialError={bridge.spatialError}
            getChannelHistogram={store.getChannelHistogram}
            isChannelHistogramLoading={store.isChannelHistogramLoading}
            onTabChange={store.setActiveTab}
            onToggleChannel={store.toggleChannelVisibility}
            onUpdateChannel={store.setChannelConfig}
            onRequestHistogram={store.ensureChannelHistogram}
            onAutoContrastChannel={store.autoContrastChannel}
            onAllChannelsOff={() => store.setAllChannelsVisible(false)}
            onResetChannels={store.resetChannels}
            onAutoContrastVisible={store.autoContrastVisibleChannels}
            onUpdateBrightfield={store.setBrightfieldConfig}
            onResetBrightfield={store.resetBrightfield}
            onUpdateSpatialSettings={bridge.updateSpatialSettings}
            onToggleSpatialGene={bridge.toggleGene}
            onSelectTop5SpatialGenes={bridge.selectTop5Genes}
            onClearSpatialGenes={bridge.clearGenes}
            onSetSpatialGeneColor={bridge.setGeneColor}
            open={inspectorOpen}
            onToggleOpen={() => setInspectorOpen((v) => !v)}
          />
        </div>
      ) : (
        <DropLanding
          onOpenFiles={handleOpenFiles}
          onOpenFolder={() => void handleOpenFolder()}
          onOpenDemo={(variant) => {
            cancelBridgeOpening();
            void store.openDemo(variant);
          }}
          onOpenBridgeModal={() => setBridgeModalOpen(true)}
          bridgeDatasets={bridge.datasets}
          onSelectBridgeDataset={(id) => void handleSelectBridgeDataset(id)}
          isDraggingOver={isDraggingOver}
        />
      )}

      {/* Drag-over backdrop when a slide is already open */}
      {isDraggingOver && store.source && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-[#0B0E14]/75 backdrop-blur-[2px]">
          <div className="rounded-2xl border-2 border-dashed border-cyan-400 bg-[#121722]/95 px-10 py-8 text-center shadow-2xl">
            <div className="text-base font-semibold text-cyan-200">Drop slide or folder to open</div>
            <div className="mt-1 text-xs text-slate-400">
              100% local — streamed directly from disk
            </div>
          </div>
        </div>
      )}

      {/* Loading overlay */}
      {(store.isLoading || bridgeOpeningLabel !== null) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B0E14]/65 backdrop-blur-[2px]">
          <div className="flex items-center gap-3 rounded-xl border border-[#2B374D] bg-[#121722] px-5 py-3.5 shadow-2xl">
            <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
            <span className="text-xs font-medium text-slate-200">
              {bridgeOpeningLabel
                ? `Opening ${bridgeOpeningLabel}…`
                : store.loadingLabel || 'Loading local slide…'}
            </span>
          </div>
        </div>
      )}

      {/* Ephemeral snapshot confirmation toast */}
      {snapshotNotice && (
        <div className="pointer-events-none fixed right-5 top-16 z-50 rounded-lg border border-cyan-500/40 bg-[#121722]/95 px-3 py-1.5 text-xs font-medium text-cyan-200 shadow-xl">
          {snapshotNotice}
        </div>
      )}

      <BridgeModal
        open={bridgeModalOpen}
        onClose={() => setBridgeModalOpen(false)}
        connected={bridge.connected}
        connecting={bridge.connecting}
        baseUrl={bridge.baseUrl}
        health={bridge.health}
        error={bridge.error}
        onConnect={handleConnectBridge}
        onDisconnect={handleDisconnectBridge}
      />

      <ShortcutModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}

export default App;
