import { SlideLoadError } from '../../core/errors';
import type {
  ChannelHistogram,
  ChannelMetadata,
  DecodedTile,
  PyramidLevel,
  SlideMetadata,
  SlideSource,
  TileRequest,
} from '../../core/types';

export type SyntheticDemoVariant = 'he-wsi' | 'xenium-4ch';

const WORLD_SIZE = 16384;
const TILE_SIZE = 256;
const NUM_LEVELS = 7; // levels 0..6 (16384 down to 256)

function buildLevels(): PyramidLevel[] {
  const levels: PyramidLevel[] = [];
  for (let l = 0; l < NUM_LEVELS; l++) {
    const downsample = 1 << l;
    const size = WORLD_SIZE / downsample;
    levels.push({
      level: l,
      width: size,
      height: size,
      tileWidth: TILE_SIZE,
      tileHeight: TILE_SIZE,
      downsample,
      cols: Math.ceil(size / TILE_SIZE),
      rows: Math.ceil(size / TILE_SIZE),
    });
  }
  return levels;
}

/** Deterministic integer hash -> [0, 1). */
function hash2d(gx: number, gy: number, seed: number): number {
  let h = Math.imul(gx, 374761393) + Math.imul(gy, 668265263) + Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Smooth lobed tissue silhouette covering the central region of the virtual slide.
 * Returns signed value > 0 inside tissue.
 */
function tissueMask(wx: number, wy: number): number {
  const cx = WORLD_SIZE * 0.5;
  const cy = WORLD_SIZE * 0.5;
  const nx = (wx - cx) / (WORLD_SIZE * 0.41);
  const ny = (wy - cy) / (WORLD_SIZE * 0.37);
  const angle = Math.atan2(ny, nx);
  const r = Math.hypot(nx, ny);
  const lobe =
    0.86 +
    0.1 * Math.sin(angle * 3.0 + 0.6) +
    0.06 * Math.cos(angle * 5.0 - 0.8) +
    0.04 * Math.sin(angle * 7.0 + 1.3);
  return lobe - r;
}

/**
 * Smooth multi-sine stroma/vascular field inside the tissue.
 */
function stromaWave(wx: number, wy: number): number {
  return (
    Math.sin(wx * 0.0014 + Math.cos(wy * 0.0011) * 1.9) * 0.5 +
    Math.cos(wy * 0.0017 - Math.sin(wx * 0.0012) * 1.6) * 0.5
  );
}

/**
 * Glandular crypt lumen mask (> 0 inside pale lumen, ring around ~0).
 */
function glandField(wx: number, wy: number): { inLumen: boolean; epithelialBand: number; nearVessel: boolean } {
  // Periodic macro-grid of glands spaced every 512 px
  const glandPitch = 512;
  const gx = Math.floor(wx / glandPitch);
  const gy = Math.floor(wy / glandPitch);
  const cx = (gx + 0.25 + hash2d(gx, gy, 11) * 0.5) * glandPitch;
  const cy = (gy + 0.25 + hash2d(gx, gy, 17) * 0.5) * glandPitch;
  const rx = 56 + hash2d(gx, gy, 23) * 44;
  const ry = 46 + hash2d(gx, gy, 29) * 42;
  const dist = Math.hypot((wx - cx) / rx, (wy - cy) / ry);
  const kind = hash2d(gx, gy, 37);

  if (kind < 0.18) {
    // Blood vessel filled with pale RBC pink-orange
    return { inLumen: false, epithelialBand: 0, nearVessel: dist < 0.85 };
  }
  if (kind < 0.58) {
    const inLumen = dist < 0.62;
    const band = dist >= 0.62 && dist < 1.05 ? 1 - Math.abs((dist - 0.84) / 0.22) : 0;
    return { inLumen, epithelialBand: Math.max(0, band), nearVessel: false };
  }
  return { inLumen: false, epithelialBand: 0, nearVessel: false };
}

function renderHeTile(level: number, col: number, row: number): Uint8Array {
  const scale = 1 << level;
  const worldX0 = col * TILE_SIZE * scale;
  const worldY0 = row * TILE_SIZE * scale;
  const out = new Uint8Array(TILE_SIZE * TILE_SIZE * 4);

  // 1. Base brightfield background + eosinophilic stroma + glands + vessels
  for (let py = 0; py < TILE_SIZE; py++) {
    const wy = worldY0 + (py + 0.5) * scale;
    for (let px = 0; px < TILE_SIZE; px++) {
      const wx = worldX0 + (px + 0.5) * scale;
      const ptr = (py * TILE_SIZE + px) * 4;
      const mask = tissueMask(wx, wy);

      if (mask <= 0) {
        // Slide glass off-white background
        const grain = (hash2d(Math.floor(wx / 64), Math.floor(wy / 64), 3) - 0.5) * 4;
        out[ptr] = clamp(246 + grain, 0, 255);
        out[ptr + 1] = clamp(244 + grain, 0, 255);
        out[ptr + 2] = clamp(243 + grain, 0, 255);
        out[ptr + 3] = 255;
        continue;
      }

      const wave = stromaWave(wx, wy);
      const fiber = Math.sin(wx * 0.045 + wy * 0.025 + wave * 2.5) * 8;
      const gland = glandField(wx, wy);

      let r = 228 + wave * 12 + fiber;
      let g = 172 + wave * 16 + fiber * 0.8;
      let b = 198 + wave * 10 + fiber * 0.6;

      if (gland.inLumen) {
        // Clear pale lumen
        r = 244 + fiber * 0.3;
        g = 236 + fiber * 0.3;
        b = 240 + fiber * 0.3;
      } else if (gland.nearVessel) {
        // Eosinophilic RBC tint
        r = 216 + fiber * 0.5;
        g = 128 + fiber * 0.4;
        b = 140 + fiber * 0.4;
      } else if (gland.epithelialBand > 0) {
        // Darker basophilic epithelial collar around crypt lumen
        const k = gland.epithelialBand * 0.55;
        r = r * (1 - k) + 128 * k;
        g = g * (1 - k) + 84 * k;
        b = b * (1 - k) + 158 * k;
      }

      // Soft tissue border feathering
      if (mask < 0.025) {
        const edge = mask / 0.025;
        r = 246 * (1 - edge) + r * edge;
        g = 244 * (1 - edge) + g * edge;
        b = 243 * (1 - edge) + b * edge;
      }

      // At very coarse levels blend a subtle overall hematoxylin speckle so nuclei stay perceptible
      if (level >= 4) {
        const speck = hash2d(Math.floor(wx / (scale * 2)), Math.floor(wy / (scale * 2)), 71);
        if (speck > 0.72) {
          r = r * 0.72 + 96 * 0.28;
          g = g * 0.72 + 56 * 0.28;
          b = b * 0.72 + 138 * 0.28;
        }
      }

      out[ptr] = clamp(r, 0, 255);
      out[ptr + 1] = clamp(g, 0, 255);
      out[ptr + 2] = clamp(b, 0, 255);
      out[ptr + 3] = 255;
    }
  }

  // 2. Stamp deterministic hematoxylin purple cell nuclei (levels 0..3)
  if (level <= 3) {
    const cellPitch = 44;
    const gxMin = Math.floor((worldX0 - cellPitch) / cellPitch);
    const gxMax = Math.floor((worldX0 + TILE_SIZE * scale + cellPitch) / cellPitch);
    const gyMin = Math.floor((worldY0 - cellPitch) / cellPitch);
    const gyMax = Math.floor((worldY0 + TILE_SIZE * scale + cellPitch) / cellPitch);

    for (let gy = gyMin; gy <= gyMax; gy++) {
      for (let gx = gxMin; gx <= gxMax; gx++) {
        if (hash2d(gx, gy, 5) < 0.24) continue; // natural stromal gaps
        const nwx = (gx + 0.18 + hash2d(gx, gy, 13) * 0.64) * cellPitch;
        const nwy = (gy + 0.18 + hash2d(gx, gy, 19) * 0.64) * cellPitch;
        if (tissueMask(nwx, nwy) <= 0.008) continue;
        const gland = glandField(nwx, nwy);
        if (gland.inLumen) continue;

        const radWorld = 7 + hash2d(gx, gy, 31) * 5.5;
        const asp = 0.72 + hash2d(gx, gy, 41) * 0.56;
        const rPx = Math.max(1.2, radWorld / scale);
        const cxPx = (nwx - worldX0) / scale;
        const cyPx = (nwy - worldY0) / scale;

        const px0 = Math.max(0, Math.floor(cxPx - rPx * asp - 1));
        const px1 = Math.min(TILE_SIZE - 1, Math.ceil(cxPx + rPx * asp + 1));
        const py0 = Math.max(0, Math.floor(cyPx - rPx - 1));
        const py1 = Math.min(TILE_SIZE - 1, Math.ceil(cyPx + rPx + 1));

        const stainTone = hash2d(gx, gy, 53);
        const nr = 76 + stainTone * 38;
        const ng = 40 + stainTone * 28;
        const nb = 122 + stainTone * 34;

        for (let py = py0; py <= py1; py++) {
          const dy = (py + 0.5 - cyPx) / rPx;
          for (let px = px0; px <= px1; px++) {
            const dx = (px + 0.5 - cxPx) / (rPx * asp);
            const d2 = dx * dx + dy * dy;
            if (d2 >= 1) continue;
            const alpha = clamp((1 - d2) * 1.45, 0, 0.9);
            const ptr = (py * TILE_SIZE + px) * 4;
            out[ptr] = clamp(out[ptr] * (1 - alpha) + nr * alpha, 0, 255);
            out[ptr + 1] = clamp(out[ptr + 1] * (1 - alpha) + ng * alpha, 0, 255);
            out[ptr + 2] = clamp(out[ptr + 2] * (1 - alpha) + nb * alpha, 0, 255);
          }
        }
      }
    }
  }

  return out;
}

function renderXeniumChannelTile(
  level: number,
  col: number,
  row: number,
  channel: number,
  z: number
): Uint16Array {
  const scale = 1 << level;
  const worldX0 = col * TILE_SIZE * scale;
  const worldY0 = row * TILE_SIZE * scale;
  const out = new Uint16Array(TILE_SIZE * TILE_SIZE);
  const clampedZ = clamp(z, 0, 4);
  const defocus = Math.abs(clampedZ - 2);
  // z = 2 is sharpest (factor 1.0, tighter sigma); z = 0/4 are broader and dimmer
  const focusGain = 1 / (1 + defocus * 0.42);
  const blurExpand = 1 + defocus * 0.48;

  // 1. Background noise floor (~180..420) and channel-3 fibrous tracts
  for (let py = 0; py < TILE_SIZE; py++) {
    const wy = worldY0 + (py + 0.5) * scale;
    for (let px = 0; px < TILE_SIZE; px++) {
      const wx = worldX0 + (px + 0.5) * scale;
      const idx = py * TILE_SIZE + px;
      const noise = hash2d(
        Math.floor(wx / scale),
        Math.floor(wy / scale),
        101 + channel * 17 + clampedZ * 3
      );
      let val = 180 + noise * 240;

      const mask = tissueMask(wx, wy);
      if (mask > 0 && channel === 3) {
        // Stromal / vascular fibrous tracts (αSMA/Vim)
        const wave = stromaWave(wx, wy);
        const ridge = Math.pow(Math.max(0, 1 - Math.abs(Math.sin(wx * 0.008 + wy * 0.005 + wave * 3.1)) * 3.2), 2);
        const fiber = Math.pow(Math.max(0, 1 - Math.abs(Math.cos(wy * 0.011 - wx * 0.004 + wave * 2.4)) * 3.8), 2);
        val += (ridge * 38000 + fiber * 24000) * focusGain;
      } else if (mask > 0 && level >= 4) {
        // Coarse pyramid representation of signal so overview & histogram capture real dynamic range
        const macro = 0.5 + 0.5 * stromaWave(wx, wy);
        const cellTex = hash2d(Math.floor(wx / (scale * 2)), Math.floor(wy / (scale * 2)), 211 + channel * 13);
        const amp = channel === 0 ? 44000 : channel === 1 ? 36000 : channel === 2 ? 32000 : 38000;
        val += (macro * 0.4 + cellTex * cellTex * 0.6) * amp * focusGain;
      }

      out[idx] = clamp(Math.round(val), 0, 65535);
    }
  }

  // 2. Cellular stamping for channels 0 (DAPI), 1 (Boundary), 2 (Interior RNA)
  if (level <= 3 && channel !== 3) {
    const cellPitch = 60;
    const gxMin = Math.floor((worldX0 - cellPitch) / cellPitch);
    const gxMax = Math.floor((worldX0 + TILE_SIZE * scale + cellPitch) / cellPitch);
    const gyMin = Math.floor((worldY0 - cellPitch) / cellPitch);
    const gyMax = Math.floor((worldY0 + TILE_SIZE * scale + cellPitch) / cellPitch);

    for (let gy = gyMin; gy <= gyMax; gy++) {
      for (let gx = gxMin; gx <= gxMax; gx++) {
        if (hash2d(gx, gy, 7) < 0.2) continue;
        const cwx = (gx + 0.2 + hash2d(gx, gy, 13) * 0.6) * cellPitch;
        const cwy = (gy + 0.2 + hash2d(gx, gy, 19) * 0.6) * cellPitch;
        if (tissueMask(cwx, cwy) <= 0.005) continue;

        const baseRad = (9 + hash2d(gx, gy, 29) * 5) * blurExpand;
        const asp = 0.78 + hash2d(gx, gy, 37) * 0.44;
        const cxPx = (cwx - worldX0) / scale;
        const cyPx = (cwy - worldY0) / scale;

        if (channel === 0) {
          // DAPI crisp nuclear oval
          const rPx = Math.max(1.5, baseRad / scale);
          const peak = (42000 + hash2d(gx, gy, 43) * 20000) * focusGain;
          const px0 = Math.max(0, Math.floor(cxPx - rPx * asp - 1));
          const px1 = Math.min(TILE_SIZE - 1, Math.ceil(cxPx + rPx * asp + 1));
          const py0 = Math.max(0, Math.floor(cyPx - rPx - 1));
          const py1 = Math.min(TILE_SIZE - 1, Math.ceil(cyPx + rPx + 1));

          for (let py = py0; py <= py1; py++) {
            const dy = (py + 0.5 - cyPx) / rPx;
            for (let px = px0; px <= px1; px++) {
              const dx = (px + 0.5 - cxPx) / (rPx * asp);
              const d2 = dx * dx + dy * dy;
              if (d2 >= 1) continue;
              const add = peak * Math.exp(-d2 * (2.1 / blurExpand));
              const idx = py * TILE_SIZE + px;
              out[idx] = clamp(Math.round(out[idx] + add), 0, 65535);
            }
          }
        } else if (channel === 1) {
          // Cell membrane boundary ring around nucleus
          const outerRad = baseRad * 1.6;
          const rPx = Math.max(2.2, outerRad / scale);
          const ringWidth = 0.22 * blurExpand;
          const peak = (36000 + hash2d(gx, gy, 59) * 18000) * focusGain;
          const px0 = Math.max(0, Math.floor(cxPx - rPx * asp - 2));
          const px1 = Math.min(TILE_SIZE - 1, Math.ceil(cxPx + rPx * asp + 2));
          const py0 = Math.max(0, Math.floor(cyPx - rPx - 2));
          const py1 = Math.min(TILE_SIZE - 1, Math.ceil(cyPx + rPx + 2));

          for (let py = py0; py <= py1; py++) {
            const dy = (py + 0.5 - cyPx) / rPx;
            for (let px = px0; px <= px1; px++) {
              const dx = (px + 0.5 - cxPx) / (rPx * asp);
              const dist = Math.hypot(dx, dy);
              const ring = Math.exp(-Math.pow((dist - 0.88) / ringWidth, 2));
              if (ring < 0.05) continue;
              const idx = py * TILE_SIZE + px;
              out[idx] = clamp(Math.round(out[idx] + peak * ring), 0, 65535);
            }
          }
        } else if (channel === 2) {
          // Cytoplasmic RNA puncta (18S)
          const numDots = 4;
          for (let d = 0; d < numDots; d++) {
            const ang = hash2d(gx * 7 + d, gy * 11, 79) * Math.PI * 2;
            const dist = (baseRad * 0.7 + hash2d(gx, gy * 5 + d, 83) * baseRad * 0.75) / blurExpand;
            const dxPx = (cwx + Math.cos(ang) * dist - worldX0) / scale;
            const dyPx = (cwy + Math.sin(ang) * dist - worldY0) / scale;
            const dotR = Math.max(1.2, (2.6 * blurExpand) / scale);
            const peak = (34000 + hash2d(gx + d, gy, 97) * 24000) * focusGain;
            const px0 = Math.max(0, Math.floor(dxPx - dotR - 1));
            const px1 = Math.min(TILE_SIZE - 1, Math.ceil(dxPx + dotR + 1));
            const py0 = Math.max(0, Math.floor(dyPx - dotR - 1));
            const py1 = Math.min(TILE_SIZE - 1, Math.ceil(dyPx + dotR + 1));
            for (let py = py0; py <= py1; py++) {
              const sy = (py + 0.5 - dyPx) / dotR;
              for (let px = px0; px <= px1; px++) {
                const sx = (px + 0.5 - dxPx) / dotR;
                const d2 = sx * sx + sy * sy;
                if (d2 >= 1) continue;
                const idx = py * TILE_SIZE + px;
                out[idx] = clamp(Math.round(out[idx] + peak * (1 - d2)), 0, 65535);
              }
            }
          }
        }
      }
    }
  }

  return out;
}

function buildUint16Histogram(data: Uint16Array): ChannelHistogram {
  const bins = new Uint32Array(256);
  const count = data.length;
  let min = 65535;
  let max = 0;

  for (let i = 0; i < count; i++) {
    const v = data[i];
    if (v < min) min = v;
    if (v > max) max = v;
    bins[Math.min(255, v >> 8)]++;
  }

  const quantile = (q: number): number => {
    const target = Math.max(1, Math.round(count * q));
    let acc = 0;
    for (let b = 0; b < 256; b++) {
      acc += bins[b];
      if (acc >= target) {
        return b * 256;
      }
    }
    return max;
  };

  return {
    bins,
    min,
    max,
    p01: quantile(0.01),
    p998: quantile(0.998),
  };
}

class SyntheticHeSlideSource implements SlideSource {
  readonly id = 'synthetic-he-wsi';
  readonly engine = 'synthetic' as const;
  readonly metadata: SlideMetadata;

  constructor() {
    this.metadata = {
      name: 'Synthetic H&E WSI Demo',
      formatLabel: 'Synthetic Brightfield Pyramid',
      width: WORLD_SIZE,
      height: WORLD_SIZE,
      levels: buildLevels(),
      renderMode: 'brightfield',
      dtype: 'uint8',
      channels: [
        { index: 0, name: 'Red', defaultColor: [255, 0, 0] },
        { index: 1, name: 'Green', defaultColor: [0, 255, 0] },
        { index: 2, name: 'Blue', defaultColor: [0, 0, 255] },
      ],
      sizeZ: 1,
      sizeT: 1,
      mppX: 0.25,
      mppY: 0.25,
      calibrationSource: 'Synthetic Calibration',
      associatedImages: [{ name: 'macro', width: TILE_SIZE, height: TILE_SIZE }],
      properties: { syntheticVariant: 'he-wsi' },
    };
  }

  async getTile(req: TileRequest, signal?: AbortSignal): Promise<DecodedTile> {
    if (signal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Tile request aborted.');
    }
    const level = clamp(req.level, 0, NUM_LEVELS - 1);
    const data = renderHeTile(level, req.col, req.row);
    return {
      width: TILE_SIZE,
      height: TILE_SIZE,
      channels: 4,
      dtype: 'uint8',
      data,
      byteLength: data.byteLength,
    };
  }

  async getThumbnail(maxDim = 256): Promise<DecodedTile | null> {
    const rgba = renderHeTile(NUM_LEVELS - 1, 0, 0);
    if (maxDim >= TILE_SIZE) {
      return {
        width: TILE_SIZE,
        height: TILE_SIZE,
        channels: 4,
        dtype: 'uint8',
        data: rgba,
        byteLength: rgba.byteLength,
      };
    }
    const dst = Math.max(1, maxDim);
    const out = new Uint8Array(dst * dst * 4);
    for (let y = 0; y < dst; y++) {
      const sy = Math.floor((y / dst) * TILE_SIZE);
      for (let x = 0; x < dst; x++) {
        const sx = Math.floor((x / dst) * TILE_SIZE);
        const s = (sy * TILE_SIZE + sx) * 4;
        const d = (y * dst + x) * 4;
        out[d] = rgba[s];
        out[d + 1] = rgba[s + 1];
        out[d + 2] = rgba[s + 2];
        out[d + 3] = 255;
      }
    }
    return {
      width: dst,
      height: dst,
      channels: 4,
      dtype: 'uint8',
      data: out,
      byteLength: out.byteLength,
    };
  }

  async getAssociatedImage(name: string): Promise<ImageBitmap | null> {
    if (name.toLowerCase() !== 'macro') {
      return null;
    }
    if (typeof createImageBitmap !== 'function' || typeof ImageData !== 'function') {
      return null;
    }
    const rgba = renderHeTile(NUM_LEVELS - 1, 0, 0);
    const clamped = new Uint8ClampedArray(new ArrayBuffer(rgba.byteLength));
    clamped.set(rgba);
    return createImageBitmap(new ImageData(clamped, TILE_SIZE, TILE_SIZE));
  }

  async close(): Promise<void> {
    // No resources to release.
  }
}

class SyntheticXeniumSlideSource implements SlideSource {
  readonly id = 'synthetic-xenium-4ch';
  readonly engine = 'synthetic' as const;
  readonly metadata: SlideMetadata;

  private readonly channels: ChannelMetadata[];

  constructor() {
    this.channels = [
      { index: 0, name: 'DAPI', defaultColor: [59, 130, 246], defaultRange: [400, 48000] },
      {
        index: 1,
        name: 'Boundary (ATP1A1/CD45/E-Cad)',
        defaultColor: [34, 211, 238],
        defaultRange: [300, 42000],
      },
      {
        index: 2,
        name: 'Interior RNA (18S)',
        defaultColor: [34, 197, 94],
        defaultRange: [250, 45000],
      },
      {
        index: 3,
        name: 'Interior Protein (αSMA/Vim)',
        defaultColor: [244, 63, 94],
        defaultRange: [300, 46000],
      },
    ];

    this.metadata = {
      name: 'Synthetic Xenium 4-Channel Demo',
      formatLabel: 'Synthetic Fluorescence Z-Stack',
      width: WORLD_SIZE,
      height: WORLD_SIZE,
      levels: buildLevels(),
      renderMode: 'fluorescence',
      dtype: 'uint16',
      channels: this.channels,
      sizeZ: 5,
      sizeT: 1,
      mppX: 0.2125,
      mppY: 0.2125,
      calibrationSource: 'Synthetic Calibration',
      associatedImages: [],
      properties: { syntheticVariant: 'xenium-4ch' },
    };
  }

  async getTile(req: TileRequest, signal?: AbortSignal): Promise<DecodedTile> {
    if (signal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Tile request aborted.');
    }
    const level = clamp(req.level, 0, NUM_LEVELS - 1);
    const channel = clamp(req.channel ?? 0, 0, this.channels.length - 1);
    const z = clamp(req.z ?? 2, 0, 4);
    const data = renderXeniumChannelTile(level, req.col, req.row, channel, z);
    return {
      width: TILE_SIZE,
      height: TILE_SIZE,
      channels: 1,
      dtype: 'uint16',
      data,
      byteLength: data.byteLength,
    };
  }

  async sampleChannelHistogram(channel: number, z = 2): Promise<ChannelHistogram> {
    const ch = clamp(channel, 0, this.channels.length - 1);
    const zIdx = clamp(z, 0, 4);
    const coarse = renderXeniumChannelTile(NUM_LEVELS - 1, 0, 0, ch, zIdx);
    return buildUint16Histogram(coarse);
  }

  async getThumbnail(maxDim = 256): Promise<DecodedTile | null> {
    const dst = Math.max(1, Math.min(TILE_SIZE, maxDim));
    const planes = this.channels.map((ch) => renderXeniumChannelTile(NUM_LEVELS - 1, 0, 0, ch.index, 2));
    const rgba = new Uint8Array(dst * dst * 4);

    for (let y = 0; y < dst; y++) {
      const sy = Math.floor((y / dst) * TILE_SIZE);
      for (let x = 0; x < dst; x++) {
        const sx = Math.floor((x / dst) * TILE_SIZE);
        const sIdx = sy * TILE_SIZE + sx;
        let r = 8;
        let g = 10;
        let b = 16;
        for (let c = 0; c < this.channels.length; c++) {
          const v = clamp((planes[c][sIdx] - 300) / 42000, 0, 1);
          const col = this.channels[c].defaultColor;
          r += col[0] * v;
          g += col[1] * v;
          b += col[2] * v;
        }
        const dPtr = (y * dst + x) * 4;
        rgba[dPtr] = clamp(Math.round(r), 0, 255);
        rgba[dPtr + 1] = clamp(Math.round(g), 0, 255);
        rgba[dPtr + 2] = clamp(Math.round(b), 0, 255);
        rgba[dPtr + 3] = 255;
      }
    }

    return {
      width: dst,
      height: dst,
      channels: 4,
      dtype: 'uint8',
      data: rgba,
      byteLength: rgba.byteLength,
    };
  }

  async close(): Promise<void> {
    // No resources to release.
  }
}

export function createSyntheticDemoSource(variant: SyntheticDemoVariant): SlideSource {
  if (variant === 'he-wsi') {
    return new SyntheticHeSlideSource();
  }
  return new SyntheticXeniumSlideSource();
}
