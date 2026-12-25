from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path

import numpy as np
from PIL import Image

from slidedrop_bridge.models import (
    ChannelHistogramModel,
    ChannelMetadataModel,
    SlideMetadataModel,
    TileData,
)
from slidedrop_bridge.readers.base import (
    build_synthetic_pyramid_dims,
    compute_channel_histogram,
    make_png_tile,
    make_pyramid_levels,
    make_thumbnail_from_array,
    parse_float_meta,
    tile_bounds,
)

INSTALL_HINT = "pip install pillow"


def is_available() -> bool:
    try:
        import PIL.Image  # noqa: F401

        return True
    except ImportError:
        return False


def backend_name() -> str | None:
    return "pillow" if is_available() else None


class RasterNativeReader:
    """Pillow-backed reader for PNG, JPEG, and WebP images with in-memory pyramid levels."""

    def __init__(
        self,
        path: Path | str,
        extra_metadata: Mapping[str, str] | None = None,
        tile_size: int = 256,
    ) -> None:
        self._path = Path(path)
        self._extra = dict(extra_metadata or {})
        self._tile_size = max(64, int(tile_size))
        self._closed = False

        with Image.open(self._path) as im:
            base = im.convert("RGBA")
            self._width, self._height = base.size
            self._pyramid_images: list[Image.Image] = [base]

        dims = build_synthetic_pyramid_dims(self._width, self._height, min_dim=512)
        for w, h in dims[1:]:
            prev = self._pyramid_images[-1]
            self._pyramid_images.append(prev.resize((w, h), Image.Resampling.BILINEAR))

        self._levels = make_pyramid_levels(dims, tile_size=self._tile_size)
        mpp_x = parse_float_meta(self._extra, "mppX", "mpp_x")
        mpp_y = parse_float_meta(self._extra, "mppY", "mpp_y")
        cal_source = self._extra.get("calibrationSource") if (mpp_x or mpp_y) else None
        fmt = self._path.suffix.lstrip(".").upper() or "RASTER"

        self._metadata = SlideMetadataModel(
            name=self._path.name,
            format_label=fmt,
            width=self._width,
            height=self._height,
            levels=self._levels,
            render_mode="brightfield",
            dtype="uint8",
            channels=[ChannelMetadataModel(index=0, name="RGB", default_color=(255, 255, 255))],
            size_z=1,
            size_t=1,
            mpp_x=mpp_x,
            mpp_y=mpp_y,
            calibration_source=cal_source,
            associated_images=[],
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
        crop = self._pyramid_images[level].crop((x0, y0, x1, y1))
        return make_png_tile(np.asarray(crop))

    def read_thumbnail(self, max_dim: int = 512) -> TileData | None:
        arr = np.asarray(self._pyramid_images[-1])
        return make_thumbnail_from_array(arr, max_dim=max_dim, brightfield=True)

    def read_associated(self, name: str) -> TileData | None:
        return None

    def sample_histogram(self, channel: int = 0, z: int = 0) -> ChannelHistogramModel:
        arr = np.asarray(self._pyramid_images[-1], dtype=np.float32)
        lum = 0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]
        return compute_channel_histogram(lum)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for img in self._pyramid_images:
            img.close()
        self._pyramid_images.clear()
