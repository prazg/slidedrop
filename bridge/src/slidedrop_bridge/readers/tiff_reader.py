from __future__ import annotations

import math
import re
import threading
import xml.etree.ElementTree as ET
from collections import OrderedDict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import tifffile

from slidedrop_bridge.models import (
    AssociatedImageModel,
    ChannelHistogramModel,
    ChannelMetadataModel,
    PyramidLevelModel,
    SlideMetadataModel,
    TileData,
)
from slidedrop_bridge.readers.base import (
    compute_channel_histogram,
    convert_length_to_um,
    default_channel_color,
    encode_raw_tile,
    make_png_tile,
    make_pyramid_levels,
    make_thumbnail_from_array,
    normalize_dtype_label,
    parse_float_meta,
    parse_hex_or_rgb_color,
    parse_ome_color,
    tile_bounds,
)

INSTALL_HINT = "pip install tifffile"

_APERIO_MPP_RE = re.compile(r"MPP\s*=\s*([0-9]+(?:\.[0-9]+)?)", re.IGNORECASE)
_APERIO_KV_RE = re.compile(r"\|([^|=]+)=([^|]+)")
_ASSOC_DESC_KEYWORDS = ("label", "macro", "thumbnail", "overview")
_NUMERIC_INDEX_RE = re.compile(r"(\d+)(?=\.ome\.tif{1,2}$|\.tif{1,2}$)", re.IGNORECASE)


def is_available() -> bool:
    try:
        import tifffile as _tf  # noqa: F401

        return True
    except ImportError:
        return False


def backend_name() -> str | None:
    return "tifffile" if is_available() else None


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _parse_qpi_xml(desc: str) -> dict[str, Any]:
    out: dict[str, Any] = {
        "image_type": None,
        "name": None,
        "color": None,
        "mpp_x": None,
        "mpp_y": None,
    }
    try:
        root = ET.fromstring(desc)
    except ET.ParseError:
        return out

    for elem in root.iter():
        tag = _local_tag(elem.tag)
        text = (elem.text or "").strip()
        if tag == "ImageType" and text:
            out["image_type"] = text
        elif tag == "Biomarker" and text:
            out["name"] = text
        elif tag == "Name" and text and not out["name"]:
            out["name"] = text
        elif tag == "Color" and text and not out["color"]:
            out["color"] = text
        elif tag == "PixelSize":
            unit = elem.attrib.get("Unit") or elem.attrib.get("unit") or "µm"
            for child in elem:
                ctag = _local_tag(child.tag)
                ctext = (child.text or "").strip()
                if not ctext:
                    continue
                try:
                    val = float(ctext)
                except ValueError:
                    continue
                cunit = child.attrib.get("Unit") or child.attrib.get("unit") or unit
                um = convert_length_to_um(val, cunit)
                if ctag == "X" and out["mpp_x"] is None:
                    out["mpp_x"] = um
                elif ctag == "Y" and out["mpp_y"] is None:
                    out["mpp_y"] = um
        elif tag == "Resolution" and out["mpp_x"] is None and out["mpp_y"] is None:
            # Handle either <Resolution>0.5</Resolution> (um) or <Resolution><X>...</X><Y>...</Y></Resolution>
            if text:
                try:
                    val = float(text)
                    unit = elem.attrib.get("Unit") or elem.attrib.get("unit") or "µm"
                    if "pixel" in unit.lower() and "/cm" in unit.lower() and val > 0:
                        um = 10_000.0 / val
                    elif "pixel" in unit.lower() and "/mm" in unit.lower() and val > 0:
                        um = 1_000.0 / val
                    else:
                        um = convert_length_to_um(val, unit)
                    out["mpp_x"] = um
                    out["mpp_y"] = um
                except ValueError:
                    pass
    return out


