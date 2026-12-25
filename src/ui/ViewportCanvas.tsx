import { AlertCircle } from 'lucide-react';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import type {
  DecodedBoundaries,
  DecodedSpots,
  DecodedTranscripts,
  SlideSource,
  TileCacheLike,
} from '../core/types';
import {
  fitCameraToSlide,
  screenToSlide,
  zoomAtPoint,
  type CameraState,
} from '../renderer/camera';
import { WebGLSpatialOverlay } from '../renderer/spatialOverlay';
import {
  WebGLTileRenderer,
  type BrightfieldRenderConfig,
  type ChannelRenderConfig,
} from '../renderer/tileRenderer';
import type { SpatialLayerSettings, SpatialPickState } from '../state/bridgeStore';
import type {
  MeasurementItem,
  MeasurementPoint,
  ViewerTool,
} from '../state/viewerStore';
import { InspectPopover } from './InspectPopover';
import { MeasurementOverlay } from './MeasurementOverlay';
import { Minimap } from './Minimap';
import { ScaleBar } from './ScaleBar';
import { ZStackBar } from './ZStackBar';

export interface ViewportSpatialData {
  transcripts: DecodedTranscripts | null;
  cellBoundaries: DecodedBoundaries | null;
  nucleusBoundaries: DecodedBoundaries | null;
  spots: DecodedSpots | null;
}

export interface ViewportCanvasHandle {
  fitToSlide: () => void;
  zoomOneToOne: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  rotate90: () => void;
  resetRotation: () => void;
  getCanvas: () => HTMLCanvasElement | null;
  getOverlayCanvas: () => HTMLCanvasElement | null;
  getCamera: () => CameraState;
  commitDraftMeasurement: () => void;
  cancelDraftMeasurement: () => void;
}

export interface ViewportCanvasProps {
  source: SlideSource;
  tileCache: TileCacheLike;
  channelConfigs: ChannelRenderConfig[];
  brightfieldConfig: BrightfieldRenderConfig;
  zIndex: number;
  tool: ViewerTool;
  measurements: MeasurementItem[];
  cursorSlidePos: MeasurementPoint | null;
  minimapVisible?: boolean;
  hasSpatialOverlays?: boolean;
  spatialData?: ViewportSpatialData;
  spatialSettings?: SpatialLayerSettings;
  pickState?: SpatialPickState | null;
  onZChange: (z: number) => void;
  onAddMeasurement: (item: MeasurementItem) => void;
  onRemoveMeasurement: (id: string) => void;
  onCursorMove: (pos: MeasurementPoint | null) => void;
  onViewportChange?: (camera: CameraState, viewW: number, viewH: number) => void;
  onInspectPoint?: (
    slideX: number,
    slideY: number,
    screenX: number,
    screenY: number,
    zoom: number
  ) => void;
  onDismissPick?: () => void;
}

const MIN_ZOOM_FLOOR = 1e-4;
const MAX_ZOOM = 32;

export function deduplicateMeasurementPoints(
  points: MeasurementPoint[],
  zoom: number
): MeasurementPoint[] {
  const deduped: MeasurementPoint[] = [];
  const safeZoom = Math.max(zoom, 1e-9);
  for (const pt of points) {
    const prev = deduped[deduped.length - 1];
    if (!prev) {
      deduped.push(pt);
      continue;
    }
    const slideDist = Math.hypot(pt.x - prev.x, pt.y - prev.y);
    const screenDist = slideDist * safeZoom;
    if (slideDist < 1e-3 || screenDist < 2) {
      continue;
    }
    deduped.push(pt);
  }
  return deduped;
}

function getMinZoom(slideW: number, slideH: number, viewW: number, viewH: number): number {
  const fit = Math.min(viewW / Math.max(1, slideW), viewH / Math.max(1, slideH));
  return Math.max(MIN_ZOOM_FLOOR, fit * 0.25);
}

