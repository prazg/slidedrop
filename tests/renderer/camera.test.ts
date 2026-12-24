import { describe, expect, it } from 'vitest';
import type { PyramidLevel } from '../../src/core/types';
import {
  computeVisibleTiles,
  fitCameraToSlide,
  screenToSlide,
  selectPyramidLevel,
  slideToScreen,
  zoomAtPoint,
  type CameraState,
} from '../../src/renderer/camera';
import { computeScaleBarSpec } from '../../src/renderer/snapshot';

const SAMPLE_LEVELS: PyramidLevel[] = [
  { level: 0, width: 4096, height: 4096, tileWidth: 512, tileHeight: 512, downsample: 1, cols: 8, rows: 8 },
  { level: 1, width: 2048, height: 2048, tileWidth: 512, tileHeight: 512, downsample: 2, cols: 4, rows: 4 },
  { level: 2, width: 1024, height: 1024, tileWidth: 512, tileHeight: 512, downsample: 4, cols: 2, rows: 2 },
  { level: 3, width: 512, height: 512, tileWidth: 512, tileHeight: 512, downsample: 8, cols: 1, rows: 1 },
];

describe('camera math', () => {
  it('fits a slide cleanly inside the viewport centered with padding', () => {
    const cam = fitCameraToSlide(10000, 5000, 1000, 800, 0.05);
    expect(cam.centerX).toBe(5000);
    expect(cam.centerY).toBe(2500);
    expect(cam.rotationRad).toBe(0);
    expect(cam.zoom).toBeCloseTo(0.09, 6); // (1000 * 0.9) / 10000
  });

  it.each([0, Math.PI / 4, Math.PI / 2, -Math.PI / 3])(
    'round-trips screenToSlide <-> slideToScreen accurately at rotationRad=%f',
    (rotationRad) => {
      const cam: CameraState = {
        centerX: 2345.6,
        centerY: 7891.2,
        zoom: 0.73,
        rotationRad,
      };
      const viewW = 1280;
      const viewH = 720;
      const screenPoints = [
        { sx: 0, sy: 0 },
        { sx: 640, sy: 360 },
        { sx: 1123.5, sy: 215.25 },
        { sx: 1280, sy: 720 },
      ];

      for (const { sx, sy } of screenPoints) {
        const slide = screenToSlide(cam, viewW, viewH, sx, sy);
        const back = slideToScreen(cam, viewW, viewH, slide.x, slide.y);
        expect(back.x).toBeCloseTo(sx, 6);
        expect(back.y).toBeCloseTo(sy, 6);
      }

      const slidePts = [
        { wx: 0, wy: 0 },
        { wx: 2345.6, wy: 7891.2 },
        { wx: 9000, wy: 1500 },
      ];
      for (const { wx, wy } of slidePts) {
        const scr = slideToScreen(cam, viewW, viewH, wx, wy);
        const back = screenToSlide(cam, viewW, viewH, scr.x, scr.y);
        expect(back.x).toBeCloseTo(wx, 6);
        expect(back.y).toBeCloseTo(wy, 6);
      }
    }
  );

  it('keeps the slide coordinate under the cursor invariant during zoomAtPoint (including rotation & clamping)', () => {
    const viewW = 1000;
    const viewH = 600;
    const cam: CameraState = {
      centerX: 2048,
      centerY: 2048,
      zoom: 0.5,
      rotationRad: Math.PI / 6,
    };
    const sx = 310;
    const sy = 440;
    const anchorBefore = screenToSlide(cam, viewW, viewH, sx, sy);

    const zoomedIn = zoomAtPoint(cam, viewW, viewH, sx, sy, 2, 0.05, 8);
    expect(zoomedIn.zoom).toBeCloseTo(1.0, 9);
    const anchorIn = screenToSlide(zoomedIn, viewW, viewH, sx, sy);
    expect(anchorIn.x).toBeCloseTo(anchorBefore.x, 6);
    expect(anchorIn.y).toBeCloseTo(anchorBefore.y, 6);

    const zoomedOut = zoomAtPoint(zoomedIn, viewW, viewH, sx, sy, 0.5, 0.05, 8);
    expect(zoomedOut.zoom).toBeCloseTo(0.5, 9);
    const anchorOut = screenToSlide(zoomedOut, viewW, viewH, sx, sy);
    expect(anchorOut.x).toBeCloseTo(anchorBefore.x, 6);
    expect(anchorOut.y).toBeCloseTo(anchorBefore.y, 6);

    // Clamped zoom still preserves anchor under cursor
    const clampedMax = zoomAtPoint(cam, viewW, viewH, sx, sy, 100, 0.05, 4);
    expect(clampedMax.zoom).toBe(4);
    const anchorClamped = screenToSlide(clampedMax, viewW, viewH, sx, sy);
    expect(anchorClamped.x).toBeCloseTo(anchorBefore.x, 6);
    expect(anchorClamped.y).toBeCloseTo(anchorBefore.y, 6);

    const clampedMin = zoomAtPoint(cam, viewW, viewH, sx, sy, 0.001, 0.05, 4);
    expect(clampedMin.zoom).toBe(0.05);
    const anchorMin = screenToSlide(clampedMin, viewW, viewH, sx, sy);
    expect(anchorMin.x).toBeCloseTo(anchorBefore.x, 6);
    expect(anchorMin.y).toBeCloseTo(anchorBefore.y, 6);
  });

  it('selects the coarsest pyramid level preserving >=1 texel per physical pixel', () => {
    expect(selectPyramidLevel(SAMPLE_LEVELS, 2.0, 1).level).toBe(0);
    expect(selectPyramidLevel(SAMPLE_LEVELS, 1.0, 1).level).toBe(0);
    expect(selectPyramidLevel(SAMPLE_LEVELS, 0.6, 1).level).toBe(0);
    expect(selectPyramidLevel(SAMPLE_LEVELS, 0.5, 1).level).toBe(1);
    expect(selectPyramidLevel(SAMPLE_LEVELS, 0.25, 1).level).toBe(2);
    expect(selectPyramidLevel(SAMPLE_LEVELS, 0.05, 1).level).toBe(3);

    // DPR=2 doubles required texel density
    expect(selectPyramidLevel(SAMPLE_LEVELS, 0.5, 2).level).toBe(0);
    expect(selectPyramidLevel(SAMPLE_LEVELS, 0.25, 2).level).toBe(1);

    // Works regardless of input ordering
    const reversed = [...SAMPLE_LEVELS].reverse();
    expect(selectPyramidLevel(reversed, 0.5, 1).level).toBe(1);
  });

  it('computes rotated AABB visible tiles at 45 degrees clamped to level bounds and sorted center-out', () => {
    const cam: CameraState = {
      centerX: 2048,
      centerY: 2048,
      zoom: 1.0,
      rotationRad: Math.PI / 4,
    };
    const tiles = computeVisibleTiles(cam, 600, 600, SAMPLE_LEVELS[0]);
    expect(tiles.length).toBeGreaterThan(0);

    // All coordinates clamped within [0, cols-1] x [0, rows-1]
    for (const t of tiles) {
      expect(t.col).toBeGreaterThanOrEqual(0);
      expect(t.col).toBeLessThanOrEqual(SAMPLE_LEVELS[0].cols - 1);
      expect(t.row).toBeGreaterThanOrEqual(0);
      expect(t.row).toBeLessThanOrEqual(SAMPLE_LEVELS[0].rows - 1);
    }

    // At 45 deg, a 600x600 viewport around (2048,2048) has half-span 300*sqrt(2) ≈ 424.26
    // Covering [1623.7..2472.3] -> tile indices 3 and 4 in both X and Y
    const keys = new Set(tiles.map((t) => `${t.col},${t.row}`));
    expect(keys.has('3,3')).toBe(true);
    expect(keys.has('4,3')).toBe(true);
    expect(keys.has('3,4')).toBe(true);
    expect(keys.has('4,4')).toBe(true);

    // Verify strictly non-decreasing distSq order
    for (let i = 1; i < tiles.length; i++) {
      expect(tiles[i].distSq).toBeGreaterThanOrEqual(tiles[i - 1].distSq);
    }

    // Clamps cleanly near the corner and returns empty when totally off-slide
    const cornerTiles = computeVisibleTiles(
      { centerX: 0, centerY: 0, zoom: 1.0, rotationRad: Math.PI / 4 },
      400,
      400,
      SAMPLE_LEVELS[0]
    );
    expect(cornerTiles).toEqual([{ col: 0, row: 0, distSq: expect.any(Number) }]);

    const offTiles = computeVisibleTiles(
      { centerX: -5000, centerY: -5000, zoom: 1.0, rotationRad: 0 },
      400,
      400,
      SAMPLE_LEVELS[0]
    );
    expect(offTiles).toEqual([]);
  });
});

