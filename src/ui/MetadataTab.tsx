import { ChevronDown, ChevronRight, Copy, Check, Image as ImageIcon, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { SlideSource } from '../core/types';

export interface MetadataTabProps {
  source: SlideSource;
}

function AssociatedImageCard({
  source,
  name,
  width,
  height,
}: {
  source: SlideSource;
  name: string;
  width?: number;
  height?: number;
}) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const reqGenRef = useRef(0);

  useEffect(() => {
    setDataUrl(null);
    setLoading(false);
    setFailed(false);
    return () => {
      reqGenRef.current += 1;
    };
  }, [source, name]);

  const load = async () => {
    if (loading || dataUrl || !source.getAssociatedImage) return;
    const gen = reqGenRef.current;
    setLoading(true);
    setFailed(false);
    try {
      const bitmap = await source.getAssociatedImage(name);
      if (gen !== reqGenRef.current) {
        bitmap?.close?.();
        return;
      }
      if (!bitmap) {
        setFailed(true);
        return;
      }
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        bitmap.close?.();
        setFailed(true);
        return;
      }
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close?.();
      setDataUrl(canvas.toDataURL('image/png'));
    } catch {
      if (gen === reqGenRef.current) {
        setFailed(true);
      }
    } finally {
      if (gen === reqGenRef.current) {
        setLoading(false);
      }
    }
  };

  return (
    <div className="rounded-lg border border-[#1E2636] bg-[#0B0E14]/60 p-2">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[11px] font-medium capitalize text-slate-200">{name}</span>
        {width && height && (
          <span className="shrink-0 font-mono text-[10px] text-slate-500">
            {width.toLocaleString()}×{height.toLocaleString()}
          </span>
        )}
      </div>
      {dataUrl ? (
        <img
          src={dataUrl}
          alt={`${name} associated image`}
          className="mt-2 max-h-36 w-full rounded border border-[#1E2636] bg-[#070A0F] object-contain"
        />
      ) : (
        <button
          type="button"
          disabled={loading}
          onClick={() => void load()}
          className="mt-2 flex w-full items-center justify-center gap-1.5 rounded border border-dashed border-[#2B374D] py-3 text-[11px] text-slate-400 transition hover:border-cyan-500/40 hover:text-cyan-300"
        >
          <ImageIcon className="h-3.5 w-3.5" />
          {loading ? 'Loading…' : failed ? 'Unavailable (retry)' : 'Load preview'}
        </button>
      )}
    </div>
  );
}

