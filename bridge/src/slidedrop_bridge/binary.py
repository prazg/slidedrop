from __future__ import annotations

import math
import struct
from dataclasses import dataclass

import numpy as np

MAGIC_SDTR = b"SDTR"
MAGIC_SDBD = b"SDBD"
MAGIC_SDSP = b"SDSP"

WIRE_VERSION = 1

SDTR_FLAG_SUBSAMPLED = 1 << 0
SDBD_FLAG_TRUNCATED = 1 << 0
SDSP_FLAG_SUBSAMPLED = 1 << 0
SDSP_FLAG_SQUARE_BIN = 1 << 1

_SDTR_HEADER = struct.Struct("<4sHHII")  # 16 bytes
_SDBD_HEADER = struct.Struct("<4sHHII")  # 16 bytes
_SDSP_HEADER = struct.Struct("<4sHHIIf")  # 20 bytes

_U32_MAX = 0xFFFFFFFF

_DTYPE_F4 = np.dtype("<f4")
_DTYPE_U2 = np.dtype("<u2")
_DTYPE_U4 = np.dtype("<u4")
_DTYPE_U1 = np.dtype("u1")


@dataclass(frozen=True)
class UnpackedTranscripts:
    returned_count: int
    total_in_viewport: int
    subsampled: bool
    x: np.ndarray
    y: np.ndarray
    gene_idx: np.ndarray


@dataclass(frozen=True)
class UnpackedBoundaries:
    polygon_count: int
    vertex_count: int
    truncated: bool
    offsets: np.ndarray
    xy: np.ndarray


@dataclass(frozen=True)
class UnpackedSpots:
    returned_count: int
    total_in_viewport: int
    subsampled: bool
    is_square_bin: bool
    spot_radius_px: float
    x: np.ndarray
    y: np.ndarray
    in_tissue: np.ndarray


def _require_u32_count(value: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, np.integer)):
        raise ValueError(f"{name} must be an integer")
    int_val = int(value)
    if int_val < 0 or int_val > _U32_MAX:
        raise ValueError(f"{name} out of uint32 range: {int_val}")
    return int_val


def _require_1d_array(arr: np.ndarray, expected_dtype: np.dtype, name: str) -> np.ndarray:
    if not isinstance(arr, np.ndarray):
        raise ValueError(f"{name} must be a numpy.ndarray with dtype {expected_dtype}")
    if arr.ndim != 1:
        raise ValueError(f"{name} must be 1D, got shape {arr.shape}")
    if arr.dtype != expected_dtype:
        raise ValueError(f"{name} must have dtype {expected_dtype}, got {arr.dtype}")
    return np.ascontiguousarray(arr)


def pack_transcripts(
    x: np.ndarray,
    y: np.ndarray,
    gene_idx: np.ndarray,
    total_in_viewport: int,
    subsampled: bool = False,
) -> bytes:
    x_arr = _require_1d_array(x, _DTYPE_F4, "x")
    y_arr = _require_1d_array(y, _DTYPE_F4, "y")
    gene_arr = _require_1d_array(gene_idx, _DTYPE_U2, "gene_idx")

    n = x_arr.shape[0]
    if y_arr.shape[0] != n or gene_arr.shape[0] != n:
        raise ValueError("x, y, and gene_idx must have the same length")
    if n > _U32_MAX:
        raise ValueError(f"returned count exceeds uint32 range: {n}")

    total = _require_u32_count(total_in_viewport, "total_in_viewport")
    if total < n:
        raise ValueError(f"total_in_viewport ({total}) cannot be less than returned count ({n})")

    flags = SDTR_FLAG_SUBSAMPLED if subsampled else 0
    header = _SDTR_HEADER.pack(MAGIC_SDTR, WIRE_VERSION, flags, n, total)
    return header + x_arr.tobytes() + y_arr.tobytes() + gene_arr.tobytes()


