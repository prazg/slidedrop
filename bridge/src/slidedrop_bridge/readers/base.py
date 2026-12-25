from __future__ import annotations

import io
import math
from collections.abc import Mapping
from typing import Literal

import numpy as np
from PIL import Image

from slidedrop_bridge.models import ChannelHistogramModel, PyramidLevelModel, TileData

# Distinct high-contrast fluorescence palette: DAPI blue, cyan, green, yellow, magenta, red, orange, white, ...
DEFAULT_CHANNEL_COLORS: list[tuple[int, int, int]] = [
    (64, 156, 255),   # DAPI blue
    (0, 229, 255),    # cyan
    (64, 255, 128),   # green
    (255, 224, 64),   # yellow
    (255, 64, 220),   # magenta
    (255, 72, 72),    # red
    (255, 150, 40),   # orange
    (240, 240, 240),  # white
    (168, 112, 255),  # violet
    (168, 255, 64),   # lime
    (255, 128, 176),  # rose
    (64, 220, 192),   # teal
]

_ASSOCIATED_SCENE_KEYWORDS = (
    "label",
    "macro",
    "overview",
    "preview",
    "thumbnail",
    "barcode",
)


class ReaderUnavailableError(RuntimeError):
    """Raised when attempting to open a dataset whose native reader package is unavailable."""

    def __init__(self, reader_key: str, install_hint: str, message: str | None = None) -> None:
        self.reader_key = reader_key
        self.install_hint = install_hint
        super().__init__(
            message
            or f"Slide reader '{reader_key}' is not installed. Install with: {install_hint}"
        )


def default_channel_color(index: int) -> tuple[int, int, int]:
    return DEFAULT_CHANNEL_COLORS[index % len(DEFAULT_CHANNEL_COLORS)]


def is_associated_scene_name(name: str) -> bool:
    lower = name.strip().lower()
    return any(keyword in lower for keyword in _ASSOCIATED_SCENE_KEYWORDS)


def normalize_dtype_label(dtype: np.dtype | str) -> Literal["uint8", "uint16", "float32"]:
    dt = np.dtype(dtype)
    if dt == np.uint8 or dt == np.bool_:
        return "uint8"
    if dt == np.uint16:
        return "uint16"
    if np.issubdtype(dt, np.floating):
        return "float32"
    if dt.itemsize <= 1:
        return "uint8"
    if dt.itemsize == 2:
        return "uint16"
    return "float32"


def to_rgba_uint8(arr: np.ndarray) -> np.ndarray:
    """Convert a 2D grayscale or 3D RGB/RGBA array into contiguous uint8 RGBA."""
    data = np.asarray(arr)
    if data.dtype != np.uint8:
        if data.dtype == np.uint16:
            data = np.clip(data >> 8, 0, 255).astype(np.uint8)
        elif np.issubdtype(data.dtype, np.floating):
            finite = np.nan_to_num(data, nan=0.0, posinf=1.0, neginf=0.0)
            vmax = float(finite.max()) if finite.size else 1.0
            if vmax > 1.0:
                scale = 255.0 / vmax
                data = np.clip(finite * scale, 0, 255).astype(np.uint8)
            else:
                data = np.clip(finite * 255.0, 0, 255).astype(np.uint8)
        else:
            data = np.clip(data, 0, 255).astype(np.uint8)

    if data.ndim == 2:
        h, w = data.shape
        rgba = np.empty((h, w, 4), dtype=np.uint8)
        rgba[..., 0] = data
        rgba[..., 1] = data
        rgba[..., 2] = data
        rgba[..., 3] = 255
        return rgba
    if data.ndim != 3:
        raise ValueError(f"Expected 2D or 3D image array, got shape {data.shape}")

    h, w, c = data.shape
    if c == 4:
        return np.ascontiguousarray(data, dtype=np.uint8)
    if c == 3:
        rgba = np.empty((h, w, 4), dtype=np.uint8)
        rgba[..., :3] = data
        rgba[..., 3] = 255
        return rgba
    if c == 1:
        plane = data[..., 0]
        rgba = np.empty((h, w, 4), dtype=np.uint8)
        rgba[..., 0] = plane
        rgba[..., 1] = plane
        rgba[..., 2] = plane
        rgba[..., 3] = 255
        return rgba
    rgba = np.empty((h, w, 4), dtype=np.uint8)
    rgba[..., :3] = data[..., :3]
    rgba[..., 3] = 255
    return rgba


def encode_rgba_png(rgba: np.ndarray) -> bytes:
    """Encode an RGB/RGBA/grayscale numpy array as RGBA PNG bytes."""
    norm = to_rgba_uint8(rgba)
    buf = io.BytesIO()
    Image.fromarray(norm, mode="RGBA").save(buf, format="PNG")
    return buf.getvalue()


