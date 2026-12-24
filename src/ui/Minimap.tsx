import { useEffect, useRef, useState } from 'react';
import type { DecodedTile, SlideSource } from '../core/types';
import { screenToSlide, type CameraState } from '../renderer/camera';

export interface MinimapProps {
  source: SlideSource;
  camera: CameraState;
  viewWidth: number;
  viewHeight: number;
  onPanTo: (slideX: number, slideY: number) => void;
}

const MAX_MINI_DIM = 148;

function isBitmap(data: unknown): data is ImageBitmap {
  return typeof ImageBitmap !== 'undefined' && data instanceof ImageBitmap;
}

function drawDecodedTileToCanvas(tile: DecodedTile, canvas: HTMLCanvasElement): void {
  canvas.width = tile.width;
  canvas.height = tile.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  if (isBitmap(tile.data)) {
    ctx.drawImage(tile.data, 0, 0);
    return;
  }

  const imgData = ctx.createImageData(tile.width, tile.height);
  const dst = imgData.data;
  const count = tile.width * tile.height;

  if (tile.data instanceof Uint8Array) {
    if (tile.channels === 4) {
      dst.set(tile.data.subarray(0, count * 4));
    } else if (tile.channels === 3) {
      for (let i = 0; i < count; i++) {
        dst[i * 4] = tile.data[i * 3];
        dst[i * 4 + 1] = tile.data[i * 3 + 1];
        dst[i * 4 + 2] = tile.data[i * 3 + 2];
        dst[i * 4 + 3] = 255;
      }
    } else {
      for (let i = 0; i < count; i++) {
        const v = tile.data[i];
        dst[i * 4] = v;
        dst[i * 4 + 1] = v;
        dst[i * 4 + 2] = v;
        dst[i * 4 + 3] = 255;
      }
    }
  } else if (tile.data instanceof Uint16Array) {
    let maxVal = 1;
    for (let i = 0; i < tile.data.length; i++) {
      if (tile.data[i] > maxVal) maxVal = tile.data[i];
    }
    const ch = tile.channels;
    for (let i = 0; i < count; i++) {
      const base = i * ch;
      if (ch >= 3) {
        dst[i * 4] = Math.min(255, Math.round((tile.data[base] / maxVal) * 255));
        dst[i * 4 + 1] = Math.min(255, Math.round((tile.data[base + 1] / maxVal) * 255));
        dst[i * 4 + 2] = Math.min(255, Math.round((tile.data[base + 2] / maxVal) * 255));
      } else {
        const v = Math.min(255, Math.round((tile.data[base] / maxVal) * 255));
        dst[i * 4] = v;
        dst[i * 4 + 1] = v;
        dst[i * 4 + 2] = v;
      }
      dst[i * 4 + 3] = 255;
    }
  } else if (tile.data instanceof Float32Array) {
    let maxVal = 1e-6;
    for (let i = 0; i < tile.data.length; i++) {
      if (tile.data[i] > maxVal) maxVal = tile.data[i];
    }
    for (let i = 0; i < count; i++) {
      const v = Math.min(255, Math.max(0, Math.round((tile.data[i] / maxVal) * 255)));
      dst[i * 4] = v;
      dst[i * 4 + 1] = v;
      dst[i * 4 + 2] = v;
      dst[i * 4 + 3] = 255;
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

export function Minimap({ source, camera, viewWidth, viewHeight, onPanTo }: MinimapProps) {
  const thumbCanvasRef = useRef<HTMLCanvasElement>(null);
  const draggingRef = useRef(false);
  const [hasThumb, setHasThumb] = useState(false);

  const slideW = Math.max(1, source.metadata.width);
  const slideH = Math.max(1, source.metadata.height);
  const scale = Math.min(MAX_MINI_DIM / slideW, MAX_MINI_DIM / slideH);
  const miniW = Math.max(24, Math.round(slideW * scale));
  const miniH = Math.max(24, Math.round(slideH * scale));

  useEffect(() => {
    let cancelled = false;
    setHasThumb(false);

    source
      .getThumbnail(256)
      .then((thumb) => {
        if (cancelled || !thumb || !thumbCanvasRef.current) {
          if (isBitmap(thumb)) {
            thumb.close?.();
          }
          return;
        }
        const canvas = thumbCanvasRef.current;
        if (isBitmap(thumb)) {
          canvas.width = thumb.width;
          canvas.height = thumb.height;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(thumb, 0, 0);
            setHasThumb(true);
          }
          thumb.close?.();
        } else {
          drawDecodedTileToCanvas(thumb, canvas);
          setHasThumb(true);
        }
      })
      .catch(() => {
        if (!cancelled) setHasThumb(false);
      });

    return () => {
      cancelled = true;
    };
  }, [source]);

  const jumpFromPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const fx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const fy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    onPanTo(fx * slideW, fy * slideH);
  };

  // Compute viewport polygon in slide coordinates for rotated & unrotated cameras
  const corners = [
    screenToSlide(camera, viewWidth, viewHeight, 0, 0),
    screenToSlide(camera, viewWidth, viewHeight, viewWidth, 0),
    screenToSlide(camera, viewWidth, viewHeight, viewWidth, viewHeight),
    screenToSlide(camera, viewWidth, viewHeight, 0, viewHeight),
  ];
  const polyPoints = corners
    .map((pt) => `${(pt.x / slideW) * miniW},${(pt.y / slideH) * miniH}`)
    .join(' ');

  return (
    <div
      className="pointer-events-auto overflow-hidden rounded-lg border border-[#1E2636] bg-[#0B0E14]/90 p-1 shadow-2xl backdrop-blur-sm"
      title="Minimap — click or drag to jump"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div
        role="button"
        tabIndex={-1}
        aria-label="Slide minimap navigator"
        style={{ width: `${miniW}px`, height: `${miniH}px` }}
        className="relative cursor-crosshair overflow-hidden rounded bg-[#121722]"
        onPointerDown={(e) => {
          e.stopPropagation();
          draggingRef.current = true;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          jumpFromPointer(e);
        }}
        onPointerMove={(e) => {
          if (!draggingRef.current) return;
          e.stopPropagation();
          jumpFromPointer(e);
        }}
        onPointerUp={(e) => {
          e.stopPropagation();
          draggingRef.current = false;
        }}
        onPointerCancel={(e) => {
          e.stopPropagation();
          draggingRef.current = false;
        }}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <canvas
          ref={thumbCanvasRef}
          className={`h-full w-full object-contain transition-opacity ${hasThumb ? 'opacity-100' : 'opacity-0'}`}
        />
        <svg
          width={miniW}
          height={miniH}
          className="pointer-events-none absolute inset-0"
        >
          <polygon
            points={polyPoints}
            fill="rgba(34, 211, 238, 0.14)"
            stroke="#22D3EE"
            strokeWidth={1.5}
          />
        </svg>
      </div>
    </div>
  );
}