export const ViewportCanvas = forwardRef<ViewportCanvasHandle, ViewportCanvasProps>(
  function ViewportCanvas(
    {
      source,
      tileCache,
      channelConfigs,
      brightfieldConfig,
      zIndex,
      tool,
      measurements,
      cursorSlidePos,
      minimapVisible = true,
      hasSpatialOverlays = false,
      spatialData,
      spatialSettings,
      pickState = null,
      onZChange,
      onAddMeasurement,
      onRemoveMeasurement,
      onCursorMove,
      onViewportChange,
      onInspectPoint,
      onDismissPick,
    },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
    const rendererRef = useRef<WebGLTileRenderer | null>(null);
    const overlayRef = useRef<WebGLSpatialOverlay | null>(null);
    const rafRef = useRef<number | null>(null);
    const lastSlideIdRef = useRef<string | null>(null);
    const hasSpatialOverlaysRef = useRef(hasSpatialOverlays);
    hasSpatialOverlaysRef.current = hasSpatialOverlays;
    const onViewportChangeRef = useRef(onViewportChange);
    onViewportChangeRef.current = onViewportChange;
    const onInspectPointRef = useRef(onInspectPoint);
    onInspectPointRef.current = onInspectPoint;
    const toolRef = useRef(tool);
    toolRef.current = tool;

    const [viewSize, setViewSize] = useState<{ w: number; h: number }>({ w: 800, h: 600 });
    const viewSizeRef = useRef(viewSize);
    viewSizeRef.current = viewSize;

    const [camera, setCameraState] = useState<CameraState>(() =>
      fitCameraToSlide(source.metadata.width, source.metadata.height, 800, 600)
    );
    const cameraRef = useRef(camera);
    cameraRef.current = camera;

    const [webglError, setWebglError] = useState<string | null>(null);
    const [draftPoints, setDraftPoints] = useState<MeasurementPoint[]>([]);
    const [previewPoint, setPreviewPoint] = useState<MeasurementPoint | null>(null);

    const activePointersRef = useRef(new Map<number, { x: number; y: number }>());
    const dragStateRef = useRef<{
      mode: 'pan' | 'rotate' | 'pinch' | 'idle';
      startX: number;
      startY: number;
      startCam: CameraState;
      pinchDist: number;
      moved: boolean;
    }>({
      mode: 'idle',
      startX: 0,
      startY: 0,
      startCam: camera,
      pinchDist: 0,
      moved: false,
    });
    const measurementSeqRef = useRef(1);
    const draftKind = tool === 'distance' || tool === 'area' ? tool : null;
    const draftPointsRef = useRef(draftPoints);
    draftPointsRef.current = draftPoints;
    const draftKindRef = useRef(draftKind);
    draftKindRef.current = draftKind;

    const scheduleRender = useCallback(() => {
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        rendererRef.current?.render();
        overlayRef.current?.render();
      });
    }, []);

    const updateCamera = useCallback(
      (next: CameraState) => {
        cameraRef.current = next;
        setCameraState(next);
        rendererRef.current?.setCamera(next);
        overlayRef.current?.setCamera(next);
        scheduleRender();
        if (hasSpatialOverlaysRef.current) {
          const { w, h } = viewSizeRef.current;
          onViewportChangeRef.current?.(next, w, h);
        }
      },
      [scheduleRender]
    );

    const fitToSlide = useCallback(() => {
      const { w, h } = viewSizeRef.current;
      const next = fitCameraToSlide(source.metadata.width, source.metadata.height, w, h, 0.05);
      updateCamera(next);
    }, [source.metadata.height, source.metadata.width, updateCamera]);

    const zoomOneToOne = useCallback(() => {
      const cur = cameraRef.current;
      updateCamera({ ...cur, zoom: 1 });
    }, [updateCamera]);

    const zoomByFactor = useCallback(
      (factor: number) => {
        const { w, h } = viewSizeRef.current;
        const minZ = getMinZoom(source.metadata.width, source.metadata.height, w, h);
        const next = zoomAtPoint(
          cameraRef.current,
          w,
          h,
          w * 0.5,
          h * 0.5,
          factor,
          minZ,
          MAX_ZOOM
        );
        updateCamera(next);
      },
      [source.metadata.height, source.metadata.width, updateCamera]
    );

    const zoomIn = useCallback(() => zoomByFactor(1.5), [zoomByFactor]);
    const zoomOut = useCallback(() => zoomByFactor(1 / 1.5), [zoomByFactor]);

    const rotate90 = useCallback(() => {
      const cur = cameraRef.current;
      updateCamera({ ...cur, rotationRad: cur.rotationRad + Math.PI * 0.5 });
    }, [updateCamera]);

    const resetRotation = useCallback(() => {
      const cur = cameraRef.current;
      updateCamera({ ...cur, rotationRad: 0 });
    }, [updateCamera]);

    const commitDraftMeasurement = useCallback(() => {
      const kind = draftKindRef.current;
      const pts = deduplicateMeasurementPoints(draftPointsRef.current, cameraRef.current.zoom);
      if (!kind) return;
      const minPts = kind === 'area' ? 3 : 2;
      if (pts.length >= minPts) {
        onAddMeasurement({
          id: `m-${Date.now()}-${measurementSeqRef.current++}`,
          kind,
          points: pts,
        });
      }
      setDraftPoints([]);
      setPreviewPoint(null);
    }, [onAddMeasurement]);

    const cancelDraftMeasurement = useCallback(() => {
      setDraftPoints([]);
      setPreviewPoint(null);
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        fitToSlide,
        zoomOneToOne,
        zoomIn,
        zoomOut,
        rotate90,
        resetRotation,
        getCanvas: () => canvasRef.current,
        getOverlayCanvas: () =>
          hasSpatialOverlaysRef.current ? overlayCanvasRef.current : null,
        getCamera: () => cameraRef.current,
        commitDraftMeasurement,
        cancelDraftMeasurement,
      }),
      [
        fitToSlide,
        zoomOneToOne,
        zoomIn,
        zoomOut,
        rotate90,
        resetRotation,
        commitDraftMeasurement,
        cancelDraftMeasurement,
      ]
    );

    // Clear draft vertices when tool changes
    useEffect(() => {
      setDraftPoints([]);
      setPreviewPoint(null);
    }, [tool]);

    // Initialize WebGLTileRenderer once per canvas mount
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      try {
        const renderer = new WebGLTileRenderer(canvas, tileCache, {
          onTilesUpdated: scheduleRender,
        });
        rendererRef.current = renderer;
        setWebglError(null);
        return () => {
          if (rafRef.current !== null) {
            window.cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
          }
          renderer.dispose();
          rendererRef.current = null;
        };
      } catch (err) {
        setWebglError(err instanceof Error ? err.message : 'WebGL2 initialization failed.');
      }
    }, [tileCache, scheduleRender]);

    // ResizeObserver for crisp HiDPI canvas sizing
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      const applySize = (w: number, h: number) => {
        if (w <= 0 || h <= 0) return;
        const nextSize = { w, h };
        const prev = viewSizeRef.current;
        const firstMeasure = lastSlideIdRef.current !== source.id;
        viewSizeRef.current = nextSize;
        setViewSize(nextSize);
        const dpr = window.devicePixelRatio || 1;
        rendererRef.current?.resize(w, h, dpr);
        overlayRef.current?.resize(w, h, dpr);
        if (firstMeasure || (prev.w === 800 && prev.h === 600)) {
          const fitted = fitCameraToSlide(
            source.metadata.width,
            source.metadata.height,
            w,
            h,
            0.05
          );
          cameraRef.current = fitted;
          setCameraState(fitted);
          rendererRef.current?.setCamera(fitted);
          overlayRef.current?.setCamera(fitted);
        }
        if (hasSpatialOverlaysRef.current) {
          onViewportChangeRef.current?.(cameraRef.current, w, h);
        }
        scheduleRender();
      };

      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        applySize(rect.width, rect.height);
      }

      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        applySize(entry.contentRect.width, entry.contentRect.height);
      });
      observer.observe(el);
      return () => observer.disconnect();
    }, [source.id, source.metadata.width, source.metadata.height, scheduleRender]);

    // Sync slide source into renderer and reset camera on slide switch
    useEffect(() => {
      const renderer = rendererRef.current;
      if (!renderer) return;
      renderer.setSlide(source);
      renderer.setBrightfieldConfig(brightfieldConfig);
      renderer.setChannelConfigs(channelConfigs);
      renderer.setZIndex(zIndex);

      const el = containerRef.current;
      const w = el && el.clientWidth > 0 ? el.clientWidth : viewSizeRef.current.w;
      const h = el && el.clientHeight > 0 ? el.clientHeight : viewSizeRef.current.h;
      renderer.resize(w, h, window.devicePixelRatio || 1);

      const fitted = fitCameraToSlide(source.metadata.width, source.metadata.height, w, h, 0.05);
      lastSlideIdRef.current = source.id;
      setDraftPoints([]);
      setPreviewPoint(null);
      updateCamera(fitted);
      // Only re-run when source identity changes; configs sync in separate effects below.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [source]);

    // Sync channel configs
    useEffect(() => {
      rendererRef.current?.setChannelConfigs(channelConfigs);
      scheduleRender();
    }, [channelConfigs, scheduleRender]);

    // Sync brightfield configs
    useEffect(() => {
      rendererRef.current?.setBrightfieldConfig(brightfieldConfig);
      scheduleRender();
    }, [brightfieldConfig, scheduleRender]);

    // Sync Z index
    useEffect(() => {
      rendererRef.current?.setZIndex(zIndex);
      scheduleRender();
    }, [zIndex, scheduleRender]);

    // Manage WebGLSpatialOverlay lifecycle synchronized to the base tile renderer
    useEffect(() => {
      const clearAndDisposeOverlay = () => {
        const activeOverlay = overlayRef.current;
        if (!activeOverlay) return;
        // preserveDrawingBuffer is true, so explicitly clear the color buffer before disposing.
        activeOverlay.clearData();
        activeOverlay.render();
        activeOverlay.dispose();
        overlayRef.current = null;
      };

      if (!hasSpatialOverlays) {
        clearAndDisposeOverlay();
        return;
      }

      const canvas = overlayCanvasRef.current;
      if (!canvas) return;
      if (!overlayRef.current) {
        try {
          overlayRef.current = new WebGLSpatialOverlay(canvas);
        } catch {
          overlayRef.current = null;
        }
      }

      const overlay = overlayRef.current;
      const { w, h } = viewSizeRef.current;
      if (overlay) {
        overlay.resize(w, h, window.devicePixelRatio || 1);
        overlay.setCamera(cameraRef.current);
        if (spatialSettings) {
          overlay.setOptions({
            showTranscripts: spatialSettings.showTranscripts,
            showCellBoundaries: spatialSettings.showCellBoundaries,
            showNucleusBoundaries: spatialSettings.showNucleusBoundaries,
            showSpots: spatialSettings.showSpots,
            pointSizePx: spatialSettings.pointSizePx,
            transcriptOpacity: spatialSettings.transcriptOpacity,
            boundaryOpacity: spatialSettings.boundaryOpacity,
            spotOpacity: spatialSettings.spotOpacity,
            geneColorMap: spatialSettings.geneColorMap,
          });
        }
        if (spatialData) {
          overlay.setTranscripts(spatialData.transcripts);
          overlay.setCellBoundaries(spatialData.cellBoundaries);
          overlay.setNucleusBoundaries(spatialData.nucleusBoundaries);
          overlay.setSpots(spatialData.spots);
        }
        scheduleRender();
      }

      onViewportChangeRef.current?.(cameraRef.current, w, h);

      return () => {
        clearAndDisposeOverlay();
      };
      // Re-run only when overlay availability toggles; data/options sync below.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hasSpatialOverlays]);

    // Sync spatial render options
    useEffect(() => {
      const overlay = overlayRef.current;
      if (!overlay || !spatialSettings) return;
      overlay.setOptions({
        showTranscripts: spatialSettings.showTranscripts,
        showCellBoundaries: spatialSettings.showCellBoundaries,
        showNucleusBoundaries: spatialSettings.showNucleusBoundaries,
        showSpots: spatialSettings.showSpots,
        pointSizePx: spatialSettings.pointSizePx,
        transcriptOpacity: spatialSettings.transcriptOpacity,
        boundaryOpacity: spatialSettings.boundaryOpacity,
        spotOpacity: spatialSettings.spotOpacity,
        geneColorMap: spatialSettings.geneColorMap,
      });
      scheduleRender();
    }, [spatialSettings, scheduleRender]);

    // Sync spatial GPU geometry buffers
    useEffect(() => {
      const overlay = overlayRef.current;
      if (!overlay) return;
      overlay.setTranscripts(spatialData?.transcripts ?? null);
      scheduleRender();
    }, [spatialData?.transcripts, scheduleRender]);

    useEffect(() => {
      const overlay = overlayRef.current;
      if (!overlay) return;
      overlay.setCellBoundaries(spatialData?.cellBoundaries ?? null);
      scheduleRender();
    }, [spatialData?.cellBoundaries, scheduleRender]);

    useEffect(() => {
      const overlay = overlayRef.current;
      if (!overlay) return;
      overlay.setNucleusBoundaries(spatialData?.nucleusBoundaries ?? null);
      scheduleRender();
    }, [spatialData?.nucleusBoundaries, scheduleRender]);

    useEffect(() => {
      const overlay = overlayRef.current;
      if (!overlay) return;
      overlay.setSpots(spatialData?.spots ?? null);
      scheduleRender();
    }, [spatialData?.spots, scheduleRender]);

    const getLocalPos = (clientX: number, clientY: number): { x: number; y: number } => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return { x: 0, y: 0 };
      return { x: clientX - rect.left, y: clientY - rect.top };
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.target !== canvasRef.current) return;
      if (e.button !== 0 && e.button !== 1) return;
      const pos = getLocalPos(e.clientX, e.clientY);
      activePointersRef.current.set(e.pointerId, pos);
      e.currentTarget.setPointerCapture(e.pointerId);

      if (activePointersRef.current.size === 2) {
        const pts = Array.from(activePointersRef.current.values());
        dragStateRef.current = {
          mode: 'pinch',
          startX: (pts[0].x + pts[1].x) * 0.5,
          startY: (pts[0].y + pts[1].y) * 0.5,
          startCam: { ...cameraRef.current },
          pinchDist: Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
          moved: true,
        };
        return;
      }

      if (e.shiftKey || e.button === 1) {
        dragStateRef.current = {
          mode: e.shiftKey ? 'rotate' : 'pan',
          startX: pos.x,
          startY: pos.y,
          startCam: { ...cameraRef.current },
          pinchDist: 0,
          moved: false,
        };
        return;
      }

      dragStateRef.current = {
        mode: 'pan',
        startX: pos.x,
        startY: pos.y,
        startCam: { ...cameraRef.current },
        pinchDist: 0,
        moved: false,
      };
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      const pos = getLocalPos(e.clientX, e.clientY);
      const { w, h } = viewSizeRef.current;
      const slidePt = screenToSlide(cameraRef.current, w, h, pos.x, pos.y);
      onCursorMove(slidePt);

      if (draftKindRef.current && draftPointsRef.current.length > 0) {
        setPreviewPoint(slidePt);
      }

      if (activePointersRef.current.has(e.pointerId)) {
        activePointersRef.current.set(e.pointerId, pos);
      }

      const drag = dragStateRef.current;
      if (drag.mode === 'idle') return;

      if (drag.mode === 'pinch' && activePointersRef.current.size >= 2) {
        const pts = Array.from(activePointersRef.current.values());
        const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;
        const factor = dist / drag.pinchDist;
        const minZ = getMinZoom(source.metadata.width, source.metadata.height, w, h);
        const next = zoomAtPoint(drag.startCam, w, h, midX, midY, factor, minZ, MAX_ZOOM);
        updateCamera(next);
        return;
      }

      const dx = pos.x - drag.startX;
      const dy = pos.y - drag.startY;
      if (Math.hypot(dx, dy) > 4) {
        drag.moved = true;
      }

      if (drag.mode === 'rotate') {
        const nextAngle = drag.startCam.rotationRad + dx * 0.008;
        updateCamera({ ...drag.startCam, rotationRad: nextAngle });
        return;
      }

      if (
        drag.mode === 'pan' &&
        ((!draftKindRef.current && toolRef.current !== 'inspect') || drag.moved)
      ) {
        const c = Math.cos(drag.startCam.rotationRad);
        const s = Math.sin(drag.startCam.rotationRad);
        const worldDx = (dx * c + dy * s) / Math.max(drag.startCam.zoom, 1e-9);
        const worldDy = (-dx * s + dy * c) / Math.max(drag.startCam.zoom, 1e-9);
        updateCamera({
          ...drag.startCam,
          centerX: drag.startCam.centerX - worldDx,
          centerY: drag.startCam.centerY - worldDy,
        });
      }
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.target !== canvasRef.current && !activePointersRef.current.has(e.pointerId)) return;
      const drag = dragStateRef.current;
      const pos = getLocalPos(e.clientX, e.clientY);
      activePointersRef.current.delete(e.pointerId);

      if (activePointersRef.current.size === 0) {
        dragStateRef.current = { ...drag, mode: 'idle' };
      }

      // Clean click (no drag) in inspect, ruler, or area mode
      if (
        e.target === canvasRef.current &&
        !drag.moved &&
        e.button === 0
      ) {
        const { w, h } = viewSizeRef.current;
        const slidePt = screenToSlide(cameraRef.current, w, h, pos.x, pos.y);
        if (toolRef.current === 'inspect') {
          onInspectPointRef.current?.(
            slidePt.x,
            slidePt.y,
            pos.x,
            pos.y,
            cameraRef.current.zoom
          );
        } else if (draftKindRef.current) {
          setDraftPoints((prev) => [...prev, slidePt]);
          setPreviewPoint(slidePt);
        }
      }
    };

    const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
      if (e.target !== canvasRef.current) return;
      if (draftKindRef.current) {
        commitDraftMeasurement();
        return;
      }
      const pos = getLocalPos(e.clientX, e.clientY);
      const { w, h } = viewSizeRef.current;
      const minZ = getMinZoom(source.metadata.width, source.metadata.height, w, h);
      const factor = e.shiftKey ? 0.5 : 2.0;
      updateCamera(zoomAtPoint(cameraRef.current, w, h, pos.x, pos.y, factor, minZ, MAX_ZOOM));
    };

    // Use native wheel listener with { passive: false } so preventDefault always works.
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      const onWheel = (e: WheelEvent) => {
        const targetEl =
          e.target instanceof Element
            ? e.target
            : ((e.target as Node | null)?.parentElement ?? null);
        if (targetEl?.closest('[data-testid="inspect-popover"]')) {
          return;
        }
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const { w, h } = viewSizeRef.current;
        const minZ = getMinZoom(source.metadata.width, source.metadata.height, w, h);
        const factor = Math.exp(-e.deltaY * 0.0018);
        updateCamera(zoomAtPoint(cameraRef.current, w, h, sx, sy, factor, minZ, MAX_ZOOM));
      };
      el.addEventListener('wheel', onWheel, { passive: false });
      return () => el.removeEventListener('wheel', onWheel);
    }, [source.metadata.width, source.metadata.height, updateCamera]);

    const cursorClass =
      draftKind !== null || tool === 'inspect'
        ? 'cursor-crosshair'
        : dragStateRef.current.mode === 'pan'
          ? 'cursor-grabbing'
          : 'cursor-grab';

    const mppX = source.metadata.mppX;
    const mppY = source.metadata.mppY;

    return (
      <div
        ref={containerRef}
        className={`relative min-w-0 flex-1 overflow-hidden bg-[#0B0E14] select-none touch-none ${cursorClass}`}
      >
        <canvas
          ref={canvasRef}
          data-testid="viewport-canvas"
          className="block h-full w-full"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={(e) => {
            activePointersRef.current.delete(e.pointerId);
            dragStateRef.current = { ...dragStateRef.current, mode: 'idle' };
          }}
          onPointerLeave={() => onCursorMove(null)}
          onDoubleClick={handleDoubleClick}
        />

        <canvas
          ref={overlayCanvasRef}
          data-testid="spatial-overlay-canvas"
          className="pointer-events-none absolute inset-0 block h-full w-full"
        />

        {webglError && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#0B0E14]/95 p-6">
            <div className="max-w-md rounded-xl border border-rose-500/40 bg-[#121722] p-5 text-center shadow-2xl">
              <AlertCircle className="mx-auto h-7 w-7 text-rose-400" />
              <h2 className="mt-2 text-sm font-semibold text-slate-100">
                WebGL2 Viewport Unavailable
              </h2>
              <p className="mt-1 text-xs text-slate-400">{webglError}</p>
            </div>
          </div>
        )}

        <MeasurementOverlay
          camera={camera}
          viewWidth={viewSize.w}
          viewHeight={viewSize.h}
          measurements={measurements}
          draftPoints={draftPoints}
          draftKind={draftKind}
          previewPoint={previewPoint}
          mppX={mppX}
          mppY={mppY}
          onRemoveMeasurement={onRemoveMeasurement}
        />

        {/* Top-center tool hint pill */}
        {(draftKind !== null || tool === 'inspect') && (
          <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 rounded-full border border-cyan-500/40 bg-[#121722]/90 px-3.5 py-1 text-[11px] text-cyan-200 shadow-lg backdrop-blur-sm">
            {tool === 'inspect'
              ? 'Inspect: click a cell or spot · drag to pan · Esc to exit'
              : draftKind === 'distance'
                ? 'Ruler: click vertices · double-click or Enter to finish · Esc to cancel'
                : 'Area: click 3+ vertices · double-click or Enter to close · Esc to cancel'}
          </div>
        )}

        {pickState && (
          <InspectPopover
            pick={pickState}
            viewportWidth={viewSize.w}
            viewportHeight={viewSize.h}
            onClose={() => onDismissPick?.()}
          />
        )}

        {/* Bottom-left: Minimap */}
        {minimapVisible && (
          <div className="pointer-events-none absolute bottom-3 left-3 flex flex-col items-start gap-2">
            <Minimap
              source={source}
              camera={camera}
              viewWidth={viewSize.w}
              viewHeight={viewSize.h}
              onPanTo={(sx, sy) => updateCamera({ ...cameraRef.current, centerX: sx, centerY: sy })}
            />
          </div>
        )}

        {/* Bottom-center: Z-Stack bar (only if sizeZ > 1) + cursor readout */}
        <div className="pointer-events-none absolute bottom-3 left-1/2 flex -translate-x-1/2 flex-col items-center gap-2">
          <ZStackBar
            zIndex={zIndex}
            sizeZ={source.metadata.sizeZ}
            onChange={onZChange}
          />
          <div className="flex items-center gap-3 rounded-lg border border-[#1E2636] bg-[#0B0E14]/85 px-2.5 py-1 font-mono text-[10px] text-slate-300 shadow backdrop-blur-sm">
            <span>{(camera.zoom * 100).toFixed(camera.zoom < 0.1 ? 2 : 1)}%</span>
            {Math.abs(camera.rotationRad) > 0.005 && (
              <span className="text-cyan-300">
                {Math.round(((camera.rotationRad * 180) / Math.PI) % 360)}°
              </span>
            )}
            {cursorSlidePos && (
              <span className="text-slate-400">
                {Math.round(cursorSlidePos.x).toLocaleString()},{' '}
                {Math.round(cursorSlidePos.y).toLocaleString()} px
                {mppX !== undefined && mppX > 0 && (
                  <span className="ml-1.5 text-slate-500">
                    ({Math.round(cursorSlidePos.x * mppX).toLocaleString()},{' '}
                    {Math.round(cursorSlidePos.y * (mppY ?? mppX)).toLocaleString()} µm)
                  </span>
                )}
              </span>
            )}
          </div>
        </div>

        {/* Bottom-right: Calibrated Scale Bar */}
        <div className="pointer-events-none absolute bottom-3 right-3">
          <ScaleBar mppX={mppX} zoom={camera.zoom} />
        </div>
      </div>
    );
  }
);