export function MetadataTab({ source }: MetadataTabProps) {
  const { metadata } = source;
  const [propQuery, setPropQuery] = useState('');
  const [xmlOpen, setXmlOpen] = useState(false);
  const [copiedXml, setCopiedXml] = useState(false);

  useEffect(() => {
    setPropQuery('');
    setXmlOpen(false);
    setCopiedXml(false);
  }, [source]);

  const filteredProps = useMemo(() => {
    const entries = Object.entries(metadata.properties);
    const q = propQuery.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      ([k, v]) => k.toLowerCase().includes(q) || v.toLowerCase().includes(q)
    );
  }, [metadata.properties, propQuery]);

  const handleCopyXml = async () => {
    if (!metadata.rawOmeXml) return;
    try {
      await navigator.clipboard.writeText(metadata.rawOmeXml);
      setCopiedXml(true);
      setTimeout(() => setCopiedXml(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  return (
    <div className="space-y-4 p-3 text-xs">
      {/* Core Summary */}
      <section className="space-y-2 rounded-lg border border-[#1E2636] bg-[#0B0E14]/60 p-3">
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Slide Summary
        </h3>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-[11px]">
          <dt className="text-slate-500">Format</dt>
          <dd className="truncate font-medium text-slate-200">{metadata.formatLabel}</dd>
          <dt className="text-slate-500">Engine</dt>
          <dd className="font-mono text-cyan-300">{source.engine}</dd>
          <dt className="text-slate-500">Dimensions</dt>
          <dd className="font-mono text-slate-200">
            {metadata.width.toLocaleString()} × {metadata.height.toLocaleString()} px
          </dd>
          <dt className="text-slate-500">Mode</dt>
          <dd className="capitalize text-slate-200">
            {metadata.renderMode} ({metadata.dtype})
          </dd>
          <dt className="text-slate-500">Channels</dt>
          <dd className="font-mono text-slate-200">{metadata.channels.length}</dd>
          <dt className="text-slate-500">Z / T</dt>
          <dd className="font-mono text-slate-200">
            {metadata.sizeZ} / {metadata.sizeT}
          </dd>
          <dt className="text-slate-500">MPP</dt>
          <dd className="font-mono text-slate-200">
            {metadata.mppX !== undefined ? (
              <span>
                {metadata.mppX.toFixed(4)}
                {metadata.mppY !== undefined && Math.abs(metadata.mppY - metadata.mppX) > 1e-5
                  ? ` × ${metadata.mppY.toFixed(4)}`
                  : ''}{' '}
                µm/px
              </span>
            ) : (
              <span className="text-amber-300">Uncalibrated</span>
            )}
          </dd>
          {metadata.calibrationSource && (
            <>
              <dt className="text-slate-500">Calibration</dt>
              <dd className="truncate text-slate-300">{metadata.calibrationSource}</dd>
            </>
          )}
        </dl>
      </section>

      {/* Pyramid Levels */}
      <section className="space-y-2">
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Pyramid Levels ({metadata.levels.length})
        </h3>
        <div className="overflow-hidden rounded-lg border border-[#1E2636] bg-[#0B0E14]/60">
          <table className="w-full text-left font-mono text-[10px]">
            <thead className="border-b border-[#1E2636] bg-[#121722] text-slate-400">
              <tr>
                <th className="px-2 py-1.5 font-medium">L</th>
                <th className="px-2 py-1.5 font-medium">Size</th>
                <th className="px-2 py-1.5 font-medium">Tile</th>
                <th className="px-2 py-1.5 text-right font-medium">DS</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E2636]/70 text-slate-300">
              {metadata.levels.map((lvl) => (
                <tr key={lvl.level} className="hover:bg-white/[0.03]">
                  <td className="px-2 py-1 text-cyan-300">{lvl.level}</td>
                  <td className="px-2 py-1">
                    {lvl.width.toLocaleString()}×{lvl.height.toLocaleString()}
                  </td>
                  <td className="px-2 py-1 text-slate-400">
                    {lvl.tileWidth}×{lvl.tileHeight}
                  </td>
                  <td className="px-2 py-1 text-right text-slate-400">
                    {Number(lvl.downsample.toPrecision(3))}×
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Associated Images */}
      {metadata.associatedImages.length > 0 && source.getAssociatedImage && (
        <section className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Associated Images ({metadata.associatedImages.length})
          </h3>
          <div className="space-y-2">
            {metadata.associatedImages.map((img) => (
              <AssociatedImageCard
                key={`${source.id}:${img.name}`}
                source={source}
                name={img.name}
                width={img.width}
                height={img.height}
              />
            ))}
          </div>
        </section>
      )}

      {/* Searchable Properties */}
      {Object.keys(metadata.properties).length > 0 && (
        <section className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Properties ({Object.keys(metadata.properties).length})
          </h3>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={propQuery}
              onChange={(e) => setPropQuery(e.target.value)}
              placeholder="Filter properties…"
              className="w-full rounded-md border border-[#1E2636] bg-[#0B0E14] py-1.5 pl-8 pr-2.5 text-[11px] text-slate-200 placeholder-slate-500 focus:border-cyan-500/60 focus:outline-none"
            />
          </div>
          <div className="max-h-56 overflow-y-auto rounded-lg border border-[#1E2636] bg-[#0B0E14]/60">
            <table className="w-full text-left text-[10px]">
              <tbody className="divide-y divide-[#1E2636]/70">
                {filteredProps.map(([k, v]) => (
                  <tr key={k} className="align-top hover:bg-white/[0.03]">
                    <td className="break-all px-2 py-1.5 font-mono text-slate-400">{k}</td>
                    <td className="break-all px-2 py-1.5 font-mono text-slate-200">{v}</td>
                  </tr>
                ))}
                {filteredProps.length === 0 && (
                  <tr>
                    <td colSpan={2} className="px-2 py-3 text-center text-slate-500">
                      No matching properties
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Raw OME-XML */}
      {metadata.rawOmeXml && (
        <section className="rounded-lg border border-[#1E2636] bg-[#0B0E14]/60">
          <div className="flex items-center justify-between px-2.5 py-2">
            <button
              type="button"
              onClick={() => setXmlOpen((v) => !v)}
              className="flex items-center gap-1.5 text-[11px] font-medium text-slate-300 hover:text-cyan-300"
            >
              {xmlOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              Raw OME-XML
            </button>
            {xmlOpen && (
              <button
                type="button"
                onClick={() => void handleCopyXml()}
                className="inline-flex items-center gap-1 rounded border border-[#1E2636] px-1.5 py-0.5 text-[10px] text-slate-300 hover:border-cyan-500/40 hover:text-cyan-300"
              >
                {copiedXml ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                {copiedXml ? 'Copied' : 'Copy'}
              </button>
            )}
          </div>
          {xmlOpen && (
            <pre className="max-h-64 overflow-auto border-t border-[#1E2636] p-2.5 font-mono text-[10px] leading-relaxed text-slate-400">
              {metadata.rawOmeXml}
            </pre>
          )}
        </section>
      )}
    </div>
  );
}
