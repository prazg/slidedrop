from __future__ import annotations

import threading
import xml.etree.ElementTree as ET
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
    convert_length_to_um,
    default_channel_color,
    encode_raw_tile,
    is_associated_scene_name,
    make_png_tile,
    make_pyramid_levels,
    make_thumbnail_from_array,
    normalize_dtype_label,
    parse_float_meta,
    parse_hex_or_rgb_color,
    tile_bounds,
)

INSTALL_HINT = "pip install pylibCZIrw"


def _load_backend() -> tuple[Any, str] | None:
    try:
        from pylibCZIrw import czi as pylibczi  # type: ignore[import-not-found]

        return pylibczi, "pylibCZIrw"
    except ImportError:
        pass
    try:
        import slideio  # type: ignore[import-not-found]

        return slideio, "slideio"
    except ImportError:
        return None


def is_available() -> bool:
    return _load_backend() is not None


def backend_name() -> str | None:
    loaded = _load_backend()
    return loaded[1] if loaded is not None else None


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _parse_czi_metadata_xml(raw_xml: Any) -> dict[str, Any]:
    out: dict[str, Any] = {
        "mpp_x": None,
        "mpp_y": None,
        "scene_names": {},
        "channels": [],
    }
    if not raw_xml or not isinstance(raw_xml, str):
        return out
    try:
        root = ET.fromstring(raw_xml)
    except ET.ParseError:
        return out

    for elem in root.iter():
        tag = _local_tag(elem.tag)
        if tag == "Distance":
            axis = elem.attrib.get("Id", "")
            val_text = None
            for child in elem:
                if _local_tag(child.tag) == "Value" and child.text:
                    val_text = child.text.strip()
                    break
            if val_text:
                try:
                    meters = float(val_text)
                    mpp = convert_length_to_um(meters, "m")
                    if axis == "X" and out["mpp_x"] is None:
                        out["mpp_x"] = mpp
                    elif axis == "Y" and out["mpp_y"] is None:
                        out["mpp_y"] = mpp
                except ValueError:
                    pass
        elif tag == "Scene":
            idx_raw = elem.attrib.get("Index")
            name = elem.attrib.get("Name")
            if idx_raw is not None and name:
                try:
                    out["scene_names"][int(idx_raw)] = name
                except ValueError:
                    pass
        elif tag == "DisplaySetting":
            for ch_elem in elem.iter():
                if _local_tag(ch_elem.tag) == "Channel":
                    idx = len(out["channels"])
                    cname = ch_elem.attrib.get("Name") or f"Channel {idx}"
                    color = parse_hex_or_rgb_color(ch_elem.attrib.get("Color"), idx)
                    out["channels"].append((cname, color))
    return out


def _open_doc(mod: Any, path: Path) -> tuple[Any, bool, bool]:
    """Return (doc, is_slideio, needs_ctx_exit)."""
    if hasattr(mod, "open_czi"):
        ctx = mod.open_czi(str(path))
        if hasattr(ctx, "__enter__"):
            return ctx.__enter__(), False, True
        return ctx, False, False
    if hasattr(mod, "open_slide"):
        return mod.open_slide(str(path), "CZI"), True, False
    raise ValueError("Invalid CZI backend: expected open_czi or open_slide")


def list_czi_scenes(path: Path | str, backend: Any | None = None) -> list[tuple[int, str]]:
    """List tissue scenes (index, name) in a CZI file, filtering out label/macro/overview scenes."""
    if backend is not None:
        mod = backend
    else:
        loaded = _load_backend()
        if loaded is None:
            raise ReaderUnavailableError("czi", INSTALL_HINT)
        mod = loaded[0]

    doc, is_slideio, used_ctx = _open_doc(mod, Path(path))
    try:
        all_scenes: list[tuple[int, str]] = []
        if is_slideio:
            for idx in range(int(doc.num_scenes)):
                sc = doc.get_scene(idx)
                all_scenes.append((idx, str(getattr(sc, "name", "") or f"Scene {idx}")))
        else:
            parsed = _parse_czi_metadata_xml(getattr(doc, "metadata", None))
            scene_names: dict[int, str] = parsed["scene_names"]
            rects = getattr(doc, "scenes_bounding_rectangle", {}) or {}
            indices = sorted(rects.keys()) if rects else sorted(scene_names.keys())
            if not indices:
                return [(0, "Scene 0")]
            for idx in indices:
                all_scenes.append((int(idx), scene_names.get(int(idx), f"Scene {idx}")))

        tissue = [(idx, name) for idx, name in all_scenes if not is_associated_scene_name(name)]
        return tissue if tissue else all_scenes
    finally:
        if used_ctx and hasattr(doc, "__exit__"):
            doc.__exit__(None, None, None)
        elif hasattr(doc, "close"):
            doc.close()


