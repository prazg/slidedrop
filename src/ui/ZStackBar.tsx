import { ChevronLeft, ChevronRight, Layers } from 'lucide-react';

export interface ZStackBarProps {
  zIndex: number;
  sizeZ: number;
  onChange: (z: number) => void;
}

export function ZStackBar({ zIndex, sizeZ, onChange }: ZStackBarProps) {
  if (sizeZ <= 1) return null;

  return (
    <div
      className="pointer-events-auto flex items-center gap-2 rounded-lg border border-[#1E2636] bg-[#121722]/90 px-3 py-1.5 shadow-xl backdrop-blur-sm"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <Layers className="h-3.5 w-3.5 text-cyan-400" />
      <span className="font-mono text-[11px] font-medium text-slate-300">Z</span>
      <button
        type="button"
        disabled={zIndex <= 0}
        onClick={() => onChange(zIndex - 1)}
        aria-label="Previous Z plane"
        className="rounded p-0.5 text-slate-300 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
      >
        <ChevronLeft className="h-3.5 w-3.5" />
      </button>
      <input
        data-testid="z-slider"
        type="range"
        min={0}
        max={sizeZ - 1}
        step={1}
        value={zIndex}
        onChange={(e) => onChange(Number(e.target.value))}
        className="sd-slider w-28"
        aria-label="Z-stack plane"
      />
      <button
        type="button"
        disabled={zIndex >= sizeZ - 1}
        onClick={() => onChange(zIndex + 1)}
        aria-label="Next Z plane"
        className="rounded p-0.5 text-slate-300 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
      >
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
      <span className="min-w-[3.2rem] text-right font-mono text-[11px] text-cyan-300">
        {zIndex + 1} / {sizeZ}
      </span>
    </div>
  );
}