def _parse_ome_xml(ome_xml: str) -> dict[str, Any]:
    out: dict[str, Any] = {
        "size_x": None,
        "size_y": None,
        "size_c": 1,
        "size_z": 1,
        "size_t": 1,
        "mpp_x": None,
        "mpp_y": None,
        "channels": [],
    }
    try:
        root = ET.fromstring(ome_xml)
    except ET.ParseError:
        return out

    pixels_elem = None
    for elem in root.iter():
        if _local_tag(elem.tag) == "Pixels":
            pixels_elem = elem
            break
    if pixels_elem is None:
        return out

    for key, attr in (
        ("size_x", "SizeX"),
        ("size_y", "SizeY"),
        ("size_c", "SizeC"),
        ("size_z", "SizeZ"),
        ("size_t", "SizeT"),
    ):
        raw = pixels_elem.attrib.get(attr)
        if raw is not None:
            try:
                out[key] = max(1, int(raw))
            except ValueError:
                pass

    px_raw = pixels_elem.attrib.get("PhysicalSizeX")
    py_raw = pixels_elem.attrib.get("PhysicalSizeY")
    if px_raw is not None:
        try:
            out["mpp_x"] = convert_length_to_um(
                float(px_raw), pixels_elem.attrib.get("PhysicalSizeXUnit", "µm")
            )
        except ValueError:
            pass
    if py_raw is not None:
        try:
            out["mpp_y"] = convert_length_to_um(
                float(py_raw), pixels_elem.attrib.get("PhysicalSizeYUnit", "µm")
            )
        except ValueError:
            pass

    for child in pixels_elem:
        if _local_tag(child.tag) != "Channel":
            continue
        idx = len(out["channels"])
        cname = child.attrib.get("Name") or f"Channel {idx}"
        color = parse_ome_color(child.attrib.get("Color"), idx)
        wl_raw = child.attrib.get("EmissionWavelength")
        wl: float | None = None
        if wl_raw is not None:
            try:
                wl_val = float(wl_raw)
                if math.isfinite(wl_val) and wl_val > 0.0:
                    wl = wl_val
            except ValueError:
                pass
        out["channels"].append(
            ChannelMetadataModel(
                index=idx,
                name=cname,
                default_color=color,
                wavelength_nm=wl,
            )
        )
    return out


def _tiff_tag_resolution_mpp(page: tifffile.TiffPage) -> tuple[float | None, float | None]:
    tags = page.tags
    if "XResolution" not in tags and "YResolution" not in tags:
        return None, None
    unit_tag = tags.get("ResolutionUnit")
    unit_val = int(unit_tag.value) if unit_tag is not None else 2
    if unit_val == 3:
        um_per_unit = 10_000.0  # cm -> um
    elif unit_val == 2:
        um_per_unit = 25_400.0  # inch -> um
    else:
        return None, None

    def _ratio_to_mpp(name: str) -> float | None:
        t = tags.get(name)
        if t is None:
            return None
        v = t.value
        if isinstance(v, tuple) and len(v) == 2 and v[1] > 0 and v[0] > 0:
            return um_per_unit / (v[0] / v[1])
        if isinstance(v, (int, float)) and v > 0:
            return um_per_unit / float(v)
        return None

    return _ratio_to_mpp("XResolution"), _ratio_to_mpp("YResolution")


def _keyframe(page: Any) -> Any:
    return getattr(page, "keyframe", None) or page


def _extract_page_hw(page: Any) -> tuple[int, int, int]:
    """Return (width, height, samples_per_pixel) for a TIFF page or TiffFrame."""
    kf = _keyframe(page)
    return int(kf.imagewidth), int(kf.imagelength), int(kf.samplesperpixel)


def _is_associated_page(page: tifffile.TiffPage, is_qptiff: bool) -> str | None:
    desc = page.description or ""
    if is_qptiff and "PerkinElmer-QPI-ImageDescription" in desc:
        parsed = _parse_qpi_xml(desc)
        img_type = parsed.get("image_type")
        if img_type and img_type.strip().lower() in _ASSOC_DESC_KEYWORDS:
            return str(img_type).strip().lower()
        return None
    lower = desc.lower()
    if "aperio" in lower:
        # First Aperio page is the full-res image, not associated.
        return None
    for kw in _ASSOC_DESC_KEYWORDS:
        if re.search(rf"\b{kw}\b", lower):
            return kw
    return None


@dataclass
class _LevelSource:
    width: int
    height: int
    pages: list[tifffile.TiffPage]
    # Maps (t, z, c) -> (page_list_index, optional_slice_index_if_3d_page)
    plane_map: dict[tuple[int, int, int], tuple[int, int | None]]
    tile_w: int
    tile_h: int


