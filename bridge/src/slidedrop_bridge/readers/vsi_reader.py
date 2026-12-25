from __future__ import annotations

import threading
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import numpy as np

from slidedrop_bridge.models import (
    AssociatedImageModel,
    ChannelHistogramModel,
    ChannelMetadataModel,
    SlideMetadataModel,
    TileData,
)
from slidedrop_bridge.readers.base import (
    ReaderUnavailableError,
    build_synthetic_pyramid_dims,
    compute_channel_histogram,
    default_channel_color,
    encode_raw_tile,
    is_associated_scene_name,
    make_png_tile,
    make_pyramid_levels,
    make_thumbnail_from_array,
    normalize_dtype_label,
    parse_float_meta,
    tile_bounds,
)

INSTALL_HINT = "pip install slideio"


def _load_backend() -> Any | None:
    try:
        import slideio  # type: ignore[import-not-found]

        return slideio
    except ImportError:
        return None


def is_available() -> bool:
    return _load_backend() is not None


def backend_name() -> str | None:
    return "slideio" if is_available() else None


def _resolution_to_mpp(res: tuple[float, float] | None) -> tuple[float | None, float | None]:
    if not res or len(res) < 2:
        return None, None
    rx, ry = float(res[0]), float(res[1])
    if rx <= 0.0 and ry <= 0.0:
        return None, None
    # slideio reports resolution in meters per pixel.
    mpp_x = rx * 1_000_000.0 if 0.0 < rx < 1e-3 else (rx if rx > 0.0 else None)
    mpp_y = ry * 1_000_000.0 if 0.0 < ry < 1e-3 else (ry if ry > 0.0 else None)
    return mpp_x, mpp_y


def list_vsi_scenes(path: Path | str, backend: Any | None = None) -> list[tuple[int, str]]:
    """Return tissue scene (index, name) pairs from a VSI slide, excluding macro/label/overview."""
    mod = backend if backend is not None else _load_backend()
    if mod is None:
        raise ReaderUnavailableError("vsi", INSTALL_HINT)

    slide = mod.open_slide(str(path), "VSI")
    try:
        all_scenes: list[tuple[int, str]] = []
        for idx in range(int(slide.num_scenes)):
            scene = slide.get_scene(idx)
            name = str(getattr(scene, "name", "") or f"Scene {idx}")
            all_scenes.append((idx, name))
        tissue = [(idx, name) for idx, name in all_scenes if not is_associated_scene_name(name)]
        return tissue if tissue else all_scenes
    finally:
        close_fn = getattr(slide, "close", None)
        if callable(close_fn):
            close_fn()


