import { AlertTriangle, Loader2, Search, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import type {
  DecodedBoundaries,
  DecodedSpots,
  DecodedTranscripts,
  SpatialSummary,
} from '../core/types';
import { SPATIAL_GENE_PALETTE } from '../renderer/spatialOverlay';
import type { SpatialLayerSettings } from '../state/bridgeStore';

export interface SpatialTabProps {
  summary: SpatialSummary;
  settings: SpatialLayerSettings;
  transcripts: DecodedTranscripts | null;
  cellBoundaries: DecodedBoundaries | null;
  nucleusBoundaries: DecodedBoundaries | null;
  spots: DecodedSpots | null;
  loading?: boolean;
  error?: string | null;
  onUpdateSettings: (patch: Partial<SpatialLayerSettings>) => void;
  onToggleGene: (geneId: number) => void;
  onSelectTop5Genes: () => void;
  onClearGenes: () => void;
  onSetGeneColor: (geneId: number, rgb: [number, number, number]) => void;
}

function rgbToHex([r, g, b]: [number, number, number]): string {
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return [255, 255, 255];
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if ([r, g, b].some((v) => Number.isNaN(v))) return [255, 255, 255];
  return [r, g, b];
}

export function SpatialTab({
  summary,
  settings,
  transcripts,
  cellBoundaries,
  nucleusBoundaries,
  spots,
  loading = false,
  error = null,
  onUpdateSettings,
  onToggleGene,
  onSelectTop5Genes,
  onClearGenes,
  onSetGeneColor,
}: SpatialTabProps) {
  const [geneQuery, setGeneQuery] = useState('');

  const selectedSet = useMemo(
    () => new Set(settings.selectedGeneIds),
    [settings.selectedGeneIds]
  );

  const filteredGenes = useMemo(() => {
    const q = geneQuery.trim().toLowerCase();
    if (!q) return summary.genes;
    return summary.genes.filter((g) => g.name.toLowerCase().includes(q));
  }, [summary.genes, geneQuery]);

  const countsLabel = useMemo(() => {
    const parts: string[] = [];
    if (summary.hasTranscripts) {
      if (transcripts) {
        const lod = transcripts.subsampled ? ' (LOD)' : '';
        parts.push(
          `${transcripts.returnedCount.toLocaleString()} / ${transcripts.totalInViewport.toLocaleString()} transcripts${lod}`
        );
      } else {
        parts.push(`${summary.totalTranscripts.toLocaleString()} transcripts`);
      }
    }
    if (summary.hasCellBoundaries) {
      if (cellBoundaries) {
        const trunc = cellBoundaries.truncated ? ' (LOD)' : '';
        parts.push(`${cellBoundaries.polygonCount.toLocaleString()} cells${trunc}`);
      } else if (summary.totalCells > 0) {
        parts.push(`${summary.totalCells.toLocaleString()} cells`);
      }
    } else if (summary.hasNucleusBoundaries && nucleusBoundaries) {
      parts.push(`${nucleusBoundaries.polygonCount.toLocaleString()} nuclei`);
    }
    if (summary.hasSpots) {
      if (spots) {
        const lod = spots.subsampled ? ' (LOD)' : '';
        parts.push(
          `${spots.returnedCount.toLocaleString()} / ${spots.totalInViewport.toLocaleString()} spots${lod}`
        );
      } else {
        parts.push(`${summary.totalSpots.toLocaleString()} spots`);
      }
    }
    return parts.join(' · ') || 'No spatial counts';
  }, [summary, transcripts, cellBoundaries, nucleusBoundaries, spots]);

  const disabledAll = !summary.available;
  const showBinSelector = (summary.binResolutions?.length ?? 0) > 1;

  return (
    <div className="space-y-3 p-3">
      {/* Uncalibrated / legacy warning banner */}
      {summary.warning && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-950/40 px-2.5 py-2 text-[11px] text-amber-200"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span className="leading-relaxed">{summary.warning}</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/35 bg-rose-950/40 px-2.5 py-2 text-[11px] text-rose-200"
        >
          {error}
        </div>
      )}

      {/* Live counts badge */}
      <div
        data-testid="spatial-counts"
        className="flex items-center justify-between gap-2 rounded-lg border border-[#1E2636] bg-[#0B0E14]/80 px-2.5 py-1.5 font-mono text-[10px] text-cyan-200"
      >
        <span className="truncate" title={countsLabel}>
          {countsLabel}
        </span>
        {loading && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-cyan-400" />}
      </div>

      {/* Layer toggles */}
      <div className="space-y-1.5">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          Layers
        </div>

        {summary.hasTranscripts && (
          <label className="flex cursor-pointer items-center justify-between rounded-md border border-[#1E2636] bg-[#0B0E14]/50 px-2.5 py-1.5 text-xs text-slate-200">
            <span>Transcripts</span>
            <input
              data-testid="toggle-transcripts"
              type="checkbox"
              checked={settings.showTranscripts}
              disabled={disabledAll}
              onChange={(e) => onUpdateSettings({ showTranscripts: e.target.checked })}
              className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B0E14] accent-cyan-400 disabled:opacity-40"
            />
          </label>
        )}

        {summary.hasCellBoundaries && (
          <label className="flex cursor-pointer items-center justify-between rounded-md border border-[#1E2636] bg-[#0B0E14]/50 px-2.5 py-1.5 text-xs text-slate-200">
            <span>Cell Boundaries</span>
            <input
              data-testid="toggle-cell-boundaries"
              type="checkbox"
              checked={settings.showCellBoundaries}
              disabled={disabledAll}
              onChange={(e) => onUpdateSettings({ showCellBoundaries: e.target.checked })}
              className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B0E14] accent-cyan-400 disabled:opacity-40"
            />
          </label>
        )}

        {summary.hasNucleusBoundaries && (
          <label className="flex cursor-pointer items-center justify-between rounded-md border border-[#1E2636] bg-[#0B0E14]/50 px-2.5 py-1.5 text-xs text-slate-200">
            <span>Nucleus Boundaries</span>
            <input
              data-testid="toggle-nucleus-boundaries"
              type="checkbox"
              checked={settings.showNucleusBoundaries}
              disabled={disabledAll}
              onChange={(e) => onUpdateSettings({ showNucleusBoundaries: e.target.checked })}
              className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B0E14] accent-cyan-400 disabled:opacity-40"
            />
          </label>
        )}

        {summary.hasSpots && (
          <label className="flex cursor-pointer items-center justify-between rounded-md border border-[#1E2636] bg-[#0B0E14]/50 px-2.5 py-1.5 text-xs text-slate-200">
            <span>Visium Spots</span>
            <input
              data-testid="toggle-spots"
              type="checkbox"
              checked={settings.showSpots}
              disabled={disabledAll}
              onChange={(e) => onUpdateSettings({ showSpots: e.target.checked })}
              className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B0E14] accent-emerald-400 disabled:opacity-40"
            />
          </label>
        )}
      </div>

      {/* Visium / Visium HD controls */}
      {summary.hasSpots && (
        <div className="space-y-2 border-t border-[#1E2636] pt-2.5">
          {showBinSelector && summary.binResolutions && (
            <label className="block space-y-1">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Bin Resolution
              </span>
              <select
                data-testid="bin-resolution-select"
                value={settings.binResolution ?? summary.activeBinResolution ?? ''}
                disabled={disabledAll}
                onChange={(e) => onUpdateSettings({ binResolution: e.target.value })}
                className="w-full rounded-md border border-[#1E2636] bg-[#0B0E14] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-500/60 focus:outline-none disabled:opacity-40"
              >
                {summary.binResolutions.map((res) => (
                  <option key={res} value={res}>
                    {res}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="flex cursor-pointer items-center justify-between rounded-md border border-[#1E2636] bg-[#0B0E14]/50 px-2.5 py-1.5 text-xs text-slate-200">
            <span>In-Tissue Only</span>
            <input
              data-testid="toggle-in-tissue"
              type="checkbox"
              checked={settings.inTissueOnly}
              disabled={disabledAll}
              onChange={(e) => onUpdateSettings({ inTissueOnly: e.target.checked })}
              className="h-3.5 w-3.5 rounded border-slate-600 bg-[#0B0E14] accent-emerald-400 disabled:opacity-40"
            />
          </label>

          <label className="block space-y-1">
            <div className="flex justify-between text-[11px] text-slate-300">
              <span>Spot Opacity</span>
              <span className="font-mono text-slate-400">
                {Math.round(settings.spotOpacity * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={settings.spotOpacity}
              disabled={disabledAll}
              onChange={(e) =>
                onUpdateSettings({ spotOpacity: Number.parseFloat(e.target.value) })
              }
              className="w-full accent-emerald-400"
            />
          </label>
        </div>
      )}

      {/* Xenium Transcripts Sliders & Genes */}
      {summary.hasTranscripts && (
        <>
          <div className="space-y-2 border-t border-[#1E2636] pt-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Genes ({settings.selectedGeneIds.length} selected)
              </span>
              <div className="flex gap-1">
                <button
                  type="button"
                  disabled={disabledAll || summary.genes.length === 0}
                  onClick={onSelectTop5Genes}
                  className="rounded border border-cyan-500/35 bg-cyan-500/10 px-2 py-0.5 text-[10px] font-medium text-cyan-200 transition hover:bg-cyan-500/20 disabled:opacity-40"
                >
                  Top 5
                </button>
                <button
                  type="button"
                  disabled={disabledAll || settings.selectedGeneIds.length === 0}
                  onClick={onClearGenes}
                  className="rounded border border-[#1E2636] bg-[#0B0E14]/70 px-2 py-0.5 text-[10px] font-medium text-slate-300 transition hover:border-slate-500 hover:text-white disabled:opacity-40"
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
              <input
                data-testid="gene-search"
                type="text"
                value={geneQuery}
                onChange={(e) => setGeneQuery(e.target.value)}
                placeholder="Search genes..."
                className="w-full rounded-md border border-[#1E2636] bg-[#0B0E14] py-1.5 pl-8 pr-7 text-xs text-slate-100 placeholder-slate-500 transition focus:border-cyan-500/60 focus:outline-none"
              />
              {geneQuery && (
                <button
                  type="button"
                  onClick={() => setGeneQuery('')}
                  aria-label="Clear gene search"
                  className="absolute right-2 top-1.5 rounded p-0.5 text-slate-500 hover:text-slate-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="max-h-56 space-y-1 overflow-y-auto pr-0.5">
              {filteredGenes.map((gene, idx) => {
                const checked = selectedSet.has(gene.id);
                const rgb =
                  settings.geneColorMap.get(gene.id) ??
                  SPATIAL_GENE_PALETTE[idx % SPATIAL_GENE_PALETTE.length];
                return (
                  <div
                    key={gene.id}
                    className={`flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-xs transition ${
                      checked
                        ? 'border-cyan-500/35 bg-cyan-500/5 text-slate-100'
                        : 'border-[#1E2636]/70 bg-[#0B0E14]/40 text-slate-400'
                    }`}
                  >
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabledAll}
                        onChange={() => onToggleGene(gene.id)}
                        className="h-3.5 w-3.5 shrink-0 rounded border-slate-600 bg-[#0B0E14] accent-cyan-400 disabled:opacity-40"
                      />
                      <span className="truncate font-medium" title={gene.name}>
                        {gene.name}
                      </span>
                    </label>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="font-mono text-[10px] text-slate-500">
                        {gene.count.toLocaleString()}
                      </span>
                      <input
                        type="color"
                        aria-label={`${gene.name} color`}
                        value={rgbToHex(rgb)}
                        disabled={disabledAll}
                        onChange={(e) => onSetGeneColor(gene.id, hexToRgb(e.target.value))}
                        className="h-4 w-4 cursor-pointer rounded border border-[#2B374D] bg-transparent p-0 disabled:opacity-40"
                      />
                    </div>
                  </div>
                );
              })}
              {filteredGenes.length === 0 && (
                <div className="rounded-md border border-dashed border-[#1E2636] py-4 text-center text-[11px] text-slate-500">
                  No genes match &ldquo;{geneQuery}&rdquo;
                </div>
              )}
            </div>
          </div>

          <div className="space-y-2.5 border-t border-[#1E2636] pt-2.5">
            <label className="block space-y-1">
              <div className="flex justify-between text-[11px] text-slate-300">
                <span>Min QV</span>
                <span className="font-mono text-slate-400">{settings.minQv}</span>
              </div>
              <input
                data-testid="qv-slider"
                type="range"
                min={0}
                max={40}
                step={1}
                value={settings.minQv}
                disabled={disabledAll}
                onChange={(e) =>
                  onUpdateSettings({ minQv: Number.parseInt(e.target.value, 10) })
                }
                className="w-full accent-cyan-400"
              />
            </label>

            <label className="block space-y-1">
              <div className="flex justify-between text-[11px] text-slate-300">
                <span>Point Size</span>
                <span className="font-mono text-slate-400">{settings.pointSizePx} px</span>
              </div>
              <input
                type="range"
                min={2}
                max={14}
                step={1}
                value={settings.pointSizePx}
                disabled={disabledAll}
                onChange={(e) =>
                  onUpdateSettings({ pointSizePx: Number.parseInt(e.target.value, 10) })
                }
                className="w-full accent-cyan-400"
              />
            </label>

            <label className="block space-y-1">
              <div className="flex justify-between text-[11px] text-slate-300">
                <span>Transcript Opacity</span>
                <span className="font-mono text-slate-400">
                  {Math.round(settings.transcriptOpacity * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={settings.transcriptOpacity}
                disabled={disabledAll}
                onChange={(e) =>
                  onUpdateSettings({
                    transcriptOpacity: Number.parseFloat(e.target.value),
                  })
                }
                className="w-full accent-cyan-400"
              />
            </label>

            {(summary.hasCellBoundaries || summary.hasNucleusBoundaries) && (
              <label className="block space-y-1">
                <div className="flex justify-between text-[11px] text-slate-300">
                  <span>Boundary Opacity</span>
                  <span className="font-mono text-slate-400">
                    {Math.round(settings.boundaryOpacity * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={settings.boundaryOpacity}
                  disabled={disabledAll}
                  onChange={(e) =>
                    onUpdateSettings({
                      boundaryOpacity: Number.parseFloat(e.target.value),
                    })
                  }
                  className="w-full accent-cyan-400"
                />
              </label>
            )}
          </div>
        </>
      )}
    </div>
  );
}
