import { Crosshair, X } from 'lucide-react';
import type { SpatialPickState } from '../state/bridgeStore';

export interface InspectPopoverProps {
  pick: SpatialPickState;
  viewportWidth: number;
  viewportHeight: number;
  onClose: () => void;
}

const CARD_WIDTH = 248;
const EDGE_MARGIN = 12;
const ANCHOR_OFFSET = 12;

export function InspectPopover({
  pick,
  viewportWidth,
  viewportHeight,
  onClose,
}: InspectPopoverProps) {
  const { result } = pick;
  const maxCardHeight = Math.max(180, Math.min(360, viewportHeight - EDGE_MARGIN * 2));
  const geneCount = result.topGenes?.length ?? 0;
  const estimatedHeight =
    result.kind === 'cell'
      ? 156 + (geneCount > 0 ? 28 + geneCount * 28 : 0)
      : result.kind === 'spot'
        ? 124
        : 84;
  const effectiveHeight = Math.min(maxCardHeight, estimatedHeight);

  const maxLeft = Math.max(EDGE_MARGIN, viewportWidth - CARD_WIDTH - EDGE_MARGIN);
  const left = Math.min(maxLeft, Math.max(EDGE_MARGIN, pick.screenX + ANCHOR_OFFSET));

  const spaceBelow = viewportHeight - EDGE_MARGIN - (pick.screenY + ANCHOR_OFFSET);
  const spaceAbove = pick.screenY - ANCHOR_OFFSET - EDGE_MARGIN;
  let rawTop: number;
  if (spaceBelow >= effectiveHeight) {
    rawTop = pick.screenY + ANCHOR_OFFSET;
  } else if (spaceAbove >= effectiveHeight || spaceAbove > spaceBelow) {
    rawTop = pick.screenY - ANCHOR_OFFSET - effectiveHeight;
  } else {
    rawTop = pick.screenY + ANCHOR_OFFSET;
  }
  const maxTop = Math.max(EDGE_MARGIN, viewportHeight - effectiveHeight - EDGE_MARGIN);
  const top = Math.min(maxTop, Math.max(EDGE_MARGIN, rawTop));

  const maxGeneCount = Math.max(
    1,
    ...(result.topGenes?.map((g) => g.count) ?? [1])
  );

  const stopPropagation = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  return (
    <div
      data-testid="inspect-popover"
      style={{ left, top, width: CARD_WIDTH, maxHeight: maxCardHeight }}
      className="absolute z-30 flex flex-col overflow-hidden rounded-xl border border-[#2B374D] bg-[#121722]/95 p-3 text-xs text-slate-100 shadow-2xl backdrop-blur-sm"
      onPointerDown={stopPropagation}
      onPointerUp={stopPropagation}
      onClick={stopPropagation}
      onDoubleClick={stopPropagation}
    >
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-[#1E2636] pb-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Crosshair className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
          <span className="truncate font-semibold text-slate-100">
            {result.kind === 'cell'
              ? `Cell ${result.id ?? '—'}`
              : result.kind === 'spot'
                ? `Spot ${result.id ?? '—'}`
                : 'Inspect'}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close inspect popover"
          className="shrink-0 rounded p-0.5 text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {result.kind === 'cell' && (
        <div className="mt-2.5 flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden">
          <dl className="grid shrink-0 grid-cols-2 gap-x-2 gap-y-1.5 text-[11px]">
            <div className="rounded-md bg-[#0B0E14]/70 px-2 py-1">
              <dt className="text-[10px] text-slate-400">Transcripts</dt>
              <dd className="font-mono font-medium text-cyan-200">
                {result.transcriptCount !== undefined
                  ? result.transcriptCount.toLocaleString()
                  : '—'}
              </dd>
            </div>
            <div className="rounded-md bg-[#0B0E14]/70 px-2 py-1">
              <dt className="text-[10px] text-slate-400">Cell Area (µm²)</dt>
              <dd className="font-mono font-medium text-slate-100">
                {result.cellAreaUm2 !== undefined ? result.cellAreaUm2.toFixed(1) : '—'}
              </dd>
            </div>
            <div className="col-span-2 flex items-center justify-between rounded-md bg-[#0B0E14]/70 px-2 py-1">
              <dt className="text-[10px] text-slate-400">Nucleus Area (µm²)</dt>
              <dd className="font-mono font-medium text-slate-100">
                {result.nucleusAreaUm2 !== undefined
                  ? result.nucleusAreaUm2.toFixed(1)
                  : '—'}
              </dd>
            </div>
          </dl>

          {result.topGenes && result.topGenes.length > 0 && (
            <div className="flex min-h-0 flex-1 flex-col gap-1.5">
              <div className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Top Genes
              </div>
              <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1">
                {result.topGenes.map((g) => (
                  <div key={g.name} className="space-y-0.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="truncate font-medium text-slate-200">
                        {g.name}
                      </span>
                      <span className="font-mono text-[10px] text-slate-400">
                        {g.count.toLocaleString()}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#0B0E14]">
                      <div
                        className="h-full rounded-full bg-cyan-400"
                        style={{
                          width: `${Math.max(4, Math.round((g.count / maxGeneCount) * 100))}%`,
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {result.kind === 'spot' && (
        <dl className="mt-2.5 space-y-1.5 text-[11px]">
          <div className="flex items-center justify-between rounded-md bg-[#0B0E14]/70 px-2 py-1">
            <dt className="text-slate-400">Grid (row, col)</dt>
            <dd className="font-mono font-medium text-slate-100">
              ({result.arrayRow ?? '—'}, {result.arrayCol ?? '—'})
            </dd>
          </div>
          <div className="flex items-center justify-between rounded-md bg-[#0B0E14]/70 px-2 py-1">
            <dt className="text-slate-400">In Tissue</dt>
            <dd
              className={`font-medium ${
                result.inTissue ? 'text-emerald-300' : 'text-slate-400'
              }`}
            >
              {result.inTissue ? 'Yes' : 'No'}
            </dd>
          </div>
        </dl>
      )}

      {result.kind === 'none' && (
        <p className="mt-2.5 text-[11px] text-slate-400">
          No cell or spot within radius.
        </p>
      )}
    </div>
  );
}