def _choose_tile_size(page: Any) -> tuple[int, int]:
    kf = _keyframe(page)
    if getattr(kf, "is_tiled", False):
        tw = int(kf.tilewidth)
        th = int(kf.tilelength)
        if 64 <= tw <= 1024 and 64 <= th <= 1024:
            return tw, th
    return 256, 256


def _extract_axes_shape(level_obj: Any) -> tuple[str, tuple[int, ...]]:
    return str(getattr(level_obj, "axes", "")), tuple(int(s) for s in level_obj.shape)


def _plane_dims_from_axes(axes: str, shape: tuple[int, ...]) -> tuple[int, int, int, int, int]:
    """Return (size_t, size_z, size_c, height, width) from axes + shape."""
    size_t = size_z = size_c = 1
    height = width = 1
    for ax, dim in zip(axes, shape):
        if ax == "T":
            size_t = dim
        elif ax == "Z":
            size_z = dim
        elif ax in {"C", "I", "Q"}:
            size_c = dim
        elif ax == "Y":
            height = dim
        elif ax == "X":
            width = dim
    return size_t, size_z, size_c, height, width


def _build_plane_map_for_pages(
    pages: list[tifffile.TiffPage],
    axes: str,
    shape: tuple[int, ...],
) -> tuple[int, int, int, int, int, dict[tuple[int, int, int], tuple[int, int | None]]]:
    st, sz, sc, h, w = _plane_dims_from_axes(axes, shape)
    # Build ordered list of outer (T, Z, C) axes excluding Y, X, S.
    outer = [(ax, dim) for ax, dim in zip(axes, shape) if ax in {"T", "Z", "C", "I", "Q"}]
    total_planes = 1
    for _, dim in outer:
        total_planes *= dim

    plane_map: dict[tuple[int, int, int], tuple[int, int | None]] = {}
    if len(pages) == total_planes:
        for flat_idx in range(total_planes):
            rem = flat_idx
            coords = {"T": 0, "Z": 0, "C": 0}
            for ax, dim in reversed(outer):
                val = rem % dim
                rem //= dim
                coords["C" if ax in {"I", "Q"} else ax] = val
            plane_map[(coords["T"], coords["Z"], coords["C"])] = (flat_idx, None)
    elif len(pages) == 1 and total_planes > 1:
        for flat_idx in range(total_planes):
            rem = flat_idx
            coords = {"T": 0, "Z": 0, "C": 0}
            for ax, dim in reversed(outer):
                val = rem % dim
                rem //= dim
                coords["C" if ax in {"I", "Q"} else ax] = val
            plane_map[(coords["T"], coords["Z"], coords["C"])] = (0, flat_idx)
    else:
        # Fallback: treat each page as a channel index
        sc = max(1, len(pages))
        for idx in range(len(pages)):
            plane_map[(0, 0, idx)] = (idx, None)
    return st, sz, sc, h, w, plane_map


