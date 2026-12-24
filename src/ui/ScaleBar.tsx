import { computeScaleBarSpec } from '../renderer/snapshot';

export interface ScaleBarSpec {
  label: string;
  widthPx: number;
  calibrated: boolean;
}

export function formatScaleBar(mppX: number | undefined, zoom: number): ScaleBarSpec {
  return computeScaleBarSpec(mppX, zoom);
}

export interface ScaleBarProps {
  mppX?: number;
  zoom: number;
}

export function ScaleBar({ mppX, zoom }: ScaleBarProps) {
  const spec = formatScaleBar(mppX, zoom);

  return (
    <div
      data-testid="scale-bar"
      className="pointer-events-none flex flex-col items-center gap-1 rounded-lg border border-[#1E2636] bg-[#0B0E14]/85 px-3 py-1.5 shadow-lg backdrop-blur-sm"
    >
      <div className="flex items-center gap-1.5">
        <span className="font-mono text-[11px] font-semibold tracking-wide text-slate-100">
          {spec.label}
        </span>
        {!spec.calibrated && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wider text-amber-300 ring-1 ring-amber-500/30">
            Uncalibrated
          </span>
        )}
      </div>
      <div
        className="relative h-1.5 border-x-2 border-b-2 border-slate-100"
        style={{ width: `${Math.round(spec.widthPx)}px` }}
      />
    </div>
  );
}
