import { describe, expect, it } from 'vitest';
import {
  computePolygonAreaSqMicrons,
  computePolylineMicrons,
} from '../../src/ui/MeasurementOverlay';
import { formatScaleBar } from '../../src/ui/ScaleBar';
import { deduplicateMeasurementPoints } from '../../src/ui/ViewportCanvas';

describe('measurement math', () => {
  it('computes calibrated polyline distance in µm (3-4-5 triangle at 0.25 µm/px -> 125 µm)', () => {
    const result = computePolylineMicrons(
      [
        { x: 0, y: 0 },
        { x: 400, y: 300 },
      ],
      0.25,
      0.25
    );
    expect(result.calibrated).toBe(true);
    expect(result.unit).toBe('µm');
    expect(result.rawMicrons).toBeCloseTo(125, 6);
    expect(result.value).toBeCloseTo(125, 6);
  });

  it('supports anisotropic mppX/mppY and multi-segment polylines', () => {
    const result = computePolylineMicrons(
      [
        { x: 0, y: 0 },
        { x: 400, y: 0 },
        { x: 400, y: 200 },
      ],
      0.25,
      0.5
    );
    expect(result.calibrated).toBe(true);
    expect(result.unit).toBe('µm');
    expect(result.rawMicrons).toBeCloseTo(200, 6);
    expect(result.value).toBeCloseTo(200, 6);
  });

  it('formats polyline distance in mm when rawMicrons >= 1000', () => {
    const result = computePolylineMicrons(
      [
        { x: 0, y: 0 },
        { x: 5000, y: 0 },
      ],
      0.25
    );
    expect(result.calibrated).toBe(true);
    expect(result.unit).toBe('mm');
    expect(result.rawMicrons).toBeCloseTo(1250, 6);
    expect(result.value).toBeCloseTo(1.25, 6);
  });

  it('falls back to px when mppX is missing or non-positive', () => {
    const missing = computePolylineMicrons(
      [
        { x: 0, y: 0 },
        { x: 30, y: 40 },
      ],
      undefined
    );
    expect(missing.calibrated).toBe(false);
    expect(missing.unit).toBe('px');
    expect(missing.value).toBeCloseTo(50, 6);
    expect(missing.rawMicrons).toBeUndefined();

    const zero = computePolylineMicrons(
      [
        { x: 0, y: 0 },
        { x: 30, y: 40 },
      ],
      0
    );
    expect(zero.calibrated).toBe(false);
    expect(zero.unit).toBe('px');
    expect(zero.value).toBeCloseTo(50, 6);
  });

  it('returns 0 for fewer than 2 polyline points', () => {
    expect(computePolylineMicrons([], 0.25).value).toBe(0);
    expect(computePolylineMicrons([{ x: 10, y: 20 }], 0.25).value).toBe(0);
  });

  it('computes calibrated polygon area in µm² (100x100 at 0.5 µm/px -> 2500 µm²)', () => {
    const cw = computePolygonAreaSqMicrons(
      [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
        { x: 0, y: 100 },
      ],
      0.5,
      0.5
    );
    expect(cw.calibrated).toBe(true);
    expect(cw.unit).toBe('µm²');
    expect(cw.rawSqMicrons).toBeCloseTo(2500, 6);
    expect(cw.value).toBeCloseTo(2500, 6);

    const ccw = computePolygonAreaSqMicrons(
      [
        { x: 0, y: 0 },
        { x: 0, y: 100 },
        { x: 100, y: 100 },
        { x: 100, y: 0 },
      ],
      0.5,
      0.5
    );
    expect(ccw.value).toBeCloseTo(2500, 6);
  });

  it('supports anisotropic mpp and formats area in mm² when >= 1_000_000 µm²', () => {
    const aniso = computePolygonAreaSqMicrons(
      [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
        { x: 0, y: 100 },
      ],
      0.5,
      1.0
    );
    expect(aniso.calibrated).toBe(true);
    expect(aniso.unit).toBe('µm²');
    expect(aniso.rawSqMicrons).toBeCloseTo(5000, 6);

    const large = computePolygonAreaSqMicrons(
      [
        { x: 0, y: 0 },
        { x: 4000, y: 0 },
        { x: 4000, y: 2000 },
        { x: 0, y: 2000 },
      ],
      0.5,
      0.5
    );
    expect(large.calibrated).toBe(true);
    expect(large.unit).toBe('mm²');
    expect(large.rawSqMicrons).toBeCloseTo(2_000_000, 6);
    expect(large.value).toBeCloseTo(2, 6);
  });

  it('returns px² when uncalibrated and 0 for fewer than 3 polygon points', () => {
    const uncal = computePolygonAreaSqMicrons([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 0, y: 20 },
    ]);
    expect(uncal.calibrated).toBe(false);
    expect(uncal.unit).toBe('px²');
    expect(uncal.value).toBeCloseTo(100, 6);

    expect(
      computePolygonAreaSqMicrons(
        [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
        ],
        0.5
      ).value
    ).toBe(0);
  });

  it('formats calibrated scale bar within [60, 180] px with clean 1-2-5 label and uncalibrated fallback', () => {
    const cal = formatScaleBar(0.25, 1.0);
    expect(cal.calibrated).toBe(true);
    expect(cal.widthPx).toBeGreaterThanOrEqual(60);
    expect(cal.widthPx).toBeLessThanOrEqual(180);
    expect(cal.label).toMatch(/^[125]0*\s*(µm|mm)$/);

    const mm = formatScaleBar(0.5, 0.05);
    expect(mm.calibrated).toBe(true);
    expect(mm.label).toMatch(/mm$/);

    const uncal = formatScaleBar(undefined, 1.0);
    expect(uncal.calibrated).toBe(false);
    expect(uncal.widthPx).toBeGreaterThanOrEqual(60);
    expect(uncal.widthPx).toBeLessThanOrEqual(180);
    expect(uncal.label).toMatch(/px$/);
  });

  it('deduplicates trailing double-click vertices within <1e-3 slide px or <2 screen px', () => {
    // Clicking P1 then double-clicking P2 in Area mode produces [P1, P2, P2] -> [P1, P2] (len 2 < 3)
    const doubleClicked = deduplicateMeasurementPoints(
      [
        { x: 100, y: 100 },
        { x: 200, y: 150 },
        { x: 200, y: 150 },
      ],
      1
    );
    expect(doubleClicked).toEqual([
      { x: 100, y: 100 },
      { x: 200, y: 150 },
    ]);

    // Sub-threshold slide distance (<1e-3 px even at huge zoom) collapses
    const subSlide = deduplicateMeasurementPoints(
      [
        { x: 10, y: 10 },
        { x: 10.0004, y: 10.0004 },
      ],
      10000
    );
    expect(subSlide).toHaveLength(1);

    // Sub-threshold screen distance (<2 px at low zoom) collapses
    const subScreen = deduplicateMeasurementPoints(
      [
        { x: 0, y: 0 },
        { x: 10, y: 0 }, // 1.0 screen px at zoom 0.1
        { x: 100, y: 0 }, // 9.0 screen px from P1 at zoom 0.1
        { x: 100, y: 100 },
      ],
      0.1
    );
    expect(subScreen).toEqual([
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ]);
  });
});
