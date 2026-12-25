import {
  Crosshair,
  Info,
  PanelRightClose,
  PanelRightOpen,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  MAX_INITIAL_ACTIVE_CHANNELS,
  type ChannelHistogram,
  type DecodedBoundaries,
  type DecodedSpots,
  type DecodedTranscripts,
  type SlideSource,
  type SpatialSummary,
} from '../core/types';
import type {
  BrightfieldRenderConfig,
  ChannelRenderConfig,
} from '../renderer/tileRenderer';
import type { SpatialLayerSettings } from '../state/bridgeStore';
import type { InspectorTab } from '../state/viewerStore';
import { BrightfieldControls } from './BrightfieldControls';
import { ChannelRow } from './ChannelRow';
import { MetadataTab } from './MetadataTab';
import { SpatialTab } from './SpatialTab';

export interface InspectorPanelProps {
  source: SlideSource;
  channelConfigs: ChannelRenderConfig[];
  brightfieldConfig: BrightfieldRenderConfig;
  activeTab: InspectorTab;
  zIndex: number;
  spatialSummary?: SpatialSummary | null;
  spatialSettings?: SpatialLayerSettings;
  spatialTranscripts?: DecodedTranscripts | null;
  spatialCellBoundaries?: DecodedBoundaries | null;
  spatialNucleusBoundaries?: DecodedBoundaries | null;
  spatialSpots?: DecodedSpots | null;
  spatialLoading?: boolean;
  spatialError?: string | null;
  getChannelHistogram: (channelIndex: number) => ChannelHistogram | undefined;
  isChannelHistogramLoading: (channelIndex: number) => boolean;
  onTabChange: (tab: InspectorTab) => void;
  onToggleChannel: (channelIndex: number) => void;
  onUpdateChannel: (channelIndex: number, patch: Partial<ChannelRenderConfig>) => void;
  onRequestHistogram: (channelIndex: number) => Promise<ChannelHistogram | null>;
  onAutoContrastChannel: (channelIndex: number) => Promise<void>;
  onAllChannelsOff: () => void;
  onResetChannels: () => void;
  onAutoContrastVisible: () => Promise<void>;
  onUpdateBrightfield: (patch: Partial<BrightfieldRenderConfig>) => void;
  onResetBrightfield: () => void;
  onUpdateSpatialSettings?: (patch: Partial<SpatialLayerSettings>) => void;
  onToggleSpatialGene?: (geneId: number) => void;
  onSelectTop5SpatialGenes?: () => void;
  onClearSpatialGenes?: () => void;
  onSetSpatialGeneColor?: (geneId: number, rgb: [number, number, number]) => void;
  open: boolean;
  onToggleOpen: () => void;
}

