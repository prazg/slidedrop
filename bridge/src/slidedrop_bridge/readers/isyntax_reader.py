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
    make_png_tile,
    make_pyramid_levels,
    make_thumbnail_from_array,
    parse_float_meta,
    tile_bounds,
)

INSTALL_HINT = "pip install pyisyntax"


def _load_backend() -> Any | None:
    try:
        import isyntax  # type: ignore[import-not-found]

        return isyntax
    except ImportError:
        return None


def is_available() -> bool:
    return _load_backend() is not None


def backend_name() -> str | None:
    return "pyisyntax" if is_available() else None


class IsyntaxReader:
    """Optional Philips iSyntax reader backed by pyisyntax (with injectable backend for tests)."""

    def __init__(
        self,
        path: Path | str,
        extra_metadata: Mapping[str, str] | None = None,
        backend: Any | None = None,
    ) -> None:
        self._path = Path(path)
        self._extra = dict(extra_metadata or {})
        self._lock = threading.Lock()
        self._closed = False

        mod = backend if backend is not None else _load_backend()
        if mod is None:
            raise ReaderUnavailableError("isyntax", INSTALL_HINT)

        if hasattr(mod, "ISyntax") and hasattr(mod.ISyntax, "open"):
            self._slide = mod.ISyntax.open(str(self._path))
        elif hasattr(mod, "open"):
            self._slide = mod.open(str(self._path))
        else:
            raise ValueError("Invalid pyisyntax backend: missing ISyntax.open")

        dims = [(int(w), int(h)) for w, h in getattr(self._slide, "level_dimensions")]
        downsamples = [float(d) for d in getattr(self._slide, "level_downsamples", [])] or None
        tw = int(getattr(self._slide, "tile_width", 256) or 256)
        th = int(getattr(self._slide, "tile_height", 256) or 256)
        self._levels = make_pyramid_levels(
            dims,
            tile_size=tw,
            tile_sizes=[(tw, th)] * len(dims),
            downsamples=downsamples,
        )
        width, height = dims[0]

        mpp_x = getattr(self._slide, "mpp_x", None)
        mpp_y = getattr(self._slide, "mpp_y", None)
        cal_source: str | None = None
        if mpp_x is not None or mpp_y is not None:
            mpp_x = float(mpp_x) if mpp_x is not None else None
            mpp_y = float(mpp_y) if mpp_y is not None else None
            cal_source = "isyntax"
        else:
            mpp_x = parse_float_meta(self._extra, "mppX", "mpp_x")
            mpp_y = parse_float_meta(self._extra, "mppY", "mpp_y")
            if mpp_x or mpp_y:
                cal_source = self._extra.get("calibrationSource")

        assoc: list[AssociatedImageModel] = []
        self._assoc_methods: dict[str, str] = {}
        for label, method_name in (("macro", "read_macro_image"), ("label", "read_label_image")):
            if callable(getattr(self._slide, method_name, None)):
                assoc.append(AssociatedImageModel(name=label))
                self._assoc_methods[label] = method_name

        self._metadata = SlideMetadataModel(
            name=self._path.name,
            format_label="iSyntax",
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
            associated_images=assoc,
            properties={},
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
        x0, y0, x1, y1 = tile_bounds(self._levels[level], col, row)
        w = x1 - x0
        h = y1 - y0
        with self._lock:
            arr = self._slide.read_region(x0, y0, w, h, level)
        return make_png_tile(np.asarray(arr))

    def read_thumbnail(self, max_dim: int = 512) -> TileData | None:
        macro = self.read_associated("macro")
        if macro is not None:
            return macro
        lvl = self._levels[-1]
        with self._lock:
            arr = self._slide.read_region(0, 0, lvl.width, lvl.height, lvl.level)
        return make_thumbnail_from_array(np.asarray(arr), max_dim=max_dim, brightfield=True)

    def read_associated(self, name: str) -> TileData | None:
        method_name = self._assoc_methods.get(name) or self._assoc_methods.get(name.lower())
        if not method_name:
            return None
        with self._lock:
            try:
                raw = getattr(self._slide, method_name)()
            except Exception:
                return None
        if raw is None:
            return None
        if isinstance(raw, (bytes, bytearray)):
            return TileData(
                width=0,
                height=0,
                channels=4,
                dtype="uint8",
                media_type="image/png",
                payload=bytes(raw),
            )
        return make_png_tile(np.asarray(raw))

    def sample_histogram(self, channel: int = 0, z: int = 0) -> ChannelHistogramModel:
        lvl = self._levels[-1]
        w = min(lvl.width, 512)
        h = min(lvl.height, 512)
        with self._lock:
            arr = np.asarray(self._slide.read_region(0, 0, w, h, lvl.level), dtype=np.float32)
        lum = 0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2] if arr.ndim == 3 else arr
        return compute_channel_histogram(lum)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        close_fn = getattr(self._slide, "close", None)
        if callable(close_fn):
            close_fn()