def make_png_tile(arr: np.ndarray) -> TileData:
    norm = to_rgba_uint8(arr)
    h, w, _ = norm.shape
    buf = io.BytesIO()
    Image.fromarray(norm, mode="RGBA").save(buf, format="PNG")
    return TileData(
        width=w,
        height=h,
        channels=4,
        dtype="uint8",
        media_type="image/png",
        payload=buf.getvalue(),
    )


def decode_bytes_to_png_tile(raw: bytes | bytearray) -> TileData | None:
    """Decode encoded image bytes (e.g., JPEG/PNG) via Pillow into a valid RGBA PNG TileData."""
    try:
        with Image.open(io.BytesIO(raw)) as img:
            return make_png_tile(np.asarray(img.convert("RGBA")))
    except Exception:
        return None


def encode_raw_tile(arr: np.ndarray) -> TileData:
    """Encode a 2D or 3D array as contiguous little-endian raw typed-array bytes."""
    data = np.asarray(arr)
    if data.ndim == 2:
        h, w = data.shape
        channels = 1
    elif data.ndim == 3:
        h, w, channels = data.shape
    else:
        raise ValueError(f"Expected 2D or 3D tile array, got shape {data.shape}")

    dtype_label = normalize_dtype_label(data.dtype)
    if dtype_label == "uint8":
        target_dtype = np.dtype("u1")
    elif dtype_label == "uint16":
        target_dtype = np.dtype("<u2")
    else:
        target_dtype = np.dtype("<f4")

    if data.dtype != target_dtype:
        if target_dtype == np.dtype("u1"):
            contig = np.ascontiguousarray(np.clip(data, 0, 255), dtype=target_dtype)
        elif target_dtype == np.dtype("<u2"):
            contig = np.ascontiguousarray(np.clip(data, 0, 65535), dtype=target_dtype)
        else:
            contig = np.ascontiguousarray(data, dtype=target_dtype)
    else:
        contig = np.ascontiguousarray(data)

    return TileData(
        width=int(w),
        height=int(h),
        channels=int(channels),
        dtype=dtype_label,
        media_type="application/octet-stream",
        payload=contig.tobytes(),
    )


def compute_channel_histogram(arr: np.ndarray) -> ChannelHistogramModel:
    """Compute a 256-bin histogram and min/max/p01/p998 stats over finite values only."""
    flat = np.asarray(arr, dtype=np.float64).ravel()
    finite = flat[np.isfinite(flat)]
    if finite.size == 0:
        return ChannelHistogramModel(bins=[0] * 256, min=0.0, max=0.0, p01=0.0, p998=0.0)

    vmin = float(finite.min())
    vmax = float(finite.max())
    p01 = float(np.percentile(finite, 1.0))
    p998 = float(np.percentile(finite, 99.8))

    if vmax > vmin:
        counts, _ = np.histogram(finite, bins=256, range=(vmin, vmax))
        bins = [int(v) for v in counts.tolist()]
    else:
        bins = [0] * 256
        bins[0] = int(finite.size)

    return ChannelHistogramModel(
        bins=bins,
        min=vmin,
        max=vmax,
        p01=p01,
        p998=p998,
    )


def make_pyramid_levels(
    level_dims: list[tuple[int, int]],
    tile_size: int = 256,
    tile_sizes: list[tuple[int, int]] | None = None,
    downsamples: list[float] | None = None,
) -> list[PyramidLevelModel]:
    """Construct PyramidLevelModel entries from level dimensions ordered largest to smallest."""
    if not level_dims:
        raise ValueError("level_dims must not be empty")
    base_w = max(1, int(level_dims[0][0]))
    levels: list[PyramidLevelModel] = []
    for i, (raw_w, raw_h) in enumerate(level_dims):
        w = max(1, int(raw_w))
        h = max(1, int(raw_h))
        if tile_sizes is not None and i < len(tile_sizes):
            tw = max(1, int(tile_sizes[i][0]))
            th = max(1, int(tile_sizes[i][1]))
        else:
            tw = max(1, int(tile_size))
            th = max(1, int(tile_size))
        if downsamples is not None and i < len(downsamples):
            ds = float(downsamples[i])
        else:
            ds = 1.0 if i == 0 else float(base_w / w)
        levels.append(
            PyramidLevelModel(
                level=i,
                width=w,
                height=h,
                tile_width=tw,
                tile_height=th,
                downsample=ds,
                cols=max(1, math.ceil(w / tw)),
                rows=max(1, math.ceil(h / th)),
            )
        )
    return levels


