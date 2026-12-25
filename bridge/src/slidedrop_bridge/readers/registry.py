from __future__ import annotations

import importlib

from slidedrop_bridge.models import BridgeReaderCapability, BridgeSlideReader, DiscoveredDataset
from slidedrop_bridge.readers import (
    czi_reader,
    isyntax_reader,
    openslide_reader,
    raster_reader,
    tiff_reader,
    vsi_reader,
)
from slidedrop_bridge.readers.base import ReaderUnavailableError
from slidedrop_bridge.security import PathAllowlist


def _probe_duckdb() -> BridgeReaderCapability:
    try:
        importlib.import_module("duckdb")
        return BridgeReaderCapability(available=True, backend="duckdb", install_hint=None)
    except ImportError:
        return BridgeReaderCapability(
            available=False, backend=None, install_hint="pip install duckdb"
        )


def probe_reader_capabilities() -> dict[str, BridgeReaderCapability]:
    """Probe availability of every bridge slide/spatial reader backend."""
    modules = (
        ("czi", czi_reader),
        ("isyntax", isyntax_reader),
        ("vsi", vsi_reader),
        ("openslide", openslide_reader),
        ("tifffile", tiff_reader),
        ("raster", raster_reader),
    )
    caps: dict[str, BridgeReaderCapability] = {}
    for key, mod in modules:
        avail = bool(mod.is_available())
        backend = mod.backend_name() if avail else None
        hint = None if avail else mod.INSTALL_HINT
        caps[key] = BridgeReaderCapability(available=avail, backend=backend, install_hint=hint)
    caps["duckdb"] = _probe_duckdb()
    return caps


def open_slide_reader(
    dataset: DiscoveredDataset,
    allowlist: PathAllowlist | None = None,
) -> BridgeSlideReader:
    """Validate allowlist permissions and instantiate the matching native slide reader."""
    if allowlist is not None:
        allowlist.assert_allowed(dataset.primary_path)
        for file_path in dataset.files:
            allowlist.assert_allowed(file_path)

    if not dataset.reader_available:
        hint = dataset.install_hint or f"Install optional backend for '{dataset.reader_key}'"
        raise ReaderUnavailableError(dataset.reader_key, hint)

    key = dataset.reader_key
    extra = dataset.extra_metadata
    if key == "tifffile":
        if dataset.kind == "xenium-morphology-focus" or len(dataset.files) > 1:
            return tiff_reader.XeniumFocusTiffReader(dataset.files, extra_metadata=extra)
        return tiff_reader.TiffNativeReader(dataset.primary_path, extra_metadata=extra)
    if key == "raster":
        return raster_reader.RasterNativeReader(dataset.primary_path, extra_metadata=extra)
    if key == "czi":
        return czi_reader.CziReader(
            dataset.primary_path, scene_index=dataset.scene_index or 0, extra_metadata=extra
        )
    if key == "isyntax":
        return isyntax_reader.IsyntaxReader(dataset.primary_path, extra_metadata=extra)
    if key == "vsi":
        return vsi_reader.VsiReader(
            dataset.primary_path, scene_index=dataset.scene_index or 0, extra_metadata=extra
        )
    if key == "openslide":
        return openslide_reader.OpenSlideNativeReader(dataset.primary_path, extra_metadata=extra)
    raise ValueError(f"Unknown reader key: {key}")
