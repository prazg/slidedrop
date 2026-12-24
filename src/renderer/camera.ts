import type { PyramidLevel } from '../core/types';

export interface CameraState {
  centerX: number;     // level-0 slide pixel X at viewport center
  centerY: number;     // level-0 slide pixel Y at viewport center
  zoom: number;        // CSS screen pixels per level-0 slide pixel
  rotationRad: number; // clockwise screen rotation in radians
}

export function fitCameraToSlide(
  slideW: number,
  slideH: number,
  viewW: number,
  viewH: number,
  padding = 0.05
): CameraState {
  const safeSlideW = Math.max(1, slideW);
  const safeSlideH = Math.max(1, slideH);
  const safePad = Math.max(0, Math.min(0.45, padding));
  const availW = Math.max(1, viewW * (1 - 2 * safePad));
  const availH = Math.max(1, viewH * (1 - 2 * safePad));
  const zoom = Math.min(availW / safeSlideW, availH / safeSlideH);

  return {
    centerX: slideW * 0.5,
    centerY: slideH * 0.5,
    zoom: Number.isFinite(zoom) && zoom > 0 ? zoom : 1,
    rotationRad: 0,
  };
}

export function screenToSlide(
  cam: CameraState,
  viewW: number,
  viewH: number,
  sx: number,
  sy: number
): { x: number; y: number } {
  const rx = sx - viewW * 0.5;
  const ry = sy - viewH * 0.5;
  const c = Math.cos(cam.rotationRad);
  const s = Math.sin(cam.rotationRad);
  const dx = rx * c + ry * s;
  const dy = -rx * s + ry * c;
  const safeZoom = Math.max(cam.zoom, 1e-9);
  return {
    x: cam.centerX + dx / safeZoom,
    y: cam.centerY + dy / safeZoom,
  };
}

export function slideToScreen(
  cam: CameraState,
  viewW: number,
  viewH: number,
  wx: number,
  wy: number
): { x: number; y: number } {
  const dx = (wx - cam.centerX) * cam.zoom;
  const dy = (wy - cam.centerY) * cam.zoom;
  const c = Math.cos(cam.rotationRad);
  const s = Math.sin(cam.rotationRad);
  return {
    x: viewW * 0.5 + (dx * c - dy * s),
    y: viewH * 0.5 + (dx * s + dy * c),
  };
}

export function zoomAtPoint(
  cam: CameraState,
  viewW: number,
  viewH: number,
  sx: number,
  sy: number,
  factor: number,
  minZoom: number,
  maxZoom: number
): CameraState {
  const before = screenToSlide(cam, viewW, viewH, sx, sy);
  const low = Math.min(minZoom, maxZoom);
  const high = Math.max(minZoom, maxZoom);
  const nextZoom = Math.min(high, Math.max(low, cam.zoom * factor));
  const nextCam: CameraState = {
    centerX: cam.centerX,
    centerY: cam.centerY,
    zoom: nextZoom,
    rotationRad: cam.rotationRad,
  };
  const after = screenToSlide(nextCam, viewW, viewH, sx, sy);
  nextCam.centerX += before.x - after.x;
  nextCam.centerY += before.y - after.y;
  return nextCam;
}

export function selectPyramidLevel(
  levels: PyramidLevel[],
  zoom: number,
  dpr = 1
): PyramidLevel {
  if (levels.length === 0) {
    throw new Error('Cannot select pyramid level from empty levels array.');
  }
  const sorted = [...levels].sort((a, b) => a.downsample - b.downsample);
  const effectiveZoom = Math.max(zoom * Math.max(dpr, 1e-3), 1e-9);
  const maxDownsample = 1 / effectiveZoom;

  let chosen = sorted[0];
  for (const level of sorted) {
    if (level.downsample <= maxDownsample + 1e-4) {
      chosen = level;
    } else {
      break;
    }
  }
  return chosen;
}

export function computeVisibleTiles(
  cam: CameraState,
  viewW: number,
  viewH: number,
  level: PyramidLevel
): Array<{ col: number; row: number; distSq: number }> {
  if (level.cols <= 0 || level.rows <= 0 || level.tileWidth <= 0 || level.tileHeight <= 0) {
    return [];
  }

  const ds = Math.max(level.downsample, 1e-9);
  const corners = [
    screenToSlide(cam, viewW, viewH, 0, 0),
    screenToSlide(cam, viewW, viewH, viewW, 0),
    screenToSlide(cam, viewW, viewH, viewW, viewH),
    screenToSlide(cam, viewW, viewH, 0, viewH),
  ];

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of corners) {
    const lx = pt.x / ds;
    const ly = pt.y / ds;
    if (lx < minX) minX = lx;
    if (lx > maxX) maxX = lx;
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
  }

  const rawMinCol = Math.floor(minX / level.tileWidth);
  const rawMaxCol = Math.floor((maxX - 1e-6) / level.tileWidth);
  const rawMinRow = Math.floor(minY / level.tileHeight);
  const rawMaxRow = Math.floor((maxY - 1e-6) / level.tileHeight);

  if (rawMaxCol < 0 || rawMinCol >= level.cols || rawMaxRow < 0 || rawMinRow >= level.rows) {
    return [];
  }

  const minCol = Math.max(0, rawMinCol);
  const maxCol = Math.min(level.cols - 1, rawMaxCol);
  const minRow = Math.max(0, rawMinRow);
  const maxRow = Math.min(level.rows - 1, rawMaxRow);

  const centerLX = cam.centerX / ds;
  const centerLY = cam.centerY / ds;

  const tiles: Array<{ col: number; row: number; distSq: number }> = [];
  for (let row = minRow; row <= maxRow; row++) {
    const y0 = row * level.tileHeight;
    const tileH = Math.min(level.tileHeight, Math.max(0, level.height - y0)) || level.tileHeight;
    const ty = y0 + tileH * 0.5;
    const dy = ty - centerLY;
    for (let col = minCol; col <= maxCol; col++) {
      const x0 = col * level.tileWidth;
      const tileW = Math.min(level.tileWidth, Math.max(0, level.width - x0)) || level.tileWidth;
      const tx = x0 + tileW * 0.5;
      const dx = tx - centerLX;
      tiles.push({ col, row, distSq: dx * dx + dy * dy });
    }
  }

  tiles.sort((a, b) => a.distSq - b.distSq || a.row - b.row || a.col - b.col);
  return tiles;
}