class TiffNativeReader:
    """Core pyramidal/flat TIFF, OME-TIFF, QPTIFF, and SVS reader backed by tifffile."""

    def __init__(
        self,
        path: Path | str,
        extra_metadata: Mapping[str, str] | None = None,
    ) -> None:
        self._path = Path(path)
        self._extra = dict(extra_metadata or {})
        self._lock = threading.Lock()
        self._closed = False
        self._page_cache: OrderedDict[int, np.ndarray] = OrderedDict()
        self._tif = tifffile.TiffFile(str(self._path))

        page0 = self._tif.pages[0]
        desc0 = page0.description or ""
        is_qptiff = "PerkinElmer-QPI-ImageDescription" in desc0 or (
            self._path.suffix.lower() == ".qptiff"
        )
        is_aperio = "aperio" in desc0.lower() or self._path.suffix.lower() == ".svs"
        ome_xml = self._tif.ome_metadata
        if not ome_xml and "<OME" in desc0:
            ome_xml = desc0

        self._assoc_pages: dict[str, tifffile.TiffPage] = {}
        assoc_models: list[AssociatedImageModel] = []
        properties: dict[str, str] = {}
        raw_ome_xml: str | None = ome_xml if ome_xml else None

        mpp_x: float | None = None
        mpp_y: float | None = None
        cal_source: str | None = None
        ome_info: dict[str, Any] | None = None
        qpi_info0: dict[str, Any] | None = None

        if ome_xml:
            ome_info = _parse_ome_xml(ome_xml)
            mpp_x = ome_info["mpp_x"]
            mpp_y = ome_info["mpp_y"]
            if mpp_x is not None or mpp_y is not None:
                cal_source = "ome-xml"
        elif is_qptiff and "PerkinElmer-QPI-ImageDescription" in desc0:
            qpi_info0 = _parse_qpi_xml(desc0)
            mpp_x = qpi_info0["mpp_x"]
            mpp_y = qpi_info0["mpp_y"]
            if mpp_x is not None or mpp_y is not None:
                cal_source = "perkinelmer-qpi"
        elif is_aperio:
            m = _APERIO_MPP_RE.search(desc0)
            if m:
                val = float(m.group(1))
                mpp_x = val
                mpp_y = val
                cal_source = "aperio-svs"
            for k, v in _APERIO_KV_RE.findall(desc0):
                properties[k.strip()] = v.strip()

        if mpp_x is None and mpp_y is None:
            rx, ry = _tiff_tag_resolution_mpp(page0)
            if rx is not None or ry is not None:
                mpp_x, mpp_y = rx, ry
                cal_source = "tiff-resolution"

        if mpp_x is None and mpp_y is None:
            mpp_x = parse_float_meta(self._extra, "mppX", "mpp_x")
            mpp_y = parse_float_meta(self._extra, "mppY", "mpp_y")
            if mpp_x is not None or mpp_y is not None:
                cal_source = self._extra.get("calibrationSource")

        # Identify associated pages across all top-level pages (excluding page 0).
        assoc_page_indices: set[int] = set()
        for idx in range(1, len(self._tif.pages)):
            p = self._tif.pages[idx]
            aname = _is_associated_page(p, is_qptiff=is_qptiff)
            if aname is not None:
                key = aname
                suffix = 2
                while key in self._assoc_pages:
                    key = f"{aname}_{suffix}"
                    suffix += 1
                aw, ah, _ = _extract_page_hw(p)
                self._assoc_pages[key] = p
                self._assoc_pages[key.lower()] = p
                assoc_models.append(AssociatedImageModel(name=key, width=aw, height=ah))
                assoc_page_indices.add(idx)

        self._level_sources: list[_LevelSource] = []
        size_t = size_z = size_c = 1

        # Determine pyramid levels from series[0].levels, SubIFDs, or legacy trailing pages.
        series0 = self._tif.series[0] if self._tif.series else None
        base_w, base_h, base_spp = _extract_page_hw(page0)
        base_aspect = base_w / max(1, base_h)

        if series0 is not None and len(series0.levels) > 1:
            for li, lvl in enumerate(series0.levels):
                lvl_pages = [p for p in lvl.pages if p is not None]
                if not lvl_pages:
                    continue
                axes, shape = _extract_axes_shape(lvl)
                st, sz, sc, h, w, plane_map = _build_plane_map_for_pages(lvl_pages, axes, shape)
                if li == 0:
                    size_t, size_z, size_c = st, sz, sc
                tw, th = _choose_tile_size(lvl_pages[0])
                self._level_sources.append(
                    _LevelSource(width=w, height=h, pages=lvl_pages, plane_map=plane_map, tile_w=tw, tile_h=th)
                )
        else:
            # Build level 0 from series[0] if available, else collect full-res matching pages.
            if series0 is not None and series0.pages:
                lvl0_pages = [
                    p
                    for p in series0.pages
                    if p is not None and getattr(p, "index", -1) not in assoc_page_indices
                ]
                if not lvl0_pages:
                    lvl0_pages = [page0]
                axes, shape = _extract_axes_shape(series0)
                st, sz, sc, h0, w0, plane_map0 = _build_plane_map_for_pages(lvl0_pages, axes, shape)
            else:
                lvl0_pages = [page0]
                st, sz, sc, h0, w0 = 1, 1, 1, base_h, base_w
                plane_map0 = {(0, 0, 0): (0, None)}

            size_t, size_z, size_c = st, sz, sc
            tw0, th0 = _choose_tile_size(lvl0_pages[0])
            self._level_sources.append(
                _LevelSource(width=w0, height=h0, pages=lvl0_pages, plane_map=plane_map0, tile_w=tw0, tile_h=th0)
            )

            # Check explicit SubIFDs on level-0 pages (if tifffile didn't split them into series.levels).
            sub_pages_per_ch = [
                [sp for sp in (getattr(p, "pages", None) or ()) if sp is not None]
                for p in lvl0_pages
            ]
            max_subs = max((len(lst) for lst in sub_pages_per_ch), default=0)
            if max_subs > 0:
                for si in range(max_subs):
                    spages = [lst[si] for lst in sub_pages_per_ch if si < len(lst)]
                    if not spages:
                        continue
                    sw, sh, _ = _extract_page_hw(spages[0])
                    pm = {(0, 0, ci): (ci, None) for ci in range(len(spages))}
                    stw, sth = _choose_tile_size(spages[0])
                    self._level_sources.append(
                        _LevelSource(width=sw, height=sh, pages=spages, plane_map=pm, tile_w=stw, tile_h=sth)
                    )
            else:
                # Check legacy trailing reduced-resolution pyramid pages (e.g. classic SVS / TIFF).
                used_indices = {getattr(p, "index", -1) for p in lvl0_pages} | assoc_page_indices
                prev_w, prev_h = w0, h0
                for idx, p in enumerate(self._tif.pages):
                    if idx in used_indices:
                        continue
                    pw, ph, pspp = _extract_page_hw(p)
                    if pspp != base_spp:
                        continue
                    if pw < prev_w and ph < prev_h:
                        aspect = pw / max(1, ph)
                        if abs(aspect - base_aspect) / max(1e-6, base_aspect) <= 0.08:
                            twp, thp = _choose_tile_size(p)
                            self._level_sources.append(
                                _LevelSource(
                                    width=pw,
                                    height=ph,
                                    pages=[p],
                                    plane_map={(0, 0, 0): (0, None)},
                                    tile_w=twp,
                                    tile_h=thp,
                                )
                            )
                            prev_w, prev_h = pw, ph

        # Reconcile OME-XML Z/T/C if present.
        if ome_info is not None:
            size_z = max(size_z, ome_info["size_z"])
            size_t = max(size_t, ome_info["size_t"])
            if ome_info["channels"]:
                size_c = max(size_c, len(ome_info["channels"]))

        # Determine brightfield vs fluorescence.
        photometric_name = getattr(page0.photometric, "name", str(page0.photometric)).upper()
        dtype_label = normalize_dtype_label(page0.dtype)
        self._is_brightfield = (
            base_spp in (3, 4)
            and dtype_label == "uint8"
            and ("RGB" in photometric_name or "YCBCR" in photometric_name or "PALETTE" in photometric_name)
        )
        if not self._is_brightfield and base_spp == 3 and dtype_label == "uint8" and ome_xml is None:
            self._is_brightfield = True

        # Build channel metadata.
        if self._is_brightfield:
            channels = [ChannelMetadataModel(index=0, name="Brightfield", default_color=(255, 255, 255))]
        elif ome_info is not None and ome_info["channels"]:
            channels = list(ome_info["channels"])
            while len(channels) < size_c:
                ci = len(channels)
                channels.append(
                    ChannelMetadataModel(
                        index=ci, name=f"Channel {ci}", default_color=default_channel_color(ci)
                    )
                )
        elif is_qptiff:
            channels = []
            lvl0 = self._level_sources[0]
            for ci in range(len(lvl0.pages)):
                pdesc = getattr(lvl0.pages[ci], "description", "") or ""
                info = _parse_qpi_xml(pdesc) if "PerkinElmer-QPI-ImageDescription" in pdesc else {}
                cname = info.get("name") or f"Channel {ci}"
                ccolor = parse_hex_or_rgb_color(info.get("color"), ci)
                channels.append(ChannelMetadataModel(index=ci, name=cname, default_color=ccolor))
            if not channels:
                channels = [ChannelMetadataModel(index=0, name="Channel 0", default_color=default_channel_color(0))]
        else:
            channels = [
                ChannelMetadataModel(
                    index=ci,
                    name=f"Channel {ci}",
                    default_color=default_channel_color(ci),
                )
                for ci in range(size_c)
            ]

        level_dims = [(ls.width, ls.height) for ls in self._level_sources]
        tile_sizes = [(ls.tile_w, ls.tile_h) for ls in self._level_sources]
        self._levels: list[PyramidLevelModel] = make_pyramid_levels(
            level_dims, tile_sizes=tile_sizes
        )

        suffix_lower = self._path.name.lower()
        if suffix_lower.endswith(".ome.tif") or suffix_lower.endswith(".ome.tiff"):
            fmt_label = "OME-TIFF"
        elif suffix_lower.endswith(".qptiff"):
            fmt_label = "QPTIFF"
        elif suffix_lower.endswith(".btf"):
            fmt_label = "BigTIFF"
        elif suffix_lower.endswith(".svs"):
            fmt_label = "SVS"
        else:
            fmt_label = "TIFF"

        self._metadata = SlideMetadataModel(
            name=self._path.name,
            format_label=fmt_label,
            width=level_dims[0][0],
            height=level_dims[0][1],
            levels=self._levels,
            render_mode="brightfield" if self._is_brightfield else "fluorescence",
            dtype=dtype_label,
            channels=channels,
            size_z=size_z,
            size_t=size_t,
            mpp_x=mpp_x,
            mpp_y=mpp_y,
            calibration_source=cal_source,
            associated_images=assoc_models,
            properties=properties,
            raw_ome_xml=raw_ome_xml,
        )

    def metadata(self) -> SlideMetadataModel:
        return self._metadata

    def _get_cached_page(self, page: Any) -> np.ndarray:
        cache_key = int(getattr(page, "offset", id(page)))
        cached = self._page_cache.get(cache_key)
        if cached is not None:
            self._page_cache.move_to_end(cache_key)
            return cached
        arr = page.asarray()
        self._page_cache[cache_key] = arr
        while len(self._page_cache) > 4:
            self._page_cache.popitem(last=False)
        return arr

    def _read_page_region(
        self,
        page: Any,
        x0: int,
        y0: int,
        x1: int,
        y1: int,
        slice_idx: int | None = None,
    ) -> np.ndarray:
        out_h = y1 - y0
        out_w = x1 - x0
        kf = _keyframe(page)

        if (
            slice_idx is None
            and getattr(kf, "is_tiled", False)
            and int(getattr(kf, "tiledepth", 1) or 1) == 1
        ):
            try:
                return self._read_tiled_page_region(page, x0, y0, x1, y1)
            except Exception:
                pass

        arr = self._get_cached_page(page)
        if slice_idx is not None and arr.ndim >= 3 and not self._is_brightfield:
            arr = arr[slice_idx]
        if arr.ndim == 2:
            return arr[y0:y1, x0:x1]
        if arr.ndim == 3:
            if self._is_brightfield or arr.shape[2] in (3, 4):
                return arr[y0:y1, x0:x1, :]
            # Handle (1, H, W) or (C, H, W)
            plane = arr[0] if slice_idx is None else arr[slice_idx]
            return plane[y0:y1, x0:x1]
        return np.zeros((out_h, out_w), dtype=kf.dtype)

    def _read_tiled_page_region(
        self,
        page: Any,
        x0: int,
        y0: int,
        x1: int,
        y1: int,
    ) -> np.ndarray:
        kf = _keyframe(page)
        tw = int(kf.tilewidth)
        th = int(kf.tilelength)
        img_w = int(kf.imagewidth)
        img_h = int(kf.imagelength)
        spp = int(kf.samplesperpixel)
        planar = int(getattr(kf, "planarconfig", 1)) == 2
        cols_n = math.ceil(img_w / tw)
        rows_n = math.ceil(img_h / th)
        tiles_per_plane = cols_n * rows_n

        out_shape = (y1 - y0, x1 - x0, spp) if spp > 1 else (y1 - y0, x1 - x0)
        out = np.zeros(out_shape, dtype=kf.dtype)

        tc0 = x0 // tw
        tc1 = (x1 - 1) // tw
        tr0 = y0 // th
        tr1 = (y1 - 1) // th

        fh = self._tif.filehandle
        offsets = page.dataoffsets
        bytecounts = page.databytecounts

        def _decode_one(tile_idx: int) -> np.ndarray | None:
            if tile_idx >= len(offsets) or tile_idx >= len(bytecounts):
                return None
            off = offsets[tile_idx]
            cnt = bytecounts[tile_idx]
            if off == 0 or cnt == 0:
                return None
            fh.seek(off)
            raw = fh.read(cnt)
            decoded, _, _ = kf.decode(raw, tile_idx)
            if decoded is None:
                return None
            arr = np.asarray(decoded)
            if arr.ndim == 4 and arr.shape[0] == 1:
                arr = arr[0]
            if arr.ndim == 3 and spp == 1 and arr.shape[2] == 1:
                arr = arr[..., 0]
            if arr.ndim == 3 and spp == 1 and arr.shape[0] == 1:
                arr = arr[0]
            return arr

        for tr in range(tr0, tr1 + 1):
            ty0 = tr * th
            sy0 = max(y0, ty0)
            sy1 = min(y1, ty0 + th)
            dy0, dy1 = sy0 - y0, sy1 - y0
            py0, py1 = sy0 - ty0, sy1 - ty0
            for tc in range(tc0, tc1 + 1):
                tx0 = tc * tw
                sx0 = max(x0, tx0)
                sx1 = min(x1, tx0 + tw)
                dx0, dx1 = sx0 - x0, sx1 - x0
                px0, px1 = sx0 - tx0, sx1 - tx0

                if planar and spp > 1:
                    for s in range(spp):
                        tile_idx = s * tiles_per_plane + tr * cols_n + tc
                        tile_arr = _decode_one(tile_idx)
                        if tile_arr is not None:
                            if tile_arr.ndim == 3:
                                tile_arr = tile_arr[..., 0]
                            out[dy0:dy1, dx0:dx1, s] = tile_arr[py0:py1, px0:px1]
                else:
                    tile_idx = tr * cols_n + tc
                    tile_arr = _decode_one(tile_idx)
                    if tile_arr is not None:
                        if spp > 1:
                            out[dy0:dy1, dx0:dx1, :] = tile_arr[py0:py1, px0:px1, :spp]
                        else:
                            out[dy0:dy1, dx0:dx1] = tile_arr[py0:py1, px0:px1]
        return out

    def _lookup_plane(self, level: int, channel: int, z: int, t: int) -> tuple[tifffile.TiffPage, int | None]:
        src = self._level_sources[level]
        key = (t, z, channel)
        if key in src.plane_map:
            pidx, sidx = src.plane_map[key]
            return src.pages[pidx], sidx
        fallback = (0, 0, min(channel, len(src.pages) - 1))
        if fallback in src.plane_map:
            pidx, sidx = src.plane_map[fallback]
            return src.pages[pidx], sidx
        pidx = max(0, min(channel, len(src.pages) - 1))
        return src.pages[pidx], None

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
        with self._lock:
            page, sidx = self._lookup_plane(level, channel, z, t)
            arr = self._read_page_region(page, x0, y0, x1, y1, slice_idx=sidx)
        if self._is_brightfield:
            return make_png_tile(arr)
        if arr.ndim == 3 and arr.shape[2] == 1:
            arr = arr[..., 0]
        return encode_raw_tile(arr)

    def read_thumbnail(self, max_dim: int = 512) -> TileData | None:
        lvl_idx = len(self._level_sources) - 1
        src = self._level_sources[lvl_idx]
        with self._lock:
            page, sidx = self._lookup_plane(lvl_idx, 0, 0, 0)
            arr = self._read_page_region(page, 0, 0, src.width, src.height, slice_idx=sidx)
        return make_thumbnail_from_array(arr, max_dim=max_dim, brightfield=self._is_brightfield)

    def read_associated(self, name: str) -> TileData | None:
        page = self._assoc_pages.get(name) or self._assoc_pages.get(name.lower())
        if page is None:
            return None
        with self._lock:
            arr = self._get_cached_page(page)
        return make_png_tile(arr)

    def sample_histogram(self, channel: int = 0, z: int = 0) -> ChannelHistogramModel:
        lvl_idx = len(self._level_sources) - 1
        src = self._level_sources[lvl_idx]
        w = min(src.width, 1024)
        h = min(src.height, 1024)
        with self._lock:
            page, sidx = self._lookup_plane(lvl_idx, channel, z, 0)
            arr = self._read_page_region(page, 0, 0, w, h, slice_idx=sidx)
        if self._is_brightfield and arr.ndim == 3:
            f = arr.astype(np.float32)
            sample = 0.299 * f[..., 0] + 0.587 * f[..., 1] + 0.114 * f[..., 2]
        else:
            sample = arr
        return compute_channel_histogram(sample)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._page_cache.clear()
        self._tif.close()


