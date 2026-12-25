import {
  Camera,
  Crosshair,
  FileUp,
  FolderOpen,
  Hand,
  HelpCircle,
  Maximize2,
  Microscope,
  Pentagon,
  Plug,
  RotateCw,
  Ruler,
  Scan,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { CoiStatus } from '../core/coiBootstrap';
import type { SlideSource } from '../core/types';
import type { ViewerTool } from '../state/viewerStore';

export interface TopBarProps {
  source: SlideSource | null;
  coiStatus: CoiStatus;
  tool: ViewerTool;
  measurementCount: number;
  bridgeConnected?: boolean;
  hasSpatialOverlays?: boolean;
  onGoHome: () => void;
  onOpenFiles: () => void;
  onOpenFolder: () => void;
  onOpenBridgeModal?: () => void;
  onToolChange: (tool: ViewerTool) => void;
  onFit: () => void;
  onZoomOneToOne: () => void;
  onRotate90: () => void;
  onSnapshot: () => void;
  onClearMeasurements: () => void;
  onOpenShortcuts: () => void;
}

export function TopBar({
  source,
  coiStatus,
  tool,
  measurementCount,
  bridgeConnected = false,
  hasSpatialOverlays = false,
  onGoHome,
  onOpenFiles,
  onOpenFolder,
  onOpenBridgeModal,
  onToolChange,
  onFit,
  onZoomOneToOne,
  onRotate90,
  onSnapshot,
  onClearMeasurements,
  onOpenShortcuts,
}: TopBarProps) {
  const privacyTooltip = `100% local processing · Zero uploads · COI: ${
    coiStatus.isolated ? 'Enabled' : 'Inactive'
  } · Service Worker: ${coiStatus.offlineReady ? 'Offline Ready' : coiStatus.serviceWorkerSupported ? 'Registering' : 'Unavailable'}`;

  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[#1E2636] bg-[#121722] px-3">
      {/* Left: Brand & Active Slide Info */}
      <div className="flex min-w-0 items-center gap-2.5 overflow-hidden">
        <button
          type="button"
          onClick={onGoHome}
          title="Return to SlideDrop home"
          className="flex shrink-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-slate-100 transition hover:bg-white/5"
        >
          <span className="flex h-7 w-7 items-center justify-center rounded-lg border border-cyan-500/35 bg-cyan-500/10 text-cyan-300">
            <Microscope className="h-4 w-4" />
          </span>
          <span className="text-sm font-semibold tracking-tight">
            Slide<span className="text-cyan-400">Drop</span>
          </span>
        </button>

        {source && (
          <>
            <div className="h-5 w-px shrink-0 bg-[#1E2636]" />
            <div className="flex min-w-0 items-center gap-2 overflow-hidden">
              <span
                className="min-w-0 max-w-[14rem] truncate text-xs font-medium text-slate-100 lg:max-w-[20rem]"
                title={source.metadata.name}
              >
                {source.metadata.name}
              </span>
              <span
                className="hidden max-w-[110px] shrink-0 truncate rounded border border-[#2B374D] bg-[#0B0E14] px-1.5 py-0.5 font-mono text-[10px] text-cyan-300 2xl:inline-block"
                title={source.metadata.formatLabel}
              >
                {source.metadata.formatLabel}
              </span>
              <span className="hidden shrink-0 font-mono text-[10px] text-slate-400 2xl:inline-block">
                {source.metadata.width.toLocaleString()} × {source.metadata.height.toLocaleString()}
              </span>
            </div>
          </>
        )}
      </div>

      {/* Center: Viewer Tools (shown when a slide is active) */}
      {source && (
        <div className="flex shrink-0 items-center gap-1">
          <div className="flex items-center rounded-lg border border-[#1E2636] bg-[#0B0E14]/90 p-0.5">
            <button
              type="button"
              onClick={() => onToolChange('pan')}
              title="Pan (V)"
              aria-label="Pan tool"
              aria-pressed={tool === 'pan'}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                tool === 'pan'
                  ? 'bg-[#1E2636] text-cyan-300 shadow-sm'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              <Hand className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Pan</span>
            </button>
            <button
              data-testid="tool-ruler"
              type="button"
              onClick={() => onToolChange('distance')}
              title="Distance ruler (D)"
              aria-label="Ruler tool"
              aria-pressed={tool === 'distance'}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                tool === 'distance'
                  ? 'bg-[#1E2636] text-cyan-300 shadow-sm'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              <Ruler className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Ruler</span>
            </button>
            <button
              data-testid="tool-area"
              type="button"
              onClick={() => onToolChange('area')}
              title="Area polygon (A)"
              aria-label="Area tool"
              aria-pressed={tool === 'area'}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                tool === 'area'
                  ? 'bg-[#1E2636] text-cyan-300 shadow-sm'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              <Pentagon className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Area</span>
            </button>
            {hasSpatialOverlays && (
              <button
                data-testid="tool-inspect"
                type="button"
                onClick={() => onToolChange('inspect')}
                title="Inspect cell or spot (P)"
                aria-label="Inspect tool"
                aria-pressed={tool === 'inspect'}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                  tool === 'inspect'
                    ? 'bg-[#1E2636] text-cyan-300 shadow-sm'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                <Crosshair className="h-3.5 w-3.5" />
                <span className="hidden md:inline">Inspect</span>
              </button>
            )}
          </div>

          {measurementCount > 0 && (
            <button
              type="button"
              onClick={onClearMeasurements}
              title="Clear all measurements"
              aria-label="Clear all measurements"
              className="rounded-md border border-[#1E2636] bg-[#0B0E14]/90 p-1.5 text-slate-400 transition hover:border-rose-500/40 hover:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}

          <div className="mx-0.5 h-5 w-px bg-[#1E2636]" />

          <button
            type="button"
            onClick={onFit}
            title="Fit to viewport (0)"
            aria-label="Fit slide"
            className="inline-flex items-center gap-1 rounded-md border border-[#1E2636] bg-[#0B0E14]/90 px-2 py-1 font-mono text-[11px] text-slate-300 transition hover:border-cyan-500/40 hover:text-cyan-200"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">Fit</span>
          </button>
          <button
            type="button"
            onClick={onZoomOneToOne}
            title="1:1 native pixel resolution (1)"
            aria-label="Zoom 1:1"
            className="inline-flex items-center gap-1 rounded-md border border-[#1E2636] bg-[#0B0E14]/90 px-2 py-1 font-mono text-[11px] text-slate-300 transition hover:border-cyan-500/40 hover:text-cyan-200"
          >
            <Scan className="h-3.5 w-3.5" />
            <span>1:1</span>
          </button>
          <button
            type="button"
            onClick={onRotate90}
            title="Rotate 90° clockwise (R resets to 0°)"
            aria-label="Rotate 90 degrees"
            className="inline-flex items-center gap-1 rounded-md border border-[#1E2636] bg-[#0B0E14]/90 p-1.5 text-slate-300 transition hover:border-cyan-500/40 hover:text-cyan-200"
          >
            <RotateCw className="h-3.5 w-3.5" />
          </button>
          <button
            data-testid="snapshot-btn"
            type="button"
            onClick={onSnapshot}
            title="Export PNG snapshot with scale bar"
            aria-label="Export snapshot"
            className="inline-flex items-center gap-1 rounded-md border border-cyan-500/35 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-200 transition hover:bg-cyan-500/20"
          >
            <Camera className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">Snapshot</span>
          </button>
        </div>
      )}

      {/* Right: Privacy pill, Open, Shortcuts */}
      <div className="flex shrink-0 items-center gap-1.5">
        <div
          data-testid="privacy-pill"
          title={privacyTooltip}
          className="hidden items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 sm:inline-flex"
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
          <span>
            Local Only
            <span className="hidden 2xl:inline">
              {' '}
              · {coiStatus.offlineReady ? 'Offline Ready' : 'Zero Upload'}
            </span>
          </span>
        </div>

        <button
          data-testid="bridge-btn"
          type="button"
          onClick={onOpenBridgeModal}
          title={
            bridgeConnected
              ? 'Connected to local SlideDrop bridge (127.0.0.1)'
              : 'Connect to local SlideDrop bridge'
          }
          className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
            bridgeConnected
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
              : 'border-[#1E2636] bg-[#0B0E14]/80 text-slate-300 hover:border-cyan-500/40 hover:text-cyan-200'
          }`}
        >
          <Plug className="h-3.5 w-3.5" />
          <span>{bridgeConnected ? 'Bridge · 127.0.0.1' : 'Bridge'}</span>
        </button>

        <button
          type="button"
          onClick={onOpenFiles}
          title="Open File(s)"
          aria-label="Open File(s)"
          className="inline-flex items-center gap-1 rounded-md border border-[#1E2636] bg-[#0B0E14]/80 px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-cyan-500/40 hover:text-cyan-200"
        >
          <FileUp className="h-3.5 w-3.5" />
          <span className="hidden 2xl:inline">File</span>
        </button>
        <button
          type="button"
          onClick={onOpenFolder}
          title="Open Folder"
          aria-label="Open Folder"
          className="inline-flex items-center gap-1 rounded-md border border-[#1E2636] bg-[#0B0E14]/80 px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-cyan-500/40 hover:text-cyan-200"
        >
          <FolderOpen className="h-3.5 w-3.5" />
          <span className="hidden 2xl:inline">Folder</span>
        </button>
        <button
          type="button"
          onClick={onOpenShortcuts}
          title="Keyboard shortcuts (?)"
          aria-label="Keyboard shortcuts"
          className="rounded-md border border-[#1E2636] bg-[#0B0E14]/80 p-1.5 text-slate-400 transition hover:border-cyan-500/40 hover:text-slate-100"
        >
          <HelpCircle className="h-3.5 w-3.5" />
        </button>
      </div>
    </header>
  );
}