export function InspectorPanel({
  source,
  channelConfigs,
  brightfieldConfig,
  activeTab,
  zIndex,
  spatialSummary = null,
  spatialSettings,
  spatialTranscripts = null,
  spatialCellBoundaries = null,
  spatialNucleusBoundaries = null,
  spatialSpots = null,
  spatialLoading = false,
  spatialError = null,
  getChannelHistogram,
  isChannelHistogramLoading,
  onTabChange,
  onToggleChannel,
  onUpdateChannel,
  onRequestHistogram,
  onAutoContrastChannel,
  onAllChannelsOff,
  onResetChannels,
  onAutoContrastVisible,
  onUpdateBrightfield,
  onResetBrightfield,
  onUpdateSpatialSettings,
  onToggleSpatialGene,
  onSelectTop5SpatialGenes,
  onClearSpatialGenes,
  onSetSpatialGeneColor,
  open,
  onToggleOpen,
}: InspectorPanelProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedChannels, setExpandedChannels] = useState<Set<number>>(() => new Set());

  useEffect(() => {
    setSearchQuery('');
    setExpandedChannels(new Set());
  }, [source.id]);

  // Lazily refresh already-expanded channels only when Z changes.
  useEffect(() => {
    if (source.metadata.renderMode !== 'fluorescence') return;
    expandedChannels.forEach((chIdx) => {
      void onRequestHistogram(chIdx);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zIndex]);

  const configByIndex = useMemo(() => {
    const map = new Map<number, ChannelRenderConfig>();
    for (const cfg of channelConfigs) {
      map.set(cfg.index, cfg);
    }
    return map;
  }, [channelConfigs]);

  const activeCount = useMemo(
    () => channelConfigs.filter((c) => c.visible).length,
    [channelConfigs]
  );

  const filteredChannels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return source.metadata.channels;
    return source.metadata.channels.filter((ch) =>
      ch.name.toLowerCase().includes(q)
    );
  }, [source.metadata.channels, searchQuery]);

  const handleToggleExpand = (channelIndex: number) => {
    setExpandedChannels((prev) => {
      const next = new Set(prev);
      if (next.has(channelIndex)) {
        next.delete(channelIndex);
      } else {
        next.add(channelIndex);
        void onRequestHistogram(channelIndex);
      }
      return next;
    });
  };

  const handleAutoContrast = (channelIndex: number) => {
    setExpandedChannels((prev) => {
      if (prev.has(channelIndex)) return prev;
      const next = new Set(prev);
      next.add(channelIndex);
      return next;
    });
    void onAutoContrastChannel(channelIndex);
  };

  if (!open) {
    return (
      <aside className="flex h-full w-10 shrink-0 flex-col items-center border-l border-[#1E2636] bg-[#121722] py-2">
        <button
          type="button"
          onClick={onToggleOpen}
          title="Expand inspector panel"
          aria-label="Expand inspector panel"
          className="rounded-md p-1.5 text-slate-400 transition hover:bg-white/5 hover:text-cyan-300"
        >
          <PanelRightOpen className="h-4 w-4" />
        </button>
      </aside>
    );
  }

  const isFluorescence = source.metadata.renderMode === 'fluorescence';
  const isHighPlex =
    isFluorescence && source.metadata.channels.length > MAX_INITIAL_ACTIVE_CHANNELS;

  return (
    <aside className="flex h-full w-80 shrink-0 flex-col border-l border-[#1E2636] bg-[#121722]">
      {/* Tab bar */}
      <div className="flex items-center justify-between border-b border-[#1E2636] px-2 py-1.5">
        <div className="flex flex-1 gap-1 rounded-md bg-[#0B0E14]/80 p-0.5">
          <button
            data-testid="tab-channels"
            type="button"
            onClick={() => onTabChange('channels')}
            className={`flex flex-1 items-center justify-center gap-1 rounded px-2 py-1 text-xs font-medium transition ${
              activeTab === 'channels'
                ? 'bg-[#1E2636] text-cyan-300 shadow-sm'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            {isFluorescence ? 'Channels' : 'Adjust'}
          </button>
          {spatialSummary !== null && (
            <button
              data-testid="tab-spatial"
              type="button"
              onClick={() => onTabChange('spatial')}
              className={`flex flex-1 items-center justify-center gap-1 rounded px-2 py-1 text-xs font-medium transition ${
                activeTab === 'spatial'
                  ? 'bg-[#1E2636] text-cyan-300 shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Crosshair className="h-3.5 w-3.5" />
              Spatial
            </button>
          )}
          <button
            data-testid="tab-info"
            type="button"
            onClick={() => onTabChange('info')}
            className={`flex flex-1 items-center justify-center gap-1 rounded px-2 py-1 text-xs font-medium transition ${
              activeTab === 'info'
                ? 'bg-[#1E2636] text-cyan-300 shadow-sm'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Info className="h-3.5 w-3.5" />
            Info
          </button>
        </div>

        <button
          type="button"
          onClick={onToggleOpen}
          title="Collapse inspector panel"
          aria-label="Collapse inspector panel"
          className="ml-1.5 rounded-md p-1.5 text-slate-400 transition hover:bg-white/5 hover:text-slate-200"
        >
          <PanelRightClose className="h-4 w-4" />
        </button>
      </div>

      {/* Tab Body */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {activeTab === 'spatial' && spatialSummary !== null && spatialSettings ? (
          <SpatialTab
            summary={spatialSummary}
            settings={spatialSettings}
            transcripts={spatialTranscripts}
            cellBoundaries={spatialCellBoundaries}
            nucleusBoundaries={spatialNucleusBoundaries}
            spots={spatialSpots}
            loading={spatialLoading}
            error={spatialError}
            onUpdateSettings={(patch) => onUpdateSpatialSettings?.(patch)}
            onToggleGene={(geneId) => onToggleSpatialGene?.(geneId)}
            onSelectTop5Genes={() => onSelectTop5SpatialGenes?.()}
            onClearGenes={() => onClearSpatialGenes?.()}
            onSetGeneColor={(geneId, rgb) => onSetSpatialGeneColor?.(geneId, rgb)}
          />
        ) : activeTab === 'info' ? (
          <MetadataTab source={source} />
        ) : isFluorescence ? (
          <div className="space-y-2.5 p-3">
            {/* Search */}
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
              <input
                data-testid="channel-search"
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search channels..."
                className="w-full rounded-md border border-[#1E2636] bg-[#0B0E14] py-1.5 pl-8 pr-7 text-xs text-slate-100 placeholder-slate-500 transition focus:border-cyan-500/60 focus:outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear channel search"
                  className="absolute right-2 top-1.5 rounded p-0.5 text-slate-500 hover:text-slate-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* High-plex banner */}
            {isHighPlex && (
              <div className="flex items-center justify-between rounded-lg border border-cyan-500/25 bg-cyan-500/10 px-2.5 py-1.5 text-[11px]">
                <span className="font-mono font-medium text-cyan-200">
                  {activeCount} / {source.metadata.channels.length} active
                </span>
                <span className="text-[10px] text-cyan-300/80">High-plex lazy mode</span>
              </div>
            )}

            {/* Bulk Actions */}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onAllChannelsOff}
                className="flex-1 rounded-md border border-[#1E2636] bg-[#0B0E14]/70 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:border-slate-500 hover:text-white"
              >
                All Off
              </button>
              <button
                type="button"
                onClick={onResetChannels}
                className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-[#1E2636] bg-[#0B0E14]/70 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:border-slate-500 hover:text-white"
              >
                <RotateCcw className="h-3 w-3" />
                Reset
              </button>
              <button
                type="button"
                onClick={() => void onAutoContrastVisible()}
                disabled={activeCount === 0}
                className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-cyan-500/35 bg-cyan-500/10 px-2 py-1 text-[11px] font-medium text-cyan-200 transition hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Sparkles className="h-3 w-3" />
                Auto Visible
              </button>
            </div>

            {!isHighPlex && (
              <div className="flex items-center justify-between px-0.5 text-[10px] text-slate-500">
                <span className="font-mono">
                  {activeCount} / {source.metadata.channels.length} active
                </span>
                <span>Additive blend</span>
              </div>
            )}

            {/* Channel list */}
            <div className="space-y-1.5">
              {filteredChannels.map((ch) => {
                const cfg = configByIndex.get(ch.index);
                if (!cfg) return null;
                return (
                  <ChannelRow
                    key={ch.index}
                    channel={ch}
                    config={cfg}
                    dtype={source.metadata.dtype}
                    histogram={getChannelHistogram(ch.index)}
                    histogramLoading={isChannelHistogramLoading(ch.index)}
                    expanded={expandedChannels.has(ch.index)}
                    onToggleExpand={handleToggleExpand}
                    onToggleVisible={onToggleChannel}
                    onUpdate={onUpdateChannel}
                    onAutoContrast={handleAutoContrast}
                  />
                );
              })}
              {filteredChannels.length === 0 && (
                <div className="rounded-lg border border-dashed border-[#1E2636] py-6 text-center text-xs text-slate-500">
                  No channels match &ldquo;{searchQuery}&rdquo;
                </div>
              )}
            </div>
          </div>
        ) : (
          <BrightfieldControls
            config={brightfieldConfig}
            onChange={onUpdateBrightfield}
            onReset={onResetBrightfield}
          />
        )}
      </div>
    </aside>
  );
}