def _pixel_type_to_dtype_and_mode(pixel_type: str | None, n_channels: int) -> tuple[str, bool]:
    pt = (pixel_type or "").lower()
    if pt.startswith("bgr") or pt.startswith("rgb"):
        return "uint8", True
    if "16" in pt:
        return "uint16", False
    if "32" in pt or "float" in pt:
        return "float32", False
    if n_channels == 3 and not pt:
        return "uint8", True
    return "uint8", False


class CziReader:
    """Optional Zeiss CZI reader using pylibCZIrw (preferred) or slideio CZI fallback."""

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

        if backend is not None:
            mod = backend
        else:
            loaded = _load_backend()
            if loaded is None:
                raise ReaderUnavailableError("czi", INSTALL_HINT)
            mod = loaded[0]

        self._doc, self._is_slideio, self._used_ctx = _open_doc(mod, self._path)
        self._assoc_names: list[str] = []

        if self._is_slideio:
            self._scene = self._doc.get_scene(self._scene_index)
            _, _, w, h = self._scene.rect
            self._origin_x, self._origin_y = 0, 0
            self._width, self._height = int(w), int(h)
            n_ch = int(getattr(self._scene, "num_channels", 1) or 1)
            raw_dt = np.uint8
            try:
                raw_dt = np.dtype(self._scene.get_channel_data_type(0))
            except Exception:
                pass
            dtype_label = normalize_dtype_label(raw_dt)
            self._is_brightfield = n_ch == 3 and dtype_label == "uint8"
            self._is_bgr = False
            channels = (
                [ChannelMetadataModel(index=0, name="Brightfield", default_color=(255, 255, 255))]
                if self._is_brightfield
                else [
                    ChannelMetadataModel(
                        index=c,
                        name=str(getattr(self._scene, "get_channel_name", lambda i: f"Channel {i}")(c)),
                        default_color=default_channel_color(c),
                    )
                    for c in range(n_ch)
                ]
            )
            mpp_x: float | None = None
            mpp_y: float | None = None
            cal_source: str | None = None
            try:
                rx, ry = self._scene.get_resolution()
                mpp_x = convert_length_to_um(float(rx), "m") if rx else None
                mpp_y = convert_length_to_um(float(ry), "m") if ry else None
                if mpp_x or mpp_y:
                    cal_source = "slideio"
            except Exception:
                pass
            assoc_models = []
        else:
            parsed = _parse_czi_metadata_xml(getattr(self._doc, "metadata", None))
            rects = getattr(self._doc, "scenes_bounding_rectangle", {}) or {}
            if self._scene_index in rects:
                rect = rects[self._scene_index]
                self._origin_x = int(rect.x)
                self._origin_y = int(rect.y)
                self._width = int(rect.w)
                self._height = int(rect.h)
            else:
                bbox = getattr(self._doc, "total_bounding_box", {}) or {}
                x0, x1 = bbox.get("X", (0, 1))
                y0, y1 = bbox.get("Y", (0, 1))
                self._origin_x = int(x0)
                self._origin_y = int(y0)
                self._width = max(1, int(x1 - x0))
                self._height = max(1, int(y1 - y0))

            bbox = getattr(self._doc, "total_bounding_box", {}) or {}
            c_range = bbox.get("C", (0, 1))
            n_ch = max(1, int(c_range[1] - c_range[0]))
            pixel_type = None
            if callable(getattr(self._doc, "get_channel_pixel_type", None)):
                try:
                    pixel_type = str(self._doc.get_channel_pixel_type(0))
                except Exception:
                    pixel_type = None
            dtype_label, self._is_brightfield = _pixel_type_to_dtype_and_mode(pixel_type, n_ch)
            self._is_bgr = bool(pixel_type and pixel_type.lower().startswith("bgr"))

            xml_channels: list[tuple[str, tuple[int, int, int]]] = parsed["channels"]
            if self._is_brightfield:
                channels = [ChannelMetadataModel(index=0, name="Brightfield", default_color=(255, 255, 255))]
            else:
                channels = []
                for c in range(n_ch):
                    if c < len(xml_channels):
                        cname, ccolor = xml_channels[c]
                    else:
                        cname, ccolor = f"Channel {c}", default_channel_color(c)
                    channels.append(ChannelMetadataModel(index=c, name=cname, default_color=ccolor))

            mpp_x = parsed["mpp_x"]
            mpp_y = parsed["mpp_y"]
            cal_source = "czi-metadata" if (mpp_x is not None or mpp_y is not None) else None

            if callable(getattr(self._doc, "get_attachment_names", None)):
                try:
                    self._assoc_names = [str(n) for n in self._doc.get_attachment_names()]
                except Exception:
                    self._assoc_names = []
            assoc_models = [AssociatedImageModel(name=n) for n in self._assoc_names]

        if mpp_x is None and mpp_y is None:
            mpp_x = parse_float_meta(self._extra, "mppX", "mpp_x")
            mpp_y = parse_float_meta(self._extra, "mppY", "mpp_y")
            if mpp_x or mpp_y:
                cal_source = self._extra.get("calibrationSource")

        dims = build_synthetic_pyramid_dims(self._width, self._height, min_dim=512)
        self._levels = make_pyramid_levels(dims, tile_size=tile_size)

        self._metadata = SlideMetadataModel(
            name=self._path.name,
            format_label="CZI",
            width=self._width,
            height=self._height,
            levels=self._levels,
            render_mode="brightfield" if self._is_brightfield else "fluorescence",
            dtype=dtype_label,  # type: ignore[arg-type]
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

    def _read_region(
        self,
        l0_x: int,
        l0_y: int,
        l0_w: int,
        l0_h: int,
        out_w: int,
        out_h: int,
        channel: int,
        z: int,
        t: int,
    ) -> np.ndarray:
        if self._is_slideio:
            if self._is_brightfield:
                return np.asarray(
                    self._scene.read_block(rect=(l0_x, l0_y, l0_w, l0_h), size=(out_w, out_h))
                )
            return np.asarray(
                self._scene.read_block(
                    rect=(l0_x, l0_y, l0_w, l0_h),
                    size=(out_w, out_h),
                    channel_indices=[channel],
                )
            )
        zoom = float(out_w) / float(max(1, l0_w))
        roi = (self._origin_x + l0_x, self._origin_y + l0_y, l0_w, l0_h)
        plane = {"C": channel, "Z": z, "T": t} if not self._is_brightfield else {"Z": z, "T": t}
        return np.asarray(self._doc.read(roi=roi, scene=self._scene_index, plane=plane, zoom=zoom))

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
            arr = self._read_region(l0_x, l0_y, l0_w, l0_h, out_w, out_h, channel, z, t)

        if self._is_brightfield:
            if self._is_bgr and arr.ndim == 3 and arr.shape[2] >= 3:
                arr = arr[..., [2, 1, 0]]
            return make_png_tile(arr)

        if arr.ndim == 3 and arr.shape[2] == 1:
            arr = arr[..., 0]
        return encode_raw_tile(arr)

    def read_thumbnail(self, max_dim: int = 512) -> TileData | None:
        scale = min(1.0, max_dim / max(1, max(self._width, self._height)))
        tw = max(1, int(round(self._width * scale)))
        th = max(1, int(round(self._height * scale)))
        with self._lock:
            arr = self._read_region(0, 0, self._width, self._height, tw, th, 0, 0, 0)
        if self._is_brightfield and self._is_bgr and arr.ndim == 3 and arr.shape[2] >= 3:
            arr = arr[..., [2, 1, 0]]
        if not self._is_brightfield and arr.ndim == 3 and arr.shape[2] == 1:
            arr = arr[..., 0]
        return make_thumbnail_from_array(arr, max_dim=max_dim, brightfield=self._is_brightfield)

    def read_associated(self, name: str) -> TileData | None:
        if self._is_slideio or not callable(getattr(self._doc, "read_attachment", None)):
            return None
        match = next((n for n in self._assoc_names if n == name or n.lower() == name.lower()), None)
        if match is None:
            return None
        with self._lock:
            raw = self._doc.read_attachment(match)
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
        arr = np.asarray(raw)
        if arr.ndim == 3 and arr.shape[2] >= 3:
            arr = arr[..., [2, 1, 0]]
        return make_png_tile(arr)

    def sample_histogram(self, channel: int = 0, z: int = 0) -> ChannelHistogramModel:
        scale = min(1.0, 512.0 / max(1, max(self._width, self._height)))
        tw = max(1, int(round(self._width * scale)))
        th = max(1, int(round(self._height * scale)))
        with self._lock:
            arr = self._read_region(0, 0, self._width, self._height, tw, th, channel, z, 0)
        if self._is_brightfield and arr.ndim == 3:
            f = arr.astype(np.float32)
            sample = 0.299 * f[..., 2 if self._is_bgr else 0] + 0.587 * f[..., 1] + 0.114 * f[
                ..., 0 if self._is_bgr else 2
            ]
        else:
            sample = arr[..., 0] if (arr.ndim == 3 and arr.shape[2] == 1) else arr
        return compute_channel_histogram(sample)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._used_ctx and hasattr(self._doc, "__exit__"):
            self._doc.__exit__(None, None, None)
        elif hasattr(self._doc, "close"):
            self._doc.close()
