import { ChevronDown, ChevronRight, Loader2, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ChannelHistogram, ChannelMetadata, PixelDtype } from '../core/types';
import type { ChannelRenderConfig } from '../renderer/tileRenderer';

const PRESET_FLUOROPHORES: Array<{ name: string; rgb: [number, number, number] }> = [
  { name: 'DAPI Blue', rgb: [59, 130, 246] },
  { name: 'Cyan', rgb: [34, 211, 238] },
  { name: 'FITC Green', rgb: [34, 197, 94] },
  { name: 'YFP Yellow', rgb: [234, 179, 8] },
  { name: 'TRITC Orange', rgb: [249, 115, 22] },
  { name: 'Cy5 Red', rgb: [244, 63, 94] },
  { name: 'Magenta', rgb: [217, 70, 239] },
  { name: 'White', rgb: [248, 250, 252] },
];

function rgbToHex([r, g, b]: [number, number, number]): string {
  const toHex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return [255, 255, 255];
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function formatVal(val: number, dtype: PixelDtype): string {
  if (dtype === 'float32') return val.toFixed(3);
  return String(Math.round(val));
}

function HistogramSparkline({
  histogram,
  config,
  dtype,
}: {
  histogram: ChannelHistogram;
  config: ChannelRenderConfig;
  dtype: PixelDtype;
}) {
  const w = 220;
  const h = 46;
  const bins = histogram.bins;
  const maxBin = Math.max(1, ...Array.from(bins));
  const hex = rgbToHex(config.color);

  const rangeSpan = Math.max(1e-6, histogram.max - histogram.min);
  const minX = Math.max(0, Math.min(w, ((config.min - histogram.min) / rangeSpan) * w));
  const maxX = Math.max(0, Math.min(w, ((config.max - histogram.min) / rangeSpan) * w));

  const points: string[] = [];
  for (let i = 0; i < bins.length; i++) {
    const x = bins.length > 1 ? (i / (bins.length - 1)) * w : 0;
    // Log-compressed height keeps dim signals readable alongside tall background peaks.
    const y = h - 2 - (Math.log1p(bins[i]) / Math.log1p(maxBin)) * (h - 6);
    points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }

  const areaPath = `M0,${h} L${points.join(' L')} L${w},${h} Z`;
  const linePath = `M${points.join(' L')}`;

  return (
    <div className="space-y-1">
      <svg
        data-testid="channel-histogram"
        viewBox={`0 0 ${w} ${h}`}
        className="h-12 w-full rounded border border-[#1E2636] bg-[#070A0F]"
        preserveAspectRatio="none"
        aria-label="Channel intensity histogram"
      >
        <rect
          x={minX}
          y={0}
          width={Math.max(1, maxX - minX)}
          height={h}
          fill={hex}
          fillOpacity={0.14}
        />
        <path d={areaPath} fill={hex} fillOpacity={0.35} />
        <path d={linePath} fill="none" stroke={hex} strokeWidth={1.5} />
        <line x1={minX} y1={0} x2={minX} y2={h} stroke="#E2E8F0" strokeWidth={1} strokeDasharray="2 2" />
        <line x1={maxX} y1={0} x2={maxX} y2={h} stroke="#22D3EE" strokeWidth={1} strokeDasharray="2 2" />
      </svg>
      <div className="flex items-center justify-between font-mono text-[10px] text-slate-500">
        <span>p1: {formatVal(histogram.p01, dtype)}</span>
        <span>p99.8: {formatVal(histogram.p998, dtype)}</span>
      </div>
    </div>
  );
}

export interface ChannelRowProps {
  channel: ChannelMetadata;
  config: ChannelRenderConfig;
  dtype: PixelDtype;
  histogram?: ChannelHistogram;
  histogramLoading: boolean;
  expanded: boolean;
  onToggleExpand: (channelIndex: number) => void;
  onToggleVisible: (channelIndex: number) => void;
  onUpdate: (channelIndex: number, patch: Partial<ChannelRenderConfig>) => void;
  onAutoContrast: (channelIndex: number) => void;
}

export function ChannelRow({
  channel,
  config,
  dtype,
  histogram,
  histogramLoading,
  expanded,
  onToggleExpand,
  onToggleVisible,
  onUpdate,
  onAutoContrast,
}: ChannelRowProps) {
  const [swatchOpen, setSwatchOpen] = useState(false);
  const swatchRef = useRef<HTMLDivElement>(null);

  const hex = rgbToHex(config.color);
  const domainMin = histogram ? histogram.min : 0;
  const domainMax =
    histogram && histogram.max > histogram.min
      ? histogram.max
      : dtype === 'uint16'
        ? 65535
        : dtype === 'float32'
          ? 1
          : 255;
  const step = dtype === 'float32' ? Math.max(0.0001, (domainMax - domainMin) / 500) : 1;

  useEffect(() => {
    if (!swatchOpen) return;
    const onDown = (e: MouseEvent) => {
      if (swatchRef.current && !swatchRef.current.contains(e.target as Node)) {
        setSwatchOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [swatchOpen]);

  return (
    <div
      className={`rounded-lg border transition ${
        config.visible
          ? 'border-[#2B374D] bg-[#161D2B]/90'
          : 'border-[#1E2636] bg-[#0B0E14]/50 opacity-85 hover:opacity-100'
      }`}
    >
      <div className="flex items-center gap-2 px-2.5 py-2">
        <input
          type="checkbox"
          checked={config.visible}
          onChange={() => onToggleVisible(channel.index)}
          aria-label={`Toggle ${channel.name}`}
          className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-slate-600 bg-[#0B0E14] accent-cyan-400"
        />

        <div className="relative shrink-0" ref={swatchRef}>
          <button
            type="button"
            onClick={() => setSwatchOpen((v) => !v)}
            aria-label={`Color for ${channel.name}`}
            title="Change fluorophore color"
            className="h-4 w-4 rounded-sm border border-white/25 shadow-inner transition hover:scale-110"
            style={{ backgroundColor: hex }}
          />
          {swatchOpen && (
            <div className="absolute left-0 top-6 z-40 w-44 rounded-lg border border-[#2B374D] bg-[#121722] p-2 shadow-2xl">
              <div className="grid grid-cols-4 gap-1.5">
                {PRESET_FLUOROPHORES.map((preset) => (
                  <button
                    key={preset.name}
                    type="button"
                    title={preset.name}
                    onClick={() => {
                      onUpdate(channel.index, { color: [...preset.rgb] });
                      setSwatchOpen(false);
                    }}
                    className="h-5 w-full rounded border border-white/20 transition hover:scale-105"
                    style={{ backgroundColor: rgbToHex(preset.rgb) }}
                  />
                ))}
              </div>
              <label className="mt-2 flex items-center justify-between border-t border-[#1E2636] pt-2 text-[10px] text-slate-400">
                <span>Custom</span>
                <input
                  type="color"
                  value={hex}
                  onChange={(e) => onUpdate(channel.index, { color: hexToRgb(e.target.value) })}
                  className="h-5 w-10 cursor-pointer rounded border border-[#1E2636] bg-transparent p-0"
                />
              </label>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => onToggleExpand(channel.index)}
          className="min-w-0 flex-1 truncate text-left"
          title={channel.name}
        >
          <span className={`text-xs font-medium ${config.visible ? 'text-slate-100' : 'text-slate-400'}`}>
            {channel.name}
          </span>
          {channel.wavelengthNm !== undefined && (
            <span className="ml-1.5 font-mono text-[10px] text-slate-500">
              {channel.wavelengthNm}nm
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => onAutoContrast(channel.index)}
          title={`Auto-contrast ${channel.name}`}
          className="inline-flex shrink-0 items-center gap-1 rounded border border-[#1E2636] bg-[#0B0E14]/80 px-1.5 py-0.5 text-[10px] font-medium text-cyan-300 transition hover:border-cyan-500/50 hover:bg-cyan-500/10"
        >
          <Sparkles className="h-2.5 w-2.5" />
          Auto
        </button>

        <button
          type="button"
          onClick={() => onToggleExpand(channel.index)}
          aria-label={`Expand ${channel.name}`}
          aria-expanded={expanded}
          className="shrink-0 rounded p-0.5 text-slate-400 transition hover:bg-white/5 hover:text-slate-200"
        >
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </button>
      </div>

      {expanded && (
        <div className="space-y-2.5 border-t border-[#1E2636] px-2.5 pb-3 pt-2.5">
          {histogramLoading && !histogram && (
            <div className="flex h-12 items-center justify-center gap-2 rounded border border-[#1E2636] bg-[#070A0F] text-[11px] text-slate-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-400" />
              Sampling histogram…
            </div>
          )}
          {histogram && (
            <HistogramSparkline histogram={histogram} config={config} dtype={dtype} />
          )}

          <div className="grid grid-cols-1 gap-2">
            <label className="space-y-1">
              <div className="flex items-center justify-between text-[10px]">
                <span className="text-slate-400">Min</span>
                <span className="font-mono text-slate-200">{formatVal(config.min, dtype)}</span>
              </div>
              <input
                type="range"
                min={domainMin}
                max={domainMax}
                step={step}
                value={Math.max(domainMin, Math.min(domainMax, config.min))}
                onChange={(e) => {
                  const nextMin = Number(e.target.value);
                  onUpdate(channel.index, {
                    min: Math.min(nextMin, config.max - step),
                  });
                }}
                className="sd-slider w-full"
              />
            </label>

            <label className="space-y-1">
              <div className="flex items-center justify-between text-[10px]">
                <span className="text-slate-400">Max</span>
                <span className="font-mono text-slate-200">{formatVal(config.max, dtype)}</span>
              </div>
              <input
                type="range"
                min={domainMin}
                max={domainMax}
                step={step}
                value={Math.max(domainMin, Math.min(domainMax, config.max))}
                onChange={(e) => {
                  const nextMax = Number(e.target.value);
                  onUpdate(channel.index, {
                    max: Math.max(nextMax, config.min + step),
                  });
                }}
                className="sd-slider w-full"
              />
            </label>

            <div className="grid grid-cols-2 gap-2.5">
              <label className="space-y-1">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-slate-400">Gamma</span>
                  <span className="font-mono text-slate-200">{config.gamma.toFixed(2)}</span>
                </div>
                <input
                  type="range"
                  min={0.2}
                  max={3}
                  step={0.05}
                  value={config.gamma}
                  onChange={(e) => onUpdate(channel.index, { gamma: Number(e.target.value) })}
                  className="sd-slider w-full"
                />
              </label>

              <label className="space-y-1">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-slate-400">Opacity</span>
                  <span className="font-mono text-slate-200">{Math.round(config.opacity * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={config.opacity}
                  onChange={(e) => onUpdate(channel.index, { opacity: Number(e.target.value) })}
                  className="sd-slider w-full"
                />
              </label>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
