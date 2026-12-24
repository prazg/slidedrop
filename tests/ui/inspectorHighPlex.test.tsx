import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ChannelHistogram, SlideMetadata, SlideSource } from '../../src/core/types';
import { useViewerStore } from '../../src/state/viewerStore';
import { InspectorPanel } from '../../src/ui/InspectorPanel';
import { useEffect } from 'react';

function make60ChSource() {
  const names = Array.from({ length: 60 }, (_, i) => {
    if (i === 0) return 'DAPI';
    if (i === 1) return 'PanCK';
    if (i === 14) return 'CD8A';
    if (i === 27) return 'CD8B';
    if (i === 42) return 'Granzyme-CD8';
    return `Biomarker-${i + 1}`;
  });

  const metadata: SlideMetadata = {
    name: 'xenium_60ch.ome.tif',
    formatLabel: 'OME-TIFF',
    width: 16384,
    height: 16384,
    levels: [
      {
        level: 0,
        width: 16384,
        height: 16384,
        tileWidth: 256,
        tileHeight: 256,
        downsample: 1,
        cols: 64,
        rows: 64,
      },
    ],
    renderMode: 'fluorescence',
    dtype: 'uint16',
    channels: names.map((name, index) => ({
      index,
      name,
      defaultColor: [
        (index * 47 + 60) % 255,
        (index * 89 + 40) % 255,
        (index * 131 + 80) % 255,
      ] as [number, number, number],
    })),
    sizeZ: 1,
    sizeT: 1,
    mppX: 0.2125,
    mppY: 0.2125,
    calibrationSource: 'OME-XML',
    associatedImages: [],
    properties: { Scanner: 'Xenium' },
  };

  const hist: ChannelHistogram = {
    bins: Uint32Array.from({ length: 64 }, (_, i) => (i + 1) * 10),
    min: 0,
    max: 65535,
    p01: 120,
    p998: 12500,
  };

  const sampleChannelHistogram = vi.fn(async () => hist);
  const source: SlideSource = {
    id: 'test-60ch',
    engine: 'ome-tiff',
    metadata,
    getTile: vi.fn(async () => ({
      width: 256,
      height: 256,
      channels: 1 as const,
      dtype: 'uint16' as const,
      data: new Uint16Array(256 * 256),
      byteLength: 256 * 256 * 2,
    })),
    getThumbnail: vi.fn(async () => null),
    sampleChannelHistogram,
    close: vi.fn(async () => {}),
  };

  return { source, sampleChannelHistogram };
}

function InspectorHarness({ source }: { source: SlideSource }) {
  const store = useViewerStore();

  useEffect(() => {
    void store.openSlideSource(source);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  if (!store.source) return null;

  return (
    <InspectorPanel
      source={store.source}
      channelConfigs={store.channelConfigs}
      brightfieldConfig={store.brightfieldConfig}
      activeTab={store.activeTab}
      zIndex={store.zIndex}
      getChannelHistogram={store.getChannelHistogram}
      isChannelHistogramLoading={store.isChannelHistogramLoading}
      onTabChange={store.setActiveTab}
      onToggleChannel={store.toggleChannelVisibility}
      onUpdateChannel={store.setChannelConfig}
      onRequestHistogram={store.ensureChannelHistogram}
      onAutoContrastChannel={store.autoContrastChannel}
      onAllChannelsOff={() => store.setAllChannelsVisible(false)}
      onResetChannels={store.resetChannels}
      onAutoContrastVisible={store.autoContrastVisibleChannels}
      onUpdateBrightfield={store.setBrightfieldConfig}
      onResetBrightfield={store.resetBrightfield}
      open={true}
      onToggleOpen={() => {}}
    />
  );
}

describe('InspectorPanel high-plex behavior (60 channels)', () => {
  it('enables exactly 6 channels, skips eager histograms, filters CD8, lazily loads histogram on Auto/expand, supports All Off and Reset', async () => {
    const { source, sampleChannelHistogram } = make60ChSource();
    render(<InspectorHarness source={source} />);

    // Wait for slide open effect
    const banner = await screen.findByText(/6 \/ 60 active/i);
    expect(banner).toBeInTheDocument();

    const initialCheckboxes = screen.getAllByRole('checkbox');
    expect(initialCheckboxes).toHaveLength(60);
    expect(initialCheckboxes.filter((el) => (el as HTMLInputElement).checked)).toHaveLength(6);

    // Zero eager histogram calls before user interaction
    expect(sampleChannelHistogram).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId('channel-histogram')).toHaveLength(0);

    // Search filters to matching CD8 biomarkers only
    const searchInput = screen.getByTestId('channel-search');
    fireEvent.change(searchInput, { target: { value: 'CD8' } });

    const filteredCheckboxes = screen.getAllByRole('checkbox');
    expect(filteredCheckboxes).toHaveLength(3);
    expect(screen.getByText('CD8A')).toBeInTheDocument();
    expect(screen.getByText('CD8B')).toBeInTheDocument();
    expect(screen.getByText('Granzyme-CD8')).toBeInTheDocument();
    expect(screen.queryByText('DAPI')).not.toBeInTheDocument();

    // Clicking Auto on CD8A triggers sampleChannelHistogram(14, 0) once and renders histogram SVG
    const autoButtons = screen.getAllByRole('button', { name: /^Auto$/i });
    fireEvent.click(autoButtons[0]);

    await waitFor(() => {
      expect(sampleChannelHistogram).toHaveBeenCalledTimes(1);
      expect(sampleChannelHistogram).toHaveBeenCalledWith(14, 0);
      expect(screen.getAllByTestId('channel-histogram')).toHaveLength(1);
    });

    // Expanding CD8B lazily fetches channel 27
    const expandCd8b = screen.getByRole('button', { name: /Expand CD8B/i });
    fireEvent.click(expandCd8b);

    await waitFor(() => {
      expect(sampleChannelHistogram).toHaveBeenCalledTimes(2);
      expect(sampleChannelHistogram).toHaveBeenLastCalledWith(27, 0);
      expect(screen.getAllByTestId('channel-histogram')).toHaveLength(2);
    });

    // Clear search, test All Off and Reset
    fireEvent.change(searchInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /All Off/i }));
    expect(screen.getByText(/0 \/ 60 active/i)).toBeInTheDocument();
    expect(
      screen.getAllByRole('checkbox').filter((el) => (el as HTMLInputElement).checked)
    ).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: /^Reset$/i }));
    expect(screen.getByText(/6 \/ 60 active/i)).toBeInTheDocument();
    expect(
      screen.getAllByRole('checkbox').filter((el) => (el as HTMLInputElement).checked)
    ).toHaveLength(6);
  });
});
