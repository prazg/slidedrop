import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  Plug,
  Terminal,
  Unplug,
  X,
  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { validateLoopbackUrl } from '../bridge/bridgeClient';
import { SlideLoadError } from '../core/errors';
import type { BridgeHealth } from '../core/types';
import { DEFAULT_BRIDGE_URL } from '../state/bridgeStore';

export interface BridgeModalProps {
  open: boolean;
  onClose: () => void;
  connected: boolean;
  connecting: boolean;
  baseUrl: string;
  health: BridgeHealth | null;
  error: string | null;
  onConnect: (url: string, token: string) => Promise<boolean>;
  onDisconnect: () => void;
}

const CANONICAL_READERS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'czi', label: 'CZI' },
  { key: 'isyntax', label: 'iSyntax' },
  { key: 'vsi', label: 'VSI' },
  { key: 'openslide', label: 'OpenSlide' },
  { key: 'tifffile', label: 'TIFF' },
  { key: 'raster', label: 'Raster' },
  { key: 'duckdb', label: 'DuckDB' },
];

const QUICK_START_CLI =
  'uv run --project bridge slidedrop-bridge serve /path/to/slides --serve-ui --open';

export function BridgeModal({
  open,
  onClose,
  connected,
  connecting,
  baseUrl,
  health,
  error,
  onConnect,
  onDisconnect,
}: BridgeModalProps) {
  const [urlInput, setUrlInput] = useState(baseUrl || DEFAULT_BRIDGE_URL);
  const [tokenInput, setTokenInput] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (open) {
      setUrlInput(baseUrl || DEFAULT_BRIDGE_URL);
      setLocalError(null);
    }
  }, [open, baseUrl]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const readerRows = useMemo(() => {
    if (!health?.readers) return [];
    const seen = new Set<string>();
    const rows: Array<{
      key: string;
      label: string;
      available: boolean;
      backend: string | null;
      installHint?: string;
    }> = [];

    for (const def of CANONICAL_READERS) {
      const cap = health.readers[def.key];
      if (!cap) continue;
      seen.add(def.key);
      rows.push({
        key: def.key,
        label: def.label,
        available: cap.available,
        backend: cap.backend,
        installHint: cap.installHint,
      });
    }

    for (const [key, cap] of Object.entries(health.readers)) {
      if (seen.has(key)) continue;
      rows.push({
        key,
        label: key.toUpperCase(),
        available: cap.available,
        backend: cap.backend,
        installHint: cap.installHint,
      });
    }
    return rows;
  }, [health]);

  if (!open) return null;

  const displayError = localError ?? error;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    let validated: string;
    try {
      validated = validateLoopbackUrl(urlInput.trim());
    } catch (err) {
      setLocalError(
        err instanceof SlideLoadError
          ? err.userMessage
          : 'Bridge URL must be strictly http://127.0.0.1[:port] or http://localhost[:port].'
      );
      return;
    }

    const token = tokenInput.trim();
    if (!token) {
      setLocalError('Enter the session token printed by slidedrop-bridge.');
      return;
    }

    await onConnect(validated, token);
  };

  const handleCopyCli = async () => {
    try {
      await navigator.clipboard.writeText(QUICK_START_CLI);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API may be blocked in headless or non-secure contexts.
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#070A0F]/80 p-4 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Local SlideDrop Bridge"
      data-testid="bridge-modal"
    >
      <div
        className="w-full max-w-lg rounded-xl border border-[#2B374D] bg-[#121722] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[#1E2636] px-4 py-3">
          <div className="flex items-center gap-2">
            <span
              className={`flex h-7 w-7 items-center justify-center rounded-lg border ${
                connected
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : 'border-cyan-500/35 bg-cyan-500/10 text-cyan-300'
              }`}
            >
              <Plug className="h-4 w-4" />
            </span>
            <div>
              <div className="text-sm font-semibold text-slate-100">
                Local Companion Bridge
              </div>
              <div className="text-[11px] text-slate-400">
                Loopback-only (127.0.0.1) for .czi, .isyntax, .vsi &amp; DuckDB Parquet
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close bridge modal"
            className="rounded-md p-1 text-slate-400 transition hover:bg-white/5 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-slate-300">
                Loopback URL
              </span>
              <input
                data-testid="bridge-url-input"
                type="text"
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  if (localError) setLocalError(null);
                }}
                placeholder={DEFAULT_BRIDGE_URL}
                className="w-full rounded-md border border-[#1E2636] bg-[#0B0E14] px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder-slate-500 transition focus:border-cyan-500/60 focus:outline-none"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-slate-300">
                Bearer Token
              </span>
              <input
                data-testid="bridge-token-input"
                type="password"
                value={tokenInput}
                onChange={(e) => {
                  setTokenInput(e.target.value);
                  if (localError) setLocalError(null);
                }}
                placeholder="Paste session token"
                autoComplete="off"
                className="w-full rounded-md border border-[#1E2636] bg-[#0B0E14] px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder-slate-500 transition focus:border-cyan-500/60 focus:outline-none"
              />
            </label>
          </div>

          {displayError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-950/50 px-3 py-2 text-xs text-rose-200"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
              <span>{displayError}</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <div className="text-[11px] text-slate-400">
              {connected && health ? (
                <span className="inline-flex items-center gap-1.5 text-emerald-300">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Connected · v{health.version} · {health.datasetCount} dataset
                  {health.datasetCount === 1 ? '' : 's'}
                </span>
              ) : (
                <span>Token is stored in tab-scoped sessionStorage only.</span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {connected && (
                <button
                  data-testid="bridge-disconnect-btn"
                  type="button"
                  onClick={onDisconnect}
                  className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-200 transition hover:bg-rose-500/20"
                >
                  <Unplug className="h-3.5 w-3.5" />
                  Disconnect
                </button>
              )}
              <button
                data-testid="bridge-connect-btn"
                type="submit"
                disabled={connecting}
                className="inline-flex items-center gap-1.5 rounded-md bg-cyan-400 px-3.5 py-1.5 text-xs font-semibold text-[#061017] transition hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {connecting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plug className="h-3.5 w-3.5" />
                )}
                {connected ? 'Reconnect' : 'Connect'}
              </button>
            </div>
          </div>

          {/* Reader capabilities when connected */}
          {connected && readerRows.length > 0 && (
            <div className="space-y-2 border-t border-[#1E2636] pt-3">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Reader Capabilities
              </div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {readerRows.map((row) => (
                  <div
                    key={row.key}
                    className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 ${
                      row.available
                        ? 'border-emerald-500/25 bg-emerald-500/5'
                        : 'border-[#1E2636] bg-[#0B0E14]/60'
                    }`}
                  >
                    {row.available ? (
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    ) : (
                      <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" />
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`text-xs font-medium ${
                            row.available ? 'text-slate-100' : 'text-slate-400'
                          }`}
                        >
                          {row.label}
                        </span>
                        {row.available && row.backend && (
                          <span className="truncate rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] text-emerald-300">
                            {row.backend}
                          </span>
                        )}
                      </div>
                      {!row.available && row.installHint && (
                        <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                          {row.installHint}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Quick-start CLI snippet */}
          <div className="space-y-2 border-t border-[#1E2636] pt-3">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                <Terminal className="h-3 w-3 text-cyan-400" />
                Quick Start
              </span>
              <button
                type="button"
                onClick={() => void handleCopyCli()}
                className="inline-flex items-center gap-1 rounded border border-[#2B374D] bg-[#0B0E14] px-2 py-0.5 text-[10px] font-medium text-slate-300 transition hover:border-cyan-500/50 hover:text-cyan-200"
              >
                {copied ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-400" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    Copy
                  </>
                )}
              </button>
            </div>
            <pre className="overflow-x-auto rounded-lg border border-[#1E2636] bg-[#0B0E14] px-3 py-2 font-mono text-[11px] text-cyan-200">
              <code>{QUICK_START_CLI}</code>
            </pre>
            <p className="text-[11px] text-slate-500">
              Safari tip: pass <code className="font-mono text-slate-300">--serve-ui</code> so
              the viewer and bridge share the same <code className="font-mono text-slate-300">127.0.0.1</code> origin.
            </p>
          </div>
        </form>
      </div>
    </div>
  );
}
