import { X } from 'lucide-react';
import { slideToScreen, type CameraState } from '../renderer/camera';
import type { MeasurementItem, MeasurementPoint } from '../state/viewerStore';

export interface PolylineResult {
  value: number;
  unit: 'µm' | 'mm' | 'px';
  calibrated: boolean;
  rawMicrons?: number;
}

export interface PolygonAreaResult {
  value: number;
  unit: 'µm²' | 'mm²' | 'px²';
  calibrated: boolean;
  rawSqMicrons?: number;
}

function isValidMpp(mpp: number | undefined): mpp is number {
  return mpp !== undefined && Number.isFinite(mpp) && mpp > 0;
}

/**
 * Computes polyline length in calibrated microns (switching to mm at >= 1000 µm)
 * or uncalibrated level-0 pixels when mppX is absent.
 */
export function computePolylineMicrons(
  points: MeasurementPoint[],
  mppX?: number,
  mppY?: number
): PolylineResult {
  if (points.length < 2) {
    return isValidMpp(mppX)
      ? { value: 0, unit: 'µm', calibrated: true, rawMicrons: 0 }
      : { value: 0, unit: 'px', calibrated: false };
  }

  const calibrated = isValidMpp(mppX);
  const sx = calibrated ? mppX : 1;
  const sy = calibrated ? (isValidMpp(mppY) ? mppY : mppX) : 1;

  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const dx = (points[i].x - points[i - 1].x) * sx;
    const dy = (points[i].y - points[i - 1].y) * sy;
    total += Math.hypot(dx, dy);
  }

  if (!calibrated) {
    return { value: total, unit: 'px', calibrated: false };
  }

  if (total >= 1000) {
    return { value: total / 1000, unit: 'mm', calibrated: true, rawMicrons: total };
  }
  return { value: total, unit: 'µm', calibrated: true, rawMicrons: total };
}

/**
 * Computes polygon area via the shoelace formula in calibrated µm²
 * (switching to mm² at >= 1,000,000 µm²) or px² when uncalibrated.
 */
export function computePolygonAreaSqMicrons(
  points: MeasurementPoint[],
  mppX?: number,
  mppY?: number
): PolygonAreaResult {
  if (points.length < 3) {
    return isValidMpp(mppX)
      ? { value: 0, unit: 'µm²', calibrated: true, rawSqMicrons: 0 }
      : { value: 0, unit: 'px²', calibrated: false };
  }

  const calibrated = isValidMpp(mppX);
  const sx = calibrated ? mppX : 1;
  const sy = calibrated ? (isValidMpp(mppY) ? mppY : mppX) : 1;

  let twiceArea = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    twiceArea += a.x * sx * (b.y * sy) - b.x * sx * (a.y * sy);
  }
  const area = Math.abs(twiceArea) * 0.5;

  if (!calibrated) {
    return { value: area, unit: 'px²', calibrated: false };
  }

  if (area >= 1_000_000) {
    return { value: area / 1_000_000, unit: 'mm²', calibrated: true, rawSqMicrons: area };
  }
  return { value: area, unit: 'µm²', calibrated: true, rawSqMicrons: area };
}

function formatMeasurementNumber(value: number, unit: string): string {
  if (unit === 'px' || unit === 'px²') {
    return value >= 100 ? value.toFixed(0) : value.toFixed(1);
  }
  if (value >= 100) return value.toFixed(1);
  if (value >= 10) return value.toFixed(2);
  return value.toFixed(3);
}

export interface MeasurementOverlayProps {
  camera: CameraState;
  viewWidth: number;
  viewHeight: number;
  measurements: MeasurementItem[];
  draftPoints: MeasurementPoint[];
  draftKind: 'distance' | 'area' | null;
  previewPoint: MeasurementPoint | null;
  mppX?: number;
  mppY?: number;
  onRemoveMeasurement: (id: string) => void;
}