def build_synthetic_pyramid_dims(width: int, height: int, min_dim: int = 512) -> list[tuple[int, int]]:
    dims: list[tuple[int, int]] = [(max(1, width), max(1, height))]
    cur_w, cur_h = dims[0]
    while max(cur_w, cur_h) > min_dim:
        next_w = max(1, cur_w // 2)
        next_h = max(1, cur_h // 2)
        if next_w == cur_w and next_h == cur_h:
            break
        dims.append((next_w, next_h))
        cur_w, cur_h = next_w, next_h
    return dims


def tile_bounds(level: PyramidLevelModel, col: int, row: int) -> tuple[int, int, int, int]:
    if col < 0 or col >= level.cols or row < 0 or row >= level.rows:
        raise IndexError(
            f"Tile ({col}, {row}) out of bounds for level {level.level} ({level.cols}x{level.rows})"
        )
    x0 = col * level.tile_width
    y0 = row * level.tile_height
    x1 = min(x0 + level.tile_width, level.width)
    y1 = min(y0 + level.tile_height, level.height)
    return x0, y0, x1, y1


def convert_length_to_um(value: float, unit: str | None) -> float | None:
    if not math.isfinite(value) or value <= 0.0:
        return None
    if not unit:
        return value
    u = unit.strip().lower()
    if u in {"µm", "μm", "um", "micron", "microns", "micrometer", "micrometers"}:
        return value
    if u in {"nm", "nanometer", "nanometers"}:
        return value / 1000.0
    if u in {"mm", "millimeter", "millimeters"}:
        return value * 1000.0
    if u in {"cm", "centimeter", "centimeters"}:
        return value * 10_000.0
    if u in {"m", "meter", "meters"}:
        return value * 1_000_000.0
    if u in {"pixel", "pixels", "referenceframe"}:
        return None
    return value


def parse_ome_color(raw: str | int | None, index: int) -> tuple[int, int, int]:
    """Decode OME-XML signed 32-bit RGBA integer into an (R, G, B) tuple."""
    if raw is None or raw == "":
        return default_channel_color(index)
    try:
        signed_val = int(raw)
    except (TypeError, ValueError):
        return parse_hex_or_rgb_color(str(raw), index)
    unsigned_val = signed_val & 0xFFFFFFFF
    r = (unsigned_val >> 24) & 0xFF
    g = (unsigned_val >> 16) & 0xFF
    b = (unsigned_val >> 8) & 0xFF
    if r == 0 and g == 0 and b == 0:
        return default_channel_color(index)
    return (r, g, b)


def parse_hex_or_rgb_color(raw: str | None, index: int) -> tuple[int, int, int]:
    if not raw:
        return default_channel_color(index)
    text = raw.strip()
    if text.startswith("#"):
        hex_part = text[1:]
        try:
            if len(hex_part) == 8:
                # ARGB (CZI convention: #AARRGGBB)
                r = int(hex_part[2:4], 16)
                g = int(hex_part[4:6], 16)
                b = int(hex_part[6:8], 16)
                if r or g or b:
                    return (r, g, b)
            elif len(hex_part) == 6:
                r = int(hex_part[0:2], 16)
                g = int(hex_part[2:4], 16)
                b = int(hex_part[4:6], 16)
                if r or g or b:
                    return (r, g, b)
        except ValueError:
            pass
    if "," in text:
        parts = [p.strip() for p in text.split(",")]
        if len(parts) >= 3:
            try:
                rgb = (
                    max(0, min(255, int(float(parts[0])))),
                    max(0, min(255, int(float(parts[1])))),
                    max(0, min(255, int(float(parts[2])))),
                )
                if any(rgb):
                    return rgb
            except ValueError:
                pass
    return default_channel_color(index)


def parse_float_meta(extra_metadata: Mapping[str, str] | None, *keys: str) -> float | None:
    if not extra_metadata:
        return None
    for key in keys:
        raw = extra_metadata.get(key)
        if raw is None:
            continue
        try:
            val = float(raw)
        except (TypeError, ValueError):
            continue
        if math.isfinite(val) and val > 0.0:
            return val
    return None


def make_thumbnail_from_array(
    arr: np.ndarray,
    max_dim: int = 512,
    brightfield: bool = True,
) -> TileData:
    """Create a PNG thumbnail scaled to fit max_dim, stretching single-channel intensity."""
    data = np.asarray(arr)
    if not brightfield and data.ndim == 2:
        flat = data.astype(np.float64)
        finite = flat[np.isfinite(flat)]
        if finite.size:
            lo = float(np.percentile(finite, 1.0))
            hi = float(np.percentile(finite, 99.8))
            if hi <= lo:
                hi = lo + 1.0
            scaled = np.clip((flat - lo) / (hi - lo), 0.0, 1.0)
            u8 = (scaled * 255.0).astype(np.uint8)
        else:
            u8 = np.zeros(data.shape, dtype=np.uint8)
        rgba = to_rgba_uint8(u8)
    else:
        rgba = to_rgba_uint8(data)

    img = Image.fromarray(rgba, mode="RGBA")
    if max(img.width, img.height) > max_dim:
        img.thumbnail((max_dim, max_dim), Image.Resampling.BILINEAR)
    return make_png_tile(np.asarray(img))
