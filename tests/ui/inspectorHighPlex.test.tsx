import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ChannelHistogram, SlideMetadata, SlideSource } from '../../src/core/types';
import { TileCache } from '../../src/core/tileCache';
import { useViewerStore } from '../../src/state/viewerStore';
import { InspectorPanel } from '../../src/ui/InspectorPanel';
import { MetadataTab } from '../../src/ui/MetadataTab';
import { ViewportCanvas } from '../../src/ui/ViewportCanvas';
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

describe('MetadataTab associated image isolation', () => {
  it('clears Slide A macro preview on switch to Slide B, renders Slide B preview, and closes stale bitmaps', async () => {
    const drawImage = vi.fn();
    const getCtxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockImplementation(() => ({ drawImage }) as unknown as CanvasRenderingContext2D);
    let nextLabel = 'SLIDE_A';
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockImplementation(() => `data:image/png;base64,${nextLabel}`);

    try {
      const makeMacroSource = (id: string, getAssociatedImage: SlideSource['getAssociatedImage']): SlideSource => ({
        id,
        engine: 'openslide-wasm',
        metadata: {
          name: `${id}.svs`,
          formatLabel: 'Aperio SVS',
          width: 4096,
          height: 4096,
          levels: [
            {
              level: 0,
              width: 4096,
              height: 4096,
              tileWidth: 256,
              tileHeight: 256,
              downsample: 1,
              cols: 16,
              rows: 16,
            },
          ],
          renderMode: 'brightfield',
          dtype: 'uint8',
          channels: [{ index: 0, name: 'Brightfield RGB', defaultColor: [255, 255, 255] }],
          sizeZ: 1,
          sizeT: 1,
          associatedImages: [{ name: 'macro', width: 120, height: 80 }],
          properties: {},
        },
        getTile: vi.fn(async () => ({
          width: 256,
          height: 256,
          channels: 4 as const,
          dtype: 'uint8' as const,
          data: new Uint8Array(256 * 256 * 4),
          byteLength: 256 * 256 * 4,
        })),
        getThumbnail: vi.fn(async () => null),
        getAssociatedImage,
        close: vi.fn(async () => {}),
      });

      const bitmapA = { width: 120, height: 80, close: vi.fn() } as unknown as ImageBitmap;
      const bitmapB = { width: 120, height: 80, close: vi.fn() } as unknown as ImageBitmap;
      let resolveStaleA!: (bm: ImageBitmap | null) => void;
      const staleBitmapA = { width: 120, height: 80, close: vi.fn() } as unknown as ImageBitmap;

      const sourceA = makeMacroSource('slide-a', vi.fn(async () => bitmapA));
      const sourceB = makeMacroSource('slide-b', vi.fn(async () => bitmapB));
      const sourceSlowA = makeMacroSource(
        'slide-slow-a',
        vi.fn(
          () =>
            new Promise<ImageBitmap | null>((resolve) => {
              resolveStaleA = resolve;
            })
        )
      );

      const { rerender } = render(<MetadataTab source={sourceA} />);

      // Load Slide A preview
      fireEvent.click(screen.getByRole('button', { name: /Load preview/i }));
      const imgA = await screen.findByAltText('macro associated image');
      expect(imgA).toHaveAttribute('src', 'data:image/png;base64,SLIDE_A');

      // Switch to Slide B (same 'macro' name) -> Slide A preview must clear immediately
      nextLabel = 'SLIDE_B';
      rerender(<MetadataTab source={sourceB} />);
      expect(screen.queryByAltText('macro associated image')).not.toBeInTheDocument();

      // Load Slide B preview
      fireEvent.click(screen.getByRole('button', { name: /Load preview/i }));
      const imgB = await screen.findByAltText('macro associated image');
      expect(imgB).toHaveAttribute('src', 'data:image/png;base64,SLIDE_B');

      // Start a slow fetch on Slide slow-A, switch back to Slide B before it resolves
      nextLabel = 'STALE_A';
      rerender(<MetadataTab source={sourceSlowA} />);
      fireEvent.click(screen.getByRole('button', { name: /Load preview/i }));
      rerender(<MetadataTab source={sourceB} />);
      resolveStaleA(staleBitmapA);

      await waitFor(() => {
        expect(staleBitmapA.close).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByAltText('macro associated image')).not.toBeInTheDocument();
    } finally {
      getCtxSpy.mockRestore();
      toDataUrlSpy.mockRestore();
    }
  });
});

describe('ViewportCanvas overlay pointer isolation', () => {
  it('does not hijack pointer capture or append measurements when interacting with ZStackBar, Minimap, or delete buttons', () => {
    const cache = new TileCache();
    const { source } = make60ChSource();
    source.metadata.sizeZ = 3;
    const onAddMeasurement = vi.fn();
    const onRemoveMeasurement = vi.fn();
    const onZChange = vi.fn();

    const { container } = render(
      <ViewportCanvas
        source={source}
        tileCache={cache}
        channelConfigs={[]}
        brightfieldConfig={{ brightness: 0, contrast: 1, gamma: 1, saturation: 1 }}
        zIndex={0}
        tool="distance"
        measurements={[
          {
            id: 'm1',
            kind: 'distance',
            points: [
              { x: 6000, y: 6000 },
              { x: 10000, y: 10000 },
            ],
          },
        ]}
        cursorSlidePos={null}
        onZChange={onZChange}
        onAddMeasurement={onAddMeasurement}
        onRemoveMeasurement={onRemoveMeasurement}
        onCursorMove={vi.fn()}
      />
    );

    const outerContainer = container.firstElementChild as HTMLElement;
    const canvas = screen.getByTestId('viewport-canvas') as HTMLCanvasElement;
    const outerCaptureSpy = vi.fn();
    const canvasCaptureSpy = vi.fn();
    Object.defineProperty(outerContainer, 'setPointerCapture', {
      value: outerCaptureSpy,
      configurable: true,
    });
    Object.defineProperty(canvas, 'setPointerCapture', {
      value: canvasCaptureSpy,
      configurable: true,
    });

    // Z-stack slider interaction
    const zSlider = screen.getByTestId('z-slider');
    fireEvent.pointerDown(zSlider, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(zSlider, { button: 0, pointerId: 1 });
    fireEvent.doubleClick(zSlider);

    // Minimap interaction
    const minimap = screen.getByRole('button', { name: /Slide minimap navigator/i });
    Object.defineProperty(minimap, 'setPointerCapture', {
      value: vi.fn(),
      configurable: true,
    });
    fireEvent.pointerDown(minimap, { button: 0, pointerId: 2, clientX: 20, clientY: 20 });
    fireEvent.pointerUp(minimap, { button: 0, pointerId: 2, clientX: 20, clientY: 20 });
    fireEvent.doubleClick(minimap);

    // Measurement delete button interaction
    const deleteBtn = screen.getByRole('button', { name: /Remove measurement/i });
    fireEvent.pointerDown(deleteBtn, { button: 0, pointerId: 3 });
    fireEvent.pointerUp(deleteBtn, { button: 0, pointerId: 3 });
    fireEvent.click(deleteBtn);
    expect(onRemoveMeasurement).toHaveBeenCalledWith('m1');

    // No overlay interaction may invoke setPointerCapture on viewport container/canvas or add measurements
    expect(outerCaptureSpy).not.toHaveBeenCalled();
    expect(canvasCaptureSpy).not.toHaveBeenCalled();
    expect(onAddMeasurement).not.toHaveBeenCalled();

    // Direct canvas clicks in distance tool mode DO capture on canvas and create a measurement on double-click
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 4, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(canvas, { button: 0, pointerId: 4, clientX: 100, clientY: 100 });
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 5, clientX: 220, clientY: 180 });
    fireEvent.pointerUp(canvas, { button: 0, pointerId: 5, clientX: 220, clientY: 180 });
    fireEvent.doubleClick(canvas);

    expect(outerCaptureSpy).not.toHaveBeenCalled();
    expect(canvasCaptureSpy).toHaveBeenCalledTimes(2);
    expect(onAddMeasurement).toHaveBeenCalledTimes(1);
  });
});
