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
    compute_channel_histogram,
    encode_rgba_png,
    make_png_tile,
    make_pyramid_levels,
    parse_float_meta,
    tile_bounds,
)

INSTALL_HINT = "pip install openslide-python openslide-bin"


def _load_backend() -> Any | None:
    try:
        import openslide_bin  # noqa: F401  # type: ignore[import-not-found]
    except ImportError:
        pass
    try:
        import openslide  # type: ignore[import-not-found]

        return openslide
    except (ImportError, OSError):
        return None


def is_available() -> bool:
    return _load_backend() is not None


def backend_name() -> str | None:
    return "openslide" if is_available() else None


class OpenSlideNativeReader:
    """Optional OpenSlide reader supporting .svs, .ndpi, .mrxs, .scn, .bif, .vms/.vmu, and .dcm."""

    def __init__(
        self,
        path: Path | str,
        extra_metadata: Mapping[str, str] | None = None,
        backend: Any | None = None,
        tile_size: int = 256,
    ) -> None:
        self._path = Path(path)
        self._extra = dict(extra_metadata or {})
        self._lock = threading.Lock()
        self._closed = False

        mod = backend if backend is not None else _load_backend()
        if mod is None:
            raise ReaderUnavailableError("openslide", INSTALL_HINT)

        self._slide = mod.OpenSlide(str(self._path))
        level_dims = [(int(w), int(h)) for w, h in self._slide.level_dimensions]
        downsamples = [float(d) for d in self._slide.level_downsamples]
        self._levels = make_pyramid_levels(
            level_dims,
            tile_size=tile_size,
            downsamples=downsamples,
        )
        width, height = level_dims[0]

        props = {str(k): str(v) for k, v in dict(self._slide.properties).items()}
        mpp_x = _parse_pos_float(props.get("openslide.mpp-x"))
        mpp_y = _parse_pos_float(props.get("openslide.mpp-y"))
        cal_source: str | None = None
        if mpp_x is not None or mpp_y is not None:
            cal_source = "openslide"
        else:
            mpp_x = parse_float_meta(self._extra, "mppX", "mpp_x")
            mpp_y = parse_float_meta(self._extra, "mppY", "mpp_y")
            if mpp_x or mpp_y:
                cal_source = self._extra.get("calibrationSource")

        assoc_models: list[AssociatedImageModel] = []
        assoc_map = getattr(self._slide, "associated_images", {}) or {}
        for name in assoc_map.keys():
            try:
                img = assoc_map[name]
                aw, ah = img.size
            except Exception:
                aw, ah = None, None
            assoc_models.append(AssociatedImageModel(name=str(name), width=aw, height=ah))

        fmt = self._path.suffix.lstrip(".").upper() or "WSI"
        if fmt == "DCM":
            fmt = "DICOM WSI"

        self._metadata = SlideMetadataModel(
            name=self._path.name,
            format_label=fmt,
            width=width,
            height=height,
            levels=self._levels,
            render_mode="brightfield",
            dtype="uint8",
            channels=[ChannelMetadataModel(index=0, name="Brightfield", default_color=(255, 255, 255))],
            size_z=1,
            size_t=1,
            mpp_x=mpp_x,
            mpp_y=mpp_y,
            calibration_source=cal_source,
            associated_images=assoc_models,
            properties=props,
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
        w = x1 - x0
        h = y1 - y0
        # OpenSlide read_region always expects level-0 pixel coordinates.
        loc_x = round(col * lvl.tile_width * lvl.downsample)
        loc_y = round(row * lvl.tile_height * lvl.downsample)
        with self._lock:
            img = self._slide.read_region((loc_x, loc_y), level, (w, h))
        rgba = np.asarray(img.convert("RGBA"))
        return TileData(
            width=w,
            height=h,
            channels=4,
            dtype="uint8",
            media_type="image/png",
            payload=encode_rgba_png(rgba),
        )

    def read_thumbnail(self, max_dim: int = 512) -> TileData | None:
        with self._lock:
            img = self._slide.get_thumbnail((max_dim, max_dim))
        return make_png_tile(np.asarray(img.convert("RGBA")))

    def read_associated(self, name: str) -> TileData | None:
        assoc_map = getattr(self._slide, "associated_images", {}) or {}
        if name not in assoc_map:
            return None
        with self._lock:
            img = assoc_map[name]
        return make_png_tile(np.asarray(img.convert("RGBA")))

    def sample_histogram(self, channel: int = 0, z: int = 0) -> ChannelHistogramModel:
        with self._lock:
            img = self._slide.get_thumbnail((512, 512))
        arr = np.asarray(img.convert("RGB"), dtype=np.float32)
        lum = 0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]
        return compute_channel_histogram(lum)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        close_fn = getattr(self._slide, "close", None)
        if callable(close_fn):
            close_fn()


def _parse_pos_float(raw: str | None) -> float | None:
    if not raw:
        return None
    try:
        val = float(raw)
    except ValueError:
        return None
    return val if val > 0.0 else None
