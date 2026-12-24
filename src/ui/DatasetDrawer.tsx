import {
  AlertTriangle,
  FileImage,
  FolderOpen,
  Layers,
  Microscope,
  PanelLeftClose,
  PanelLeftOpen,
  Sparkles,
} from 'lucide-react';
import { useMemo } from 'react';
import type { SyntheticDemoVariant } from '../adapters/synthetic/SyntheticDemoSlideSource';
import type { DatasetEntry, UnsupportedFileNotice } from '../core/types';

export interface DatasetDrawerProps {
  datasets: DatasetEntry[];
  unsupported: UnsupportedFileNotice[];
  activeDatasetId: string | null;
  open: boolean;
  onToggleOpen: () => void;
  onSelectDataset: (datasetId: string) => void;
  onOpenDemo: (variant: SyntheticDemoVariant) => void;
  onOpenFolder: () => void;
}

function kindBadge(kind: DatasetEntry['kind']): string {
  switch (kind) {
    case 'xenium-morphology-focus':
      return 'Xenium Focus';
    case 'xenium-run':
      return 'Xenium';
    case 'visium-run':
      return 'Visium';
    case 'ome-zarr':
      return 'OME-Zarr';
    case 'mirax':
      return 'MIRAX';
    case 'hamamatsu-vms':
      return 'VMS';
    case 'dicom-wsi':
      return 'DICOM';
    default:
      return 'Slide';
  }
}

export function DatasetDrawer({
  datasets,
  unsupported,
  activeDatasetId,
  open,
  onToggleOpen,
  onSelectDataset,
  onOpenDemo,
  onOpenFolder,
}: DatasetDrawerProps) {
  const grouped = useMemo(() => {
    const map = new Map<string, DatasetEntry[]>();
    for (const d of datasets) {
      const key = d.group || 'Slides';
      const list = map.get(key);
      if (list) list.push(d);
      else map.set(key, [d]);
    }
    return Array.from(map.entries());
  }, [datasets]);

  if (!open) {
    return (
      <aside className="flex h-full w-10 shrink-0 flex-col items-center border-r border-[#1E2636] bg-[#121722] py-2">
        <button
          type="button"
          onClick={onToggleOpen}
          title="Expand datasets drawer"
          aria-label="Expand datasets drawer"
          className="rounded-md p-1.5 text-slate-400 transition hover:bg-white/5 hover:text-cyan-300"
        >
          <PanelLeftOpen className="h-4 w-4" />
        </button>
      </aside>
    );
  }

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-[#1E2636] bg-[#121722]">
      <div className="flex items-center justify-between border-b border-[#1E2636] px-3 py-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
          <Layers className="h-3.5 w-3.5 text-cyan-400" />
          Datasets
        </div>
        <button
          type="button"
          onClick={onToggleOpen}
          title="Collapse datasets drawer"
          aria-label="Collapse datasets drawer"
          className="rounded-md p-1 text-slate-400 transition hover:bg-white/5 hover:text-slate-200"
        >
          <PanelLeftClose className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-2.5">
        {grouped.length > 0 ? (
          grouped.map(([groupName, items]) => (
            <div key={groupName} className="space-y-1">
              <div className="truncate px-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {groupName}
              </div>
              {items.map((item) => {
                const active = item.id === activeDatasetId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectDataset(item.id)}
                    className={`flex w-full items-start gap-2 rounded-lg border px-2 py-2 text-left transition ${
                      active
                        ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-100'
                        : 'border-transparent bg-[#0B0E14]/40 text-slate-300 hover:border-[#2B374D] hover:bg-[#161D2B]'
                    }`}
                  >
                    <FileImage
                      className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                        active ? 'text-cyan-300' : 'text-slate-500'
                      }`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium" title={item.label}>
                        {item.label}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <span className="rounded bg-[#1E2636] px-1.5 py-0.5 font-mono text-[9px] uppercase text-slate-400">
                          {kindBadge(item.kind)}
                        </span>
                        {item.files.length > 1 && (
                          <span className="font-mono text-[9px] text-slate-500">
                            {item.files.length} files
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          ))
        ) : (
          <div className="rounded-lg border border-dashed border-[#1E2636] bg-[#0B0E14]/40 p-3 text-center">
            <p className="text-[11px] text-slate-400">No local slides queued yet.</p>
            <button
              type="button"
              onClick={onOpenFolder}
              className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-[#2B374D] bg-[#161D2B] px-2.5 py-1 text-[11px] font-medium text-slate-200 transition hover:border-cyan-500/50 hover:text-cyan-200"
            >
              <FolderOpen className="h-3 w-3" />
              Add Folder
            </button>
          </div>
        )}

        {/* Unsupported Vendor Format cards */}
        {unsupported.length > 0 && (
          <div className="space-y-1.5">
            <div className="px-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-400/90">
              Conversion Required ({unsupported.length})
            </div>
            {unsupported.map((notice) => (
              <div
                key={notice.path}
                className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-2.5 text-[11px]"
              >
                <div className="flex items-start gap-1.5 text-amber-200">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <div className="min-w-0">
                    <div className="truncate font-medium" title={notice.path}>
                      {notice.formatName}
                    </div>
                    <div className="truncate font-mono text-[10px] text-amber-300/70">
                      {notice.path}
                    </div>
                  </div>
                </div>
                <p className="mt-1.5 text-[10px] leading-relaxed text-slate-400">
                  {notice.conversionHint}
                </p>
              </div>
            ))}
          </div>
        )}

        {/* Quick demo launchers */}
        <div className="space-y-1.5 border-t border-[#1E2636] pt-3">
          <div className="px-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            Instant Demos
          </div>
          <button
            type="button"
            onClick={() => onOpenDemo('he-wsi')}
            className={`flex w-full items-center gap-2 rounded-lg border px-2 py-1.5 text-left text-xs transition ${
              activeDatasetId === 'demo:he-wsi'
                ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-100'
                : 'border-[#1E2636] bg-[#0B0E14]/50 text-slate-300 hover:border-[#2B374D] hover:text-white'
            }`}
          >
            <Microscope className="h-3.5 w-3.5 shrink-0 text-rose-300" />
            <span className="truncate">H&amp;E Tissue WSI</span>
          </button>
          <button
            type="button"
            onClick={() => onOpenDemo('xenium-4ch')}
            className={`flex w-full items-center gap-2 rounded-lg border px-2 py-1.5 text-left text-xs transition ${
              activeDatasetId === 'demo:xenium-4ch'
                ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-100'
                : 'border-[#1E2636] bg-[#0B0E14]/50 text-slate-300 hover:border-[#2B374D] hover:text-white'
            }`}
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-cyan-300" />
            <span className="truncate">Xenium 4-Ch Multiplex</span>
          </button>
        </div>
      </div>
    </aside>
  );
}