class VsiReader:
    """Optional Olympus VSI reader backed by slideio (with injectable backend for unit tests)."""

    def __init__(
        self,
        path: Path | str,
        scene_index: int = 0,
        extra_metadata: Mapping[str, str] | None = None,
        backend: Any | None = None,
        tile_size: int = 256,
    ) -> None:
        self._path = Path(path)
        self._scene_index = int(scene_index)
        self._extra = dict(extra_metadata or {})
        self._lock = threading.Lock()
        self._closed = False

        mod = backend if backend is not None else _load_backend()
        if mod is None:
            raise ReaderUnavailableError("vsi", INSTALL_HINT)

        self._slide = mod.open_slide(str(self._path), "VSI")
        self._scene = self._slide.get_scene(self._scene_index)

        _, _, w, h = self._scene.rect
        self._width = int(w)
        self._height = int(h)
        dims = build_synthetic_pyramid_dims(self._width, self._height, min_dim=512)
        self._levels = make_pyramid_levels(dims, tile_size=tile_size)

        num_channels = int(getattr(self._scene, "num_channels", 3) or 3)
        raw_dtype = np.uint8
        try:
            raw_dtype = np.dtype(self._scene.get_channel_data_type(0))
        except Exception:
            pass
        self._dtype_label = normalize_dtype_label(raw_dtype)
        self._is_brightfield = num_channels == 3 and self._dtype_label == "uint8"

        if self._is_brightfield:
            channels = [ChannelMetadataModel(index=0, name="Brightfield", default_color=(255, 255, 255))]
        else:
            channels = []
            for c in range(num_channels):
                try:
                    cname = str(self._scene.get_channel_name(c) or f"Channel {c}")
                except Exception:
                    cname = f"Channel {c}"
                channels.append(
                    ChannelMetadataModel(
                        index=c,
                        name=cname,
                        default_color=default_channel_color(c),
                    )
                )

        mpp_x: float | None = None
        mpp_y: float | None = None
        cal_source: str | None = None
        try:
            mpp_x, mpp_y = _resolution_to_mpp(self._scene.get_resolution())
            if mpp_x is not None or mpp_y is not None:
                cal_source = "slideio"
        except Exception:
            pass
        if mpp_x is None and mpp_y is None:
            mpp_x = parse_float_meta(self._extra, "mppX", "mpp_x")
            mpp_y = parse_float_meta(self._extra, "mppY", "mpp_y")
            if mpp_x or mpp_y:
                cal_source = self._extra.get("calibrationSource")

        self._assoc_scene_indices: dict[str, int] = {}
        assoc_models: list[AssociatedImageModel] = []
        for idx in range(int(getattr(self._slide, "num_scenes", 0))):
            if idx == self._scene_index:
                continue
            other = self._slide.get_scene(idx)
            oname = str(getattr(other, "name", "") or f"Scene {idx}")
            if is_associated_scene_name(oname):
                _, _, ow, oh = other.rect
                self._assoc_scene_indices[oname] = idx
                self._assoc_scene_indices[oname.lower()] = idx
                assoc_models.append(AssociatedImageModel(name=oname, width=int(ow), height=int(oh)))

        self._metadata = SlideMetadataModel(
            name=self._path.name,
            format_label="VSI",
            width=self._width,
            height=self._height,
            levels=self._levels,
            render_mode="brightfield" if self._is_brightfield else "fluorescence",
            dtype=self._dtype_label,
            channels=channels,
            size_z=1,
            size_t=1,
            mpp_x=mpp_x,
            mpp_y=mpp_y,
            calibration_source=cal_source,
            associated_images=assoc_models,
            properties={"sceneIndex": str(self._scene_index)},
        )

    def metadata(self) -> SlideMetadataModel:
        return self._metadata

    def read_tile(
        self,
        level: int,
        col: int,
        row: int,
        channel: int = 0,
        z: int = 0,
        t: int = 0,
    ) -> TileData:
        if level < 0 or level >= len(self._levels):
            raise IndexError(f"Level {level} out of range (0..{len(self._levels) - 1})")
        lvl = self._levels[level]
        x0, y0, x1, y1 = tile_bounds(lvl, col, row)
        out_w = x1 - x0
        out_h = y1 - y0
        l0_x = round(x0 * lvl.downsample)
        l0_y = round(y0 * lvl.downsample)
        l0_w = max(1, min(self._width - l0_x, round(out_w * lvl.downsample)))
        l0_h = max(1, min(self._height - l0_y, round(out_h * lvl.downsample)))

        with self._lock:
            if self._is_brightfield:
                arr = np.asarray(self._scene.read_block(rect=(l0_x, l0_y, l0_w, l0_h), size=(out_w, out_h)))
                return make_png_tile(arr)
            arr = np.asarray(
                self._scene.read_block(
                    rect=(l0_x, l0_y, l0_w, l0_h),
                    size=(out_w, out_h),
                    channel_indices=[channel],
                )
            )
        if arr.ndim == 3 and arr.shape[2] == 1:
            arr = arr[..., 0]
        return encode_raw_tile(arr)

    def read_thumbnail(self, max_dim: int = 512) -> TileData | None:
        scale = min(1.0, max_dim / max(1, max(self._width, self._height)))
        tw = max(1, int(round(self._width * scale)))
        th = max(1, int(round(self._height * scale)))
        with self._lock:
            if self._is_brightfield:
                arr = np.asarray(self._scene.read_block(rect=(0, 0, self._width, self._height), size=(tw, th)))
            else:
                arr = np.asarray(
                    self._scene.read_block(
                        rect=(0, 0, self._width, self._height),
                        size=(tw, th),
                        channel_indices=[0],
                    )
                )
        if arr.ndim == 3 and arr.shape[2] == 1:
            arr = arr[..., 0]
        return make_thumbnail_from_array(arr, max_dim=max_dim, brightfield=self._is_brightfield)

    def read_associated(self, name: str) -> TileData | None:
        idx = self._assoc_scene_indices.get(name)
        if idx is None:
            idx = self._assoc_scene_indices.get(name.lower())
        if idx is None:
            return None
        with self._lock:
            other = self._slide.get_scene(idx)
            _, _, ow, oh = other.rect
            arr = np.asarray(other.read_block(rect=(0, 0, int(ow), int(oh)), size=(int(ow), int(oh))))
        return make_png_tile(arr)

    def sample_histogram(self, channel: int = 0, z: int = 0) -> ChannelHistogramModel:
        scale = min(1.0, 512.0 / max(1, max(self._width, self._height)))
        tw = max(1, int(round(self._width * scale)))
        th = max(1, int(round(self._height * scale)))
        with self._lock:
            if self._is_brightfield:
                arr = np.asarray(
                    self._scene.read_block(rect=(0, 0, self._width, self._height), size=(tw, th)),
                    dtype=np.float32,
                )
                sample = (
                    0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]
                    if arr.ndim == 3
                    else arr
                )
            else:
                sample = np.asarray(
                    self._scene.read_block(
                        rect=(0, 0, self._width, self._height),
                        size=(tw, th),
                        channel_indices=[channel],
                    )
                )
        return compute_channel_histogram(sample)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        close_fn = getattr(self._slide, "close", None)
        if callable(close_fn):
            close_fn()
