export interface SnapshotOptions {
  filename?: string;
  mppX?: number;
  zoom: number;
  includeScaleBar: boolean;
  activeChannels?: Array<{ name: string; color: [number, number, number] }>;
  overlayCanvas?: HTMLCanvasElement | null;
}

const TARGET_BAR_PX = 120;
const MIN_BAR_PX = 60;
const MAX_BAR_PX = 180;
const NICE_STEPS = [1, 2, 5];

function formatCompactNumber(value: number): string {
  return Number(value.toPrecision(4)).toString();
}

function pickNiceValue(unitsPerCssPx: number): { value: number; widthPx: number } {
  const targetUnits = TARGET_BAR_PX * unitsPerCssPx;
  const baseExp = Math.floor(Math.log10(Math.max(targetUnits, 1e-12)));

  let bestInRange: { value: number; widthPx: number; diff: number } | null = null;
  let bestFallback: { value: number; widthPx: number; diff: number } | null = null;

  for (let exp = baseExp - 1; exp <= baseExp + 1; exp++) {
    const scale = 10 ** exp;
    for (const step of NICE_STEPS) {
      const value = step * scale;
      const widthPx = value / unitsPerCssPx;
      const diff = Math.abs(widthPx - TARGET_BAR_PX);

      if (!bestFallback || diff < bestFallback.diff) {
        bestFallback = { value, widthPx, diff };
      }
      if (widthPx >= MIN_BAR_PX && widthPx <= MAX_BAR_PX) {
        if (!bestInRange || diff < bestInRange.diff) {
          bestInRange = { value, widthPx, diff };
        }
      }
    }
  }

  const chosen = bestInRange ?? bestFallback ?? { value: 1, widthPx: TARGET_BAR_PX };
  return { value: chosen.value, widthPx: chosen.widthPx };
}

export function computeScaleBarSpec(
  mppX: number | undefined,
  zoom: number
): { label: string; widthPx: number; calibrated: boolean } {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;

  if (mppX !== undefined && Number.isFinite(mppX) && mppX > 0) {
    const umPerCssPx = mppX / safeZoom;
    const { value, widthPx } = pickNiceValue(umPerCssPx);
    const label =
      value >= 1000
        ? `${formatCompactNumber(value / 1000)} mm`
        : `${formatCompactNumber(value)} µm`;
    return { label, widthPx, calibrated: true };
  }

  const slidePxPerCssPx = 1 / safeZoom;
  const { value, widthPx } = pickNiceValue(slidePxPerCssPx);
  return {
    label: `${formatCompactNumber(value)} px`,
    widthPx,
    calibrated: false,
  };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export async function exportViewportSnapshot(
  canvas: HTMLCanvasElement,
  opts: SnapshotOptions
): Promise<Blob> {
  const w = Math.max(1, canvas.width);
  const h = Math.max(1, canvas.height);
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;

  const ctx = out.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D context for snapshot export.');
  }

  ctx.drawImage(canvas, 0, 0, w, h);

  if (opts.overlayCanvas && opts.overlayCanvas.width > 0 && opts.overlayCanvas.height > 0) {
    ctx.drawImage(opts.overlayCanvas, 0, 0, w, h);
  }

  const scale = w / Math.max(1, canvas.clientWidth || w);
  const margin = 16 * scale;
  const fontSize = Math.max(11, Math.round(12 * scale));

  if (opts.includeScaleBar) {
    const spec = computeScaleBarSpec(opts.mppX, opts.zoom);
    const barW = spec.widthPx * scale;
    const padX = 12 * scale;
    const padY = 8 * scale;
    const text = spec.calibrated ? spec.label : `${spec.label} (uncalibrated)`;

    ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    const textW = ctx.measureText(text).width;
    const boxW = Math.max(barW, textW) + padX * 2;
    const boxH = fontSize + 16 * scale + padY * 2;
    const boxX = w - margin - boxW;
    const boxY = h - margin - boxH;

    drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 8 * scale);
    ctx.fillStyle = 'rgba(11, 14, 20, 0.8)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = Math.max(1, scale);
    ctx.stroke();

    ctx.fillStyle = '#F3F4F6';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(text, boxX + boxW * 0.5, boxY + padY);

    const barX = boxX + (boxW - barW) * 0.5;
    const barY = boxY + padY + fontSize + 9 * scale;
    const tickH = 5 * scale;
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = Math.max(2, 2 * scale);
    ctx.beginPath();
    ctx.moveTo(barX, barY - tickH);
    ctx.lineTo(barX, barY);
    ctx.lineTo(barX + barW, barY);
    ctx.lineTo(barX + barW, barY - tickH);
    ctx.stroke();
  }

  if (opts.activeChannels && opts.activeChannels.length > 0) {
    const padX = 12 * scale;
    const padY = 8 * scale;
    const rowH = fontSize + 6 * scale;
    const swatchR = 4.5 * scale;

    ctx.font = `500 ${fontSize}px ui-sans-serif, system-ui, -apple-system, sans-serif`;
    let maxLabelW = 0;
    for (const ch of opts.activeChannels) {
      const m = ctx.measureText(ch.name).width;
      if (m > maxLabelW) maxLabelW = m;
    }

    const boxW = padX * 2 + swatchR * 2 + 8 * scale + maxLabelW;
    const boxH = padY * 2 + opts.activeChannels.length * rowH;
    const boxX = margin;
    const boxY = h - margin - boxH;

    drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 8 * scale);
    ctx.fillStyle = 'rgba(11, 14, 20, 0.8)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = Math.max(1, scale);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    opts.activeChannels.forEach((ch, idx) => {
      const cy = boxY + padY + idx * rowH + rowH * 0.5;
      ctx.beginPath();
      ctx.arc(boxX + padX + swatchR, cy, swatchR, 0, Math.PI * 2);
      ctx.fillStyle = `rgb(${ch.color[0]}, ${ch.color[1]}, ${ch.color[2]})`;
      ctx.fill();

      ctx.fillStyle = '#E5E7EB';
      ctx.fillText(ch.name, boxX + padX + swatchR * 2 + 8 * scale, cy);
    });
  }

  return new Promise<Blob>((resolve, reject) => {
    out.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error('Failed to encode snapshot PNG blob.'));
      }
    }, 'image/png');
  });
}