def unpack_transcripts(buf: bytes | bytearray | memoryview) -> UnpackedTranscripts:
    raw = memoryview(buf)
    if len(raw) < _SDTR_HEADER.size:
        raise ValueError("SDTR buffer shorter than header")

    magic, version, flags, returned, total = _SDTR_HEADER.unpack_from(raw, 0)
    if magic != MAGIC_SDTR:
        raise ValueError(f"Invalid SDTR magic: {magic!r}")
    if version != WIRE_VERSION:
        raise ValueError(f"Unsupported SDTR version: {version}")
    if total < returned:
        raise ValueError("SDTR total_in_viewport cannot be less than returned_count")

    expected_size = _SDTR_HEADER.size + returned * (4 + 4 + 2)
    if len(raw) != expected_size:
        raise ValueError(f"Invalid SDTR payload size: expected {expected_size}, got {len(raw)}")

    off = _SDTR_HEADER.size
    x = np.frombuffer(raw, dtype=_DTYPE_F4, count=returned, offset=off).copy()
    off += returned * 4
    y = np.frombuffer(raw, dtype=_DTYPE_F4, count=returned, offset=off).copy()
    off += returned * 4
    gene_idx = np.frombuffer(raw, dtype=_DTYPE_U2, count=returned, offset=off).copy()

    return UnpackedTranscripts(
        returned_count=returned,
        total_in_viewport=total,
        subsampled=bool(flags & SDTR_FLAG_SUBSAMPLED),
        x=x,
        y=y,
        gene_idx=gene_idx,
    )


def pack_boundaries(
    offsets: np.ndarray,
    xy: np.ndarray,
    truncated: bool = False,
) -> bytes:
    offsets_arr = _require_1d_array(offsets, _DTYPE_U4, "offsets")
    xy_arr = _require_1d_array(xy, _DTYPE_F4, "xy")

    if offsets_arr.shape[0] < 1:
        raise ValueError("offsets must have at least 1 element (starting with 0)")
    if int(offsets_arr[0]) != 0:
        raise ValueError(f"offsets[0] must be 0, got {int(offsets_arr[0])}")
    if offsets_arr.shape[0] > 1 and not bool(np.all(offsets_arr[1:] >= offsets_arr[:-1])):
        raise ValueError("offsets must be monotonically non-decreasing")

    polygon_count = offsets_arr.shape[0] - 1
    vertex_count = int(offsets_arr[-1])
    if polygon_count > _U32_MAX or vertex_count > _U32_MAX:
        raise ValueError("polygon_count or vertex_count exceeds uint32 range")
    if xy_arr.shape[0] != vertex_count * 2:
        raise ValueError(
            f"xy length ({xy_arr.shape[0]}) must equal vertex_count * 2 ({vertex_count * 2})"
        )

    flags = SDBD_FLAG_TRUNCATED if truncated else 0
    header = _SDBD_HEADER.pack(MAGIC_SDBD, WIRE_VERSION, flags, polygon_count, vertex_count)
    return header + offsets_arr.tobytes() + xy_arr.tobytes()


def unpack_boundaries(buf: bytes | bytearray | memoryview) -> UnpackedBoundaries:
    raw = memoryview(buf)
    if len(raw) < _SDBD_HEADER.size:
        raise ValueError("SDBD buffer shorter than header")

    magic, version, flags, polygon_count, vertex_count = _SDBD_HEADER.unpack_from(raw, 0)
    if magic != MAGIC_SDBD:
        raise ValueError(f"Invalid SDBD magic: {magic!r}")
    if version != WIRE_VERSION:
        raise ValueError(f"Unsupported SDBD version: {version}")

    offsets_len = polygon_count + 1
    expected_size = _SDBD_HEADER.size + offsets_len * 4 + vertex_count * 2 * 4
    if len(raw) != expected_size:
        raise ValueError(f"Invalid SDBD payload size: expected {expected_size}, got {len(raw)}")

    off = _SDBD_HEADER.size
    offsets = np.frombuffer(raw, dtype=_DTYPE_U4, count=offsets_len, offset=off).copy()
    off += offsets_len * 4
    xy = np.frombuffer(raw, dtype=_DTYPE_F4, count=vertex_count * 2, offset=off).copy()

    if int(offsets[0]) != 0:
        raise ValueError("SDBD offsets[0] must be 0")
    if offsets_len > 1 and not bool(np.all(offsets[1:] >= offsets[:-1])):
        raise ValueError("SDBD offsets must be monotonically non-decreasing")
    if int(offsets[-1]) != vertex_count:
        raise ValueError("SDBD offsets[-1] must equal vertex_count")

    return UnpackedBoundaries(
        polygon_count=polygon_count,
        vertex_count=vertex_count,
        truncated=bool(flags & SDBD_FLAG_TRUNCATED),
        offsets=offsets,
        xy=xy,
    )