def sort_focus_files(paths: Sequence[Path]) -> list[Path]:
    def _sort_key(p: Path) -> tuple[int, str]:
        m = _NUMERIC_INDEX_RE.search(p.name)
        return (int(m.group(1)) if m else 1_000_000, p.name.lower())

    return sorted(paths, key=_sort_key)


class XeniumFocusTiffReader:
    """Unified multi-channel virtual reader over Xenium morphology_focus_0000..000N.ome.tif."""

    def __init__(
        self,
        paths: Sequence[Path | str],
        extra_metadata: Mapping[str, str] | None = None,
    ) -> None:
        self._extra = dict(extra_metadata or {})
        sorted_paths = sort_focus_files([Path(p) for p in paths])
        self._readers: list[TiffNativeReader] = []
        self._closed = False

        for p in sorted_paths:
            try:
                self._readers.append(TiffNativeReader(p, extra_metadata=self._extra))
            except Exception:
                # Graceful partial-set fallback: skip unreadable planes if others succeed.
                continue

        if not self._readers:
            raise FileNotFoundError(f"No readable Xenium morphology_focus TIFF files found in {paths!r}")

        base = self._readers[0].metadata()
        self._single_multichannel = len(self._readers) == 1 and len(base.channels) > 1

        if self._single_multichannel:
            channels = list(base.channels)
        else:
            channels = []
            for idx, rdr in enumerate(self._readers):
                rmeta = rdr.metadata()
                ch0 = rmeta.channels[0] if rmeta.channels else None
                cname = ch0.name if ch0 else (f"DAPI" if idx == 0 else f"Focus {idx}")
                ccolor = ch0.default_color if ch0 else default_channel_color(idx)
                wl = ch0.wavelength_nm if ch0 else None
                channels.append(
                    ChannelMetadataModel(
                        index=idx,
                        name=cname,
                        default_color=ccolor,
                        wavelength_nm=wl,
                    )
                )

        mpp_x = base.mpp_x
        mpp_y = base.mpp_y
        cal_source = base.calibration_source
        if mpp_x is None and mpp_y is None:
            mpp_x = parse_float_meta(self._extra, "mppX", "mpp_x", "pixel_size")
            mpp_y = parse_float_meta(self._extra, "mppY", "mpp_y", "pixel_size")
            if mpp_x is not None or mpp_y is not None:
                cal_source = self._extra.get("calibrationSource") or "experiment.xenium"

        self._metadata = SlideMetadataModel(
            name=sorted_paths[0].parent.name or base.name,
            format_label="Xenium Focus OME-TIFF",
            width=base.width,
            height=base.height,
            levels=base.levels,
            render_mode="fluorescence",
            dtype=base.dtype,
            channels=channels,
            size_z=base.size_z,
            size_t=base.size_t,
            mpp_x=mpp_x,
            mpp_y=mpp_y,
            calibration_source=cal_source,
            associated_images=base.associated_images,
            properties=base.properties,
            raw_ome_xml=base.raw_ome_xml,
        )

    def metadata(self) -> SlideMetadataModel:
        return self._metadata

    def _select_reader(self, channel: int) -> tuple[TiffNativeReader, int]:
        if self._single_multichannel:
            return self._readers[0], channel
        if channel < 0 or channel >= len(self._readers):
            raise IndexError(f"Channel {channel} out of range (0..{len(self._readers) - 1})")
        return self._readers[channel], 0

    def read_tile(
        self,
        level: int,
        col: int,
        row: int,
        channel: int = 0,
        z: int = 0,
        t: int = 0,
    ) -> TileData:
        reader, inner_ch = self._select_reader(channel)
        return reader.read_tile(level=level, col=col, row=row, channel=inner_ch, z=z, t=t)

    def read_thumbnail(self, max_dim: int = 512) -> TileData | None:
        return self._readers[0].read_thumbnail(max_dim=max_dim)

    def read_associated(self, name: str) -> TileData | None:
        return self._readers[0].read_associated(name)

    def sample_histogram(self, channel: int = 0, z: int = 0) -> ChannelHistogramModel:
        reader, inner_ch = self._select_reader(channel)
        return reader.sample_histogram(channel=inner_ch, z=z)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for reader in self._readers:
            reader.close()
