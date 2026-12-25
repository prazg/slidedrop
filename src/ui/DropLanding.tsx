import {
  FileUp,
  FolderOpen,
  Microscope,
  Plug,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { SyntheticDemoVariant } from '../adapters/synthetic/SyntheticDemoSlideSource';
import type { BridgeDatasetInfo } from '../core/types';

export interface DropLandingProps {
  onOpenFiles: () => void;
  onOpenFolder: () => void;
  onOpenDemo: (variant: SyntheticDemoVariant) => void;
  onOpenBridgeModal?: () => void;
  bridgeDatasets?: BridgeDatasetInfo[];
  onSelectBridgeDataset?: (datasetId: string) => void;
  isDraggingOver: boolean;
}

const FORMAT_GROUPS = [
  'OME-TIFF / BigTIFF',
  'OME-Zarr (v0.4 / v0.5)',
  '10x Xenium / Visium',
  'Aperio SVS',
  'Hamamatsu NDPI / VMS',
  'MIRAX / SCN / BIF',
  'DICOM WSI',
  'QPTIFF',
];

export function DropLanding({
  onOpenFiles,
  onOpenFolder,
  onOpenDemo,
  onOpenBridgeModal,
  bridgeDatasets = [],
  onSelectBridgeDataset,
  isDraggingOver,
}: DropLandingProps) {
  return (
    <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto bg-[#0B0E14] px-6 py-10">
      {/* Subtle diagnostic microscopy grid background */}
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.22]"
        style={{
          backgroundImage:
            'linear-gradient(to right, #1E2636 1px, transparent 1px), linear-gradient(to bottom, #1E2636 1px, transparent 1px)',
          backgroundSize: '40px 40px',
        }}
      />
      <div
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(ellipse 60% 50% at 50% 45%, rgba(34, 211, 238, 0.08), transparent 72%)',
        }}
      />

      <div className="relative z-10 w-full max-w-2xl">
        {/* Privacy Guarantee Badge */}
        <div className="mb-6 flex justify-center">
          <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-1 text-xs font-medium text-emerald-300 shadow-lg shadow-emerald-950/30">
            <ShieldCheck className="h-3.5 w-3.5" />
            100% Local · Zero Bytes Uploaded
          </div>
        </div>

        {/* Hero Dropzone */}
        <div
          className={`rounded-2xl border-2 border-dashed p-8 text-center shadow-2xl backdrop-blur-sm transition sm:p-10 ${
            isDraggingOver
              ? 'scale-[1.01] border-cyan-400 bg-cyan-500/10 shadow-cyan-950/40'
              : 'border-[#2B374D] bg-[#121722]/90'
          }`}
        >
          <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-cyan-500/30 bg-cyan-500/10 text-cyan-300 shadow-inner">
            <Microscope className="h-7 w-7" />
          </div>

          <h1 className="text-3xl font-semibold tracking-tight text-slate-50">
            Slide<span className="text-cyan-400">Drop</span>
          </h1>
          <p className="mx-auto mt-2.5 max-w-lg text-sm leading-relaxed text-slate-400">
            Drop whole-slide pathology images, 10x Xenium / Visium run folders, or OME-Zarr
            pyramids straight into your browser. Streams directly from disk via WebGL2 and
            WebAssembly — never leaves your machine.
          </p>

          {/* Primary open actions */}
          <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={onOpenFiles}
              className="inline-flex items-center gap-2 rounded-lg bg-cyan-400 px-5 py-2.5 text-sm font-semibold text-[#061017] shadow-lg shadow-cyan-500/20 transition hover:bg-cyan-300"
            >
              <FileUp className="h-4 w-4" />
              Open File(s)
            </button>
            <button
              type="button"
              onClick={onOpenFolder}
              className="inline-flex items-center gap-2 rounded-lg border border-[#2B374D] bg-[#1A2232] px-5 py-2.5 text-sm font-medium text-slate-100 transition hover:border-cyan-500/50 hover:text-cyan-200"
            >
              <FolderOpen className="h-4 w-4" />
              Open Folder
            </button>
          </div>

          {/* Format badges */}
          <div className="mt-7 flex flex-wrap justify-center gap-1.5">
            {FORMAT_GROUPS.map((label) => (
              <span
                key={label}
                className="rounded-md border border-[#1E2636] bg-[#0B0E14]/80 px-2 py-0.5 font-mono text-[10px] text-slate-400"
              >
                {label}
              </span>
            ))}
          </div>

          {onOpenBridgeModal && (
            <div className="mt-5">
              <button
                type="button"
                onClick={onOpenBridgeModal}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#2B374D] bg-[#0B0E14]/60 px-3 py-1.5 text-[11px] font-medium text-slate-300 transition hover:border-emerald-500/45 hover:text-emerald-200"
              >
                <Plug className="h-3.5 w-3.5 text-emerald-400" />
                Connect Local Bridge (.czi / .isyntax / .vsi / Xenium Parquet)
              </button>
            </div>
          )}
        </div>

        {/* Connected Local Bridge datasets quick launch */}
        {bridgeDatasets.length > 0 && (
          <div className="mt-5 rounded-xl border border-emerald-500/30 bg-[#121722]/90 p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                Local Bridge (127.0.0.1) · {bridgeDatasets.length} dataset
                {bridgeDatasets.length === 1 ? '' : 's'}
              </span>
              {onOpenBridgeModal && (
                <button
                  type="button"
                  onClick={onOpenBridgeModal}
                  className="text-[10px] text-slate-400 transition hover:text-cyan-300"
                >
                  Manage
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {bridgeDatasets.map((ds) => (
                <button
                  key={ds.id}
                  type="button"
                  disabled={!ds.readerAvailable}
                  onClick={() => onSelectBridgeDataset?.(ds.id)}
                  className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition ${
                    ds.readerAvailable
                      ? 'border-[#1E2636] bg-[#0B0E14]/70 text-slate-200 hover:border-emerald-500/45 hover:bg-[#161D2B]'
                      : 'cursor-not-allowed border-[#1E2636] bg-[#0B0E14]/35 text-slate-500 opacity-75'
                  }`}
                >
                  <Plug className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium" title={ds.label}>
                      {ds.label}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1">
                      <span className="rounded bg-[#1E2636] px-1.5 py-0.5 font-mono text-[9px] uppercase text-slate-400">
                        {ds.formatLabel}
                      </span>
                      {ds.hasSpatial && (
                        <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[9px] uppercase text-cyan-300">
                          {ds.spatialKind || 'Spatial'}
                        </span>
                      )}
                    </div>
                    {!ds.readerAvailable && ds.installHint && (
                      <div className="mt-1 font-mono text-[9px] text-amber-300/80">
                        {ds.installHint}
                      </div>
                    )}
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Instant synthetic demos */}
        <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            data-testid="demo-he-btn"
            type="button"
            onClick={() => onOpenDemo('he-wsi')}
            className="group flex items-center gap-3.5 rounded-xl border border-[#1E2636] bg-[#121722]/90 p-3.5 text-left transition hover:border-rose-400/50 hover:bg-[#171E2C]"
          >
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-300 transition group-hover:scale-105">
              <Microscope className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-100">
                Demo: H&amp;E Tissue WSI
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                16,384 × 16,384 · Brightfield · 0.25 µm/px
              </div>
            </div>
          </button>

          <button
            data-testid="demo-xenium-btn"
            type="button"
            onClick={() => onOpenDemo('xenium-4ch')}
            className="group flex items-center gap-3.5 rounded-xl border border-[#1E2636] bg-[#121722]/90 p-3.5 text-left transition hover:border-cyan-400/50 hover:bg-[#171E2C]"
          >
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-cyan-500/30 bg-cyan-500/10 text-cyan-300 transition group-hover:scale-105">
              <Sparkles className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-100">
                Demo: Xenium 4-Ch Multiplex
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                16,384 × 16,384 · 16-bit Fluorescence · 0.21 µm/px
              </div>
            </div>
          </button>
        </div>

        <p className="mt-5 text-center text-[11px] text-slate-500">
          Zero remote servers, telemetry, or cloud uploads · Supports offline PWA caching
        </p>
      </div>
    </div>
  );
}
