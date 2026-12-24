import { RotateCcw } from 'lucide-react';
import type { BrightfieldRenderConfig } from '../renderer/tileRenderer';

export interface BrightfieldControlsProps {
  config: BrightfieldRenderConfig;
  onChange: (patch: Partial<BrightfieldRenderConfig>) => void;
  onReset: () => void;
}

interface SliderRowProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
  onChange: (v: number) => void;
}

function SliderRow({ label, value, min, max, step, format, onChange }: SliderRowProps) {
  return (
    <label className="block space-y-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="text-slate-300">{label}</span>
        <span className="font-mono text-[11px] text-cyan-300">{format(value)}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="sd-slider w-full"
      />
    </label>
  );
}

export function BrightfieldControls({
  config,
  onChange,
  onReset,
}: BrightfieldControlsProps) {
  return (
    <div className="space-y-5 p-3">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Brightfield Color
          </h3>
          <p className="mt-0.5 text-[11px] text-slate-500">
            Real-time WebGL2 tone adjustments
          </p>
        </div>
        <button
          type="button"
          onClick={onReset}
          className="inline-flex items-center gap-1 rounded-md border border-[#1E2636] bg-[#0B0E14]/70 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:border-cyan-500/40 hover:text-cyan-200"
        >
          <RotateCcw className="h-3 w-3" />
          Reset
        </button>
      </div>

      <div className="space-y-4 rounded-lg border border-[#1E2636] bg-[#0B0E14]/50 p-3">
        <SliderRow
          label="Brightness"
          value={config.brightness}
          min={-0.6}
          max={0.6}
          step={0.01}
          format={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}%`}
          onChange={(brightness) => onChange({ brightness })}
        />
        <SliderRow
          label="Contrast"
          value={config.contrast}
          min={0.2}
          max={2.5}
          step={0.01}
          format={(v) => `${v.toFixed(2)}×`}
          onChange={(contrast) => onChange({ contrast })}
        />
        <SliderRow
          label="Gamma"
          value={config.gamma}
          min={0.3}
          max={2.5}
          step={0.01}
          format={(v) => v.toFixed(2)}
          onChange={(gamma) => onChange({ gamma })}
        />
        <SliderRow
          label="Saturation"
          value={config.saturation}
          min={0}
          max={2}
          step={0.01}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(saturation) => onChange({ saturation })}
        />
      </div>
    </div>
  );
}