def pack_spots(
    x: np.ndarray,
    y: np.ndarray,
    in_tissue: np.ndarray,
    total_in_viewport: int,
    spot_radius_px: float,
    subsampled: bool = False,
    is_square_bin: bool = False,
) -> bytes:
    x_arr = _require_1d_array(x, _DTYPE_F4, "x")
    y_arr = _require_1d_array(y, _DTYPE_F4, "y")
    in_tissue_arr = _require_1d_array(in_tissue, _DTYPE_U1, "in_tissue")

    n = x_arr.shape[0]
    if y_arr.shape[0] != n or in_tissue_arr.shape[0] != n:
        raise ValueError("x, y, and in_tissue must have the same length")
    if n > _U32_MAX:
        raise ValueError(f"returned count exceeds uint32 range: {n}")

    total = _require_u32_count(total_in_viewport, "total_in_viewport")
    if total < n:
        raise ValueError(f"total_in_viewport ({total}) cannot be less than returned count ({n})")

    radius = float(spot_radius_px)
    if not math.isfinite(radius) or radius < 0.0:
        raise ValueError(f"spot_radius_px must be finite and non-negative, got {spot_radius_px}")

    flags = 0
    if subsampled:
        flags |= SDSP_FLAG_SUBSAMPLED
    if is_square_bin:
        flags |= SDSP_FLAG_SQUARE_BIN

    header = _SDSP_HEADER.pack(MAGIC_SDSP, WIRE_VERSION, flags, n, total, radius)
    return header + x_arr.tobytes() + y_arr.tobytes() + in_tissue_arr.tobytes()


def unpack_spots(buf: bytes | bytearray | memoryview) -> UnpackedSpots:
    raw = memoryview(buf)
    if len(raw) < _SDSP_HEADER.size:
        raise ValueError("SDSP buffer shorter than header")

    magic, version, flags, returned, total, radius = _SDSP_HEADER.unpack_from(raw, 0)
    if magic != MAGIC_SDSP:
        raise ValueError(f"Invalid SDSP magic: {magic!r}")
    if version != WIRE_VERSION:
        raise ValueError(f"Unsupported SDSP version: {version}")
    if total < returned:
        raise ValueError("SDSP total_in_viewport cannot be less than returned_count")
    if not math.isfinite(radius) or radius < 0.0:
        raise ValueError("SDSP spot_radius_px must be finite and non-negative")

    expected_size = _SDSP_HEADER.size + returned * (4 + 4 + 1)
    if len(raw) != expected_size:
        raise ValueError(f"Invalid SDSP payload size: expected {expected_size}, got {len(raw)}")

    off = _SDSP_HEADER.size
    x = np.frombuffer(raw, dtype=_DTYPE_F4, count=returned, offset=off).copy()
    off += returned * 4
    y = np.frombuffer(raw, dtype=_DTYPE_F4, count=returned, offset=off).copy()
    off += returned * 4
    in_tissue = np.frombuffer(raw, dtype=_DTYPE_U1, count=returned, offset=off).copy()

    return UnpackedSpots(
        returned_count=returned,
        total_in_viewport=total,
        subsampled=bool(flags & SDSP_FLAG_SUBSAMPLED),
        is_square_bin=bool(flags & SDSP_FLAG_SQUARE_BIN),
        spot_radius_px=float(radius),
        x=x,
        y=y,
        in_tissue=in_tissue,
    )