export function MeasurementOverlay({
  camera,
  viewWidth,
  viewHeight,
  measurements,
  draftPoints,
  draftKind,
  previewPoint,
  mppX,
  mppY,
  onRemoveMeasurement,
}: MeasurementOverlayProps) {
  if (viewWidth <= 0 || viewHeight <= 0) return null;

  const hasDraft = draftKind !== null && draftPoints.length > 0;
  if (measurements.length === 0 && !hasDraft) return null;

  const toScreen = (pt: MeasurementPoint) =>
    slideToScreen(camera, viewWidth, viewHeight, pt.x, pt.y);

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden">
      <svg
        width={viewWidth}
        height={viewHeight}
        className="absolute inset-0"
        aria-label="Slide measurements"
      >
        {measurements.map((item) => {
          const pts = item.points.map(toScreen);
          const pointsAttr = pts.map((p) => `${p.x},${p.y}`).join(' ');
          const last = pts[pts.length - 1];
          const labelPos =
            item.kind === 'area'
              ? {
                  x: pts.reduce((acc, p) => acc + p.x, 0) / pts.length,
                  y: pts.reduce((acc, p) => acc + p.y, 0) / pts.length,
                }
              : { x: (pts[0].x + last.x) * 0.5, y: (pts[0].y + last.y) * 0.5 - 14 };

          const result =
            item.kind === 'distance'
              ? computePolylineMicrons(item.points, mppX, mppY)
              : computePolygonAreaSqMicrons(item.points, mppX, mppY);
          const label = `${formatMeasurementNumber(result.value, result.unit)} ${result.unit}`;
          const pillW = Math.max(88, Math.ceil(label.length * 7.2 + 18));

          return (
            <g key={item.id}>
              {item.kind === 'area' ? (
                <polygon
                  points={pointsAttr}
                  fill="rgba(34, 211, 238, 0.16)"
                  stroke="#22D3EE"
                  strokeWidth={2}
                />
              ) : (
                <polyline
                  points={pointsAttr}
                  fill="none"
                  stroke="#22D3EE"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
              {pts.map((p, idx) => (
                <circle
                  key={idx}
                  cx={p.x}
                  cy={p.y}
                  r={4}
                  fill="#0B0E14"
                  stroke="#22D3EE"
                  strokeWidth={2}
                />
              ))}
              <g transform={`translate(${labelPos.x}, ${labelPos.y})`}>
                <rect
                  x={-pillW * 0.5}
                  y={-12}
                  width={pillW}
                  height={24}
                  rx={6}
                  fill="rgba(11, 14, 20, 0.88)"
                  stroke="rgba(34, 211, 238, 0.45)"
                  strokeWidth={1}
                />
                <text
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="#E6F8FC"
                  fontSize={11}
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                  fontWeight={600}
                >
                  {label}
                </text>
              </g>
            </g>
          );
        })}

        {hasDraft && (() => {
          const allSlidePts = previewPoint ? [...draftPoints, previewPoint] : draftPoints;
          const pts = allSlidePts.map(toScreen);
          const pointsAttr = pts.map((p) => `${p.x},${p.y}`).join(' ');
          const result =
            draftKind === 'distance'
              ? computePolylineMicrons(allSlidePts, mppX, mppY)
              : computePolygonAreaSqMicrons(allSlidePts, mppX, mppY);
          const label =
            allSlidePts.length >= (draftKind === 'area' ? 3 : 2)
              ? `${formatMeasurementNumber(result.value, result.unit)} ${result.unit}`
              : 'Click to add point';
          const anchor = pts[pts.length - 1];

          return (
            <g>
              {draftKind === 'area' && pts.length >= 3 ? (
                <polygon
                  points={pointsAttr}
                  fill="rgba(34, 211, 238, 0.1)"
                  stroke="#67E8F9"
                  strokeWidth={1.75}
                  strokeDasharray="6 4"
                />
              ) : (
                <polyline
                  points={pointsAttr}
                  fill="none"
                  stroke="#67E8F9"
                  strokeWidth={1.75}
                  strokeDasharray="6 4"
                />
              )}
              {draftPoints.map((pt, idx) => {
                const s = toScreen(pt);
                return (
                  <circle
                    key={idx}
                    cx={s.x}
                    cy={s.y}
                    r={4}
                    fill="#22D3EE"
                    stroke="#0B0E14"
                    strokeWidth={1.5}
                  />
                );
              })}
              <g transform={`translate(${anchor.x + 12}, ${anchor.y - 18})`}>
                <rect
                  x={0}
                  y={-11}
                  width={Math.max(84, label.length * 7.2 + 16)}
                  height={22}
                  rx={5}
                  fill="rgba(18, 23, 34, 0.92)"
                  stroke="rgba(103, 232, 249, 0.5)"
                  strokeWidth={1}
                />
                <text
                  x={8}
                  y={0}
                  dominantBaseline="central"
                  fill="#CFFAFE"
                  fontSize={11}
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                >
                  {label}
                </text>
              </g>
            </g>
          );
        })()}
      </svg>

      {measurements.map((item) => {
        const pts = item.points.map(toScreen);
        const result =
          item.kind === 'distance'
            ? computePolylineMicrons(item.points, mppX, mppY)
            : computePolygonAreaSqMicrons(item.points, mppX, mppY);
        const label = `${formatMeasurementNumber(result.value, result.unit)} ${result.unit}`;
        const pillW = Math.max(88, Math.ceil(label.length * 7.2 + 18));
        const anchor =
          item.kind === 'area'
            ? {
                x: pts.reduce((acc, p) => acc + p.x, 0) / pts.length + pillW * 0.5 + 4,
                y: pts.reduce((acc, p) => acc + p.y, 0) / pts.length - 12,
              }
            : {
                x: (pts[0].x + pts[pts.length - 1].x) * 0.5 + pillW * 0.5 + 4,
                y: (pts[0].y + pts[pts.length - 1].y) * 0.5 - 26,
              };
        if (anchor.x < -20 || anchor.x > viewWidth + 20 || anchor.y < -20 || anchor.y > viewHeight + 20) {
          return null;
        }
        return (
          <button
            key={`del-${item.id}`}
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onRemoveMeasurement(item.id);
            }}
            title="Remove measurement"
            aria-label="Remove measurement"
            style={{ left: `${anchor.x}px`, top: `${anchor.y}px` }}
            className="pointer-events-auto absolute flex h-5 w-5 items-center justify-center rounded-full border border-[#1E2636] bg-[#121722]/95 text-slate-400 shadow transition hover:border-rose-500/60 hover:text-rose-300"
          >
            <X className="h-3 w-3" />
          </button>
        );
      })}
    </div>
  );
}