describe('computeScaleBarSpec', () => {
  it('picks clean 1-2-5 stepped calibrated labels in um and mm within [60, 180] px', () => {
    const bar1 = computeScaleBarSpec(0.25, 1.0);
    expect(bar1.calibrated).toBe(true);
    expect(bar1.label).toBe('20 µm');
    expect(bar1.widthPx).toBeCloseTo(80, 6);
    expect(bar1.widthPx).toBeGreaterThanOrEqual(60);
    expect(bar1.widthPx).toBeLessThanOrEqual(180);

    const bar2 = computeScaleBarSpec(0.5, 1.0);
    expect(bar2.calibrated).toBe(true);
    expect(bar2.label).toBe('50 µm');
    expect(bar2.widthPx).toBeCloseTo(100, 6);

    const barMm = computeScaleBarSpec(0.5, 0.01);
    expect(barMm.calibrated).toBe(true);
    expect(barMm.label).toBe('5 mm');
    expect(barMm.widthPx).toBeCloseTo(100, 6);
  });

  it('falls back to uncalibrated px labels when mppX is missing or invalid', () => {
    const uncal = computeScaleBarSpec(undefined, 1.0);
    expect(uncal.calibrated).toBe(false);
    expect(uncal.label).toBe('100 px');
    expect(uncal.widthPx).toBeCloseTo(100, 6);

    const zeroMpp = computeScaleBarSpec(0, 2.0);
    expect(zeroMpp.calibrated).toBe(false);
    expect(zeroMpp.label).toBe('50 px');
    expect(zeroMpp.widthPx).toBeCloseTo(100, 6);
  });
});
