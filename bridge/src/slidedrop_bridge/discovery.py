from __future__ import annotations

import hashlib
import json
import math
import os
import re
from collections.abc import Callable
from pathlib import Path

from slidedrop_bridge.models import BridgeReaderCapability, DiscoveredDataset, SpatialPaths
from slidedrop_bridge.readers import czi_reader, vsi_reader
from slidedrop_bridge.readers.registry import probe_reader_capabilities
from slidedrop_bridge.readers.tiff_reader import sort_focus_files
from slidedrop_bridge.security import PathAllowlist

_SKIP_DIR_NAMES = frozenset({".git", "__pycache__", ".venv", "node_modules", ".pytest_cache"})
_SQUARE_BIN_RE = re.compile(r"^square_(\d+)um$", re.IGNORECASE)
_FOCUS_TIFF_RE = re.compile(r"^morphology_focus_\d+\.(?:ome\.)?tiff?$", re.IGNORECASE)

_FULLRES_VISIUM_SUFFIXES = (".ome.tif", ".ome.tiff", ".btf", ".tif", ".tiff")
_VISIUM_QC_SKIP_NAMES = frozenset({"aligned_fiducials.jpg", "detected_tissue_image.jpg"})

_SIMPLE_FORMAT_MAP: dict[str, tuple[str, str]] = {
    ".ome.tif": ("tifffile", "OME-TIFF"),
    ".ome.tiff": ("tifffile", "OME-TIFF"),
    ".qptiff": ("tifffile", "QPTIFF"),
    ".btf": ("tifffile", "BigTIFF"),
    ".tif": ("tifffile", "TIFF"),
    ".tiff": ("tifffile", "TIFF"),
    ".czi": ("czi", "CZI"),
    ".isyntax": ("isyntax", "iSyntax"),
    ".vsi": ("vsi", "VSI"),
    ".ndpi": ("openslide", "NDPI"),
    ".mrxs": ("openslide", "MRXS"),
    ".scn": ("openslide", "SCN"),
    ".bif": ("openslide", "BIF"),
    ".vms": ("openslide", "VMS"),
    ".vmu": ("openslide", "VMU"),
    ".dcm": ("openslide", "DICOM WSI"),
    ".png": ("raster", "PNG"),
    ".jpg": ("raster", "JPG"),
    ".jpeg": ("raster", "JPEG"),
    ".webp": ("raster", "WEBP"),
}


def _make_dataset_id(canonical_path: Path, scene_index: int | None = None) -> str:
    raw = f"{canonical_path}|{'' if scene_index is None else scene_index}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:12]


def _compound_ext(path: Path) -> str:
    lower = path.name.lower()
    if lower.endswith(".ome.tiff"):
        return ".ome.tiff"
    if lower.endswith(".ome.tif"):
        return ".ome.tif"
    return path.suffix.lower()


def _safe_allowed_file(path: Path, allowlist: PathAllowlist) -> Path | None:
    if not path.exists() or path.is_symlink():
        return None
    if not allowlist.is_allowed(path):
        return None
    try:
        resolved = path.resolve(strict=True)
    except OSError:
        return None
    if not resolved.is_file() or not allowlist.is_allowed(resolved):
        return None
    return resolved


def _safe_allowed_dir(path: Path, allowlist: PathAllowlist) -> Path | None:
    if not path.exists() or path.is_symlink():
        return None
    if not allowlist.is_allowed(path):
        return None
    try:
        resolved = path.resolve(strict=True)
    except OSError:
        return None
    if not resolved.is_dir() or not allowlist.is_allowed(resolved):
        return None
    return resolved


def _parse_json_dict(path: Path | None) -> dict[str, object]:
    if path is None:
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _positive_float(value: object) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) and f > 0.0 else None


def _classify_extension(
    ext: str,
    caps: dict[str, BridgeReaderCapability],
) -> tuple[str, str, bool, str | None] | None:
    if ext == ".svs":
        os_cap = caps.get("openslide")
        if os_cap is not None and os_cap.available:
            return ("openslide", "SVS", True, None)
        tiff_cap = caps.get("tifffile")
        avail = tiff_cap.available if tiff_cap is not None else False
        hint = None if avail else (tiff_cap.install_hint if tiff_cap else "pip install tifffile")
        return ("tifffile", "SVS", avail, hint)

    spec = _SIMPLE_FORMAT_MAP.get(ext)
    if spec is None:
        return None
    reader_key, format_label = spec
    cap = caps.get(reader_key)
    avail = cap.available if cap is not None else False
    hint = None if avail else (cap.install_hint if cap else f"Install reader for '{reader_key}'")
    return (reader_key, format_label, avail, hint)


def _list_scenes_for_path(
    path: Path,
    ext: str,
    reader_available: bool,
    scene_lister: Callable[[Path, str], list[tuple[int, str]]] | None,
) -> list[tuple[int, str]]:
    if ext not in {".czi", ".vsi"}:
        return []
    if scene_lister is not None:
        try:
            return list(scene_lister(path, ext))
        except Exception:
            return []
    if not reader_available:
        return []
    try:
        if ext == ".czi":
            return czi_reader.list_czi_scenes(path)
        return vsi_reader.list_vsi_scenes(path)
    except Exception:
        return []


def _emit_slide_datasets(
    path: Path,
    allowlist: PathAllowlist,
    caps: dict[str, BridgeReaderCapability],
    scene_lister: Callable[[Path, str], list[tuple[int, str]]] | None,
    *,
    group: str | None = None,
    kind_override: str | None = None,
    spatial: SpatialPaths | None = None,
    extra_metadata: dict[str, str] | None = None,
) -> list[DiscoveredDataset]:
    resolved = _safe_allowed_file(path, allowlist)
    if resolved is None:
        return []
    ext = _compound_ext(resolved)
    classified = _classify_extension(ext, caps)
    if classified is None:
        return []
    reader_key, format_label, reader_available, install_hint = classified
    kind = kind_override or ("raster" if reader_key == "raster" else "slide")
    extra = dict(extra_metadata or {})

    scenes = _list_scenes_for_path(resolved, ext, reader_available, scene_lister)
    if len(scenes) > 1:
        datasets: list[DiscoveredDataset] = []
        for idx, scene_name in scenes:
            datasets.append(
                DiscoveredDataset(
                    id=_make_dataset_id(resolved, idx),
                    label=f"{resolved.name} · {scene_name}",
                    format_label=format_label,
                    kind=kind,
                    group=group,
                    scene_index=idx,
                    reader_key=reader_key,
                    reader_available=reader_available,
                    install_hint=install_hint,
                    primary_path=resolved,
                    files=[resolved],
                    spatial=spatial,
                    extra_metadata=dict(extra),
                )
            )
        return datasets

    single_scene_idx = scenes[0][0] if len(scenes) == 1 else (0 if reader_available and ext in {".czi", ".vsi"} else None)
    return [
        DiscoveredDataset(
            id=_make_dataset_id(resolved, single_scene_idx),
            label=resolved.name,
            format_label=format_label,
            kind=kind,
            group=group,
            scene_index=single_scene_idx,
            reader_key=reader_key,
            reader_available=reader_available,
            install_hint=install_hint,
            primary_path=resolved,
            files=[resolved],
            spatial=spatial,
            extra_metadata=extra,
        )
    ]


def _detect_xenium_dir(
    directory: Path,
    allowlist: PathAllowlist,
    caps: dict[str, BridgeReaderCapability],
) -> tuple[list[DiscoveredDataset], set[Path], set[Path]] | None:
    exp_path = _safe_allowed_file(directory / "experiment.xenium", allowlist)
    morph_path = _safe_allowed_file(directory / "morphology.ome.tif", allowlist)
    if morph_path is None:
        morph_path = _safe_allowed_file(directory / "morphology.ome.tiff", allowlist)
    focus_dir = _safe_allowed_dir(directory / "morphology_focus", allowlist)

    if exp_path is None and not (morph_path is not None and focus_dir is not None):
        return None

    exp_data = _parse_json_dict(exp_path)
    pixel_size = _positive_float(exp_data.get("pixel_size"))
    run_name = str(exp_data.get("run_name") or "").strip() or None
    panel_name = str(exp_data.get("panel_name") or "").strip() or None
    group = run_name or directory.name

    extra: dict[str, str] = {}
    if pixel_size is not None:
        extra["mppX"] = str(pixel_size)
        extra["mppY"] = str(pixel_size)
        extra["calibrationSource"] = "experiment.xenium"
    if run_name:
        extra["runName"] = run_name
    if panel_name:
        extra["panelName"] = panel_name

    spatial = SpatialPaths(
        kind="xenium",
        root=directory,
        transcripts_parquet=_safe_allowed_file(directory / "transcripts.parquet", allowlist),
        transcripts_csv_gz=_safe_allowed_file(directory / "transcripts.csv.gz", allowlist),
        cell_boundaries_parquet=_safe_allowed_file(directory / "cell_boundaries.parquet", allowlist),
        nucleus_boundaries_parquet=_safe_allowed_file(directory / "nucleus_boundaries.parquet", allowlist),
        cells_parquet=_safe_allowed_file(directory / "cells.parquet", allowlist),
        experiment_xenium=exp_path,
    )

    tiff_cap = caps.get("tifffile")
    tiff_avail = tiff_cap.available if tiff_cap is not None else False
    tiff_hint = None if tiff_avail else (tiff_cap.install_hint if tiff_cap else "pip install tifffile")

    emitted: list[DiscoveredDataset] = []
    consumed_files: set[Path] = set()
    consumed_dirs: set[Path] = set()

    if focus_dir is not None:
        focus_candidates: list[Path] = []
        for entry in focus_dir.iterdir():
            if not _FOCUS_TIFF_RE.match(entry.name):
                continue
            safe = _safe_allowed_file(entry, allowlist)
            if safe is not None:
                focus_candidates.append(safe)
        focus_files = sort_focus_files(focus_candidates)
        if focus_files:
            consumed_dirs.add(focus_dir)
            consumed_files.update(focus_files)
            emitted.append(
                DiscoveredDataset(
                    id=_make_dataset_id(focus_dir, None),
                    label=f"{group} · morphology_focus",
                    format_label="Xenium Focus OME-TIFF",
                    kind="xenium-morphology-focus",
                    group=group,
                    scene_index=None,
                    reader_key="tifffile",
                    reader_available=tiff_avail,
                    install_hint=tiff_hint,
                    primary_path=focus_files[0],
                    files=focus_files,
                    spatial=spatial,
                    extra_metadata=dict(extra),
                )
            )

    if morph_path is not None:
        consumed_files.add(morph_path)
        emitted.append(
            DiscoveredDataset(
                id=_make_dataset_id(morph_path, None),
                label=morph_path.name,
                format_label="OME-TIFF",
                kind="xenium-run",
                group=group,
                scene_index=None,
                reader_key="tifffile",
                reader_available=tiff_avail,
                install_hint=tiff_hint,
                primary_path=morph_path,
                files=[morph_path],
                spatial=spatial,
                extra_metadata=dict(extra),
            )
        )

    # IMPORTANT (Review Focus #4): Sibling H&E / .svs / .tif / .czi slides in this directory are
    # intentionally NOT consumed here and will be emitted with spatial=None.
    return emitted, consumed_files, consumed_dirs


def _find_tissue_positions(spatial_dir: Path, allowlist: PathAllowlist) -> Path | None:
    for name in ("tissue_positions.parquet", "tissue_positions.csv", "tissue_positions_list.csv"):
        found = _safe_allowed_file(spatial_dir / name, allowlist)
        if found is not None:
            return found
    return None


def _detect_visium_dir(
    directory: Path,
    allowlist: PathAllowlist,
    caps: dict[str, BridgeReaderCapability],
    scene_lister: Callable[[Path, str], list[tuple[int, str]]] | None,
) -> tuple[list[DiscoveredDataset], set[Path], set[Path]] | None:
    spatial_dir = _safe_allowed_dir(directory / "spatial", allowlist)
    top_sf = _safe_allowed_file(spatial_dir / "scalefactors_json.json", allowlist) if spatial_dir else None
    top_tp = _find_tissue_positions(spatial_dir, allowlist) if spatial_dir else None

    binned_dir = _safe_allowed_dir(directory / "binned_outputs", allowlist)
    hd_bin_paths: dict[str, Path] = {}
    hd_sf_fallback: Path | None = None
    hd_bin_size_um: float | None = None
    if binned_dir is not None:
        for child in sorted(binned_dir.iterdir(), key=lambda p: p.name.lower()):
            m = _SQUARE_BIN_RE.match(child.name)
            if not m:
                continue
            bspatial = _safe_allowed_dir(child / "spatial", allowlist)
            if bspatial is None:
                continue
            btp = _find_tissue_positions(bspatial, allowlist)
            if btp is not None:
                hd_bin_paths[child.name] = btp
            if hd_sf_fallback is None:
                bsf = _safe_allowed_file(bspatial / "scalefactors_json.json", allowlist)
                if bsf is not None:
                    hd_sf_fallback = bsf
                    hd_bin_size_um = float(m.group(1))

    is_hd = len(hd_bin_paths) > 0
    if not is_hd and top_sf is None and top_tp is None:
        return None

    sf_path = top_sf if top_sf is not None else hd_sf_fallback
    sf_data = _parse_json_dict(sf_path)
    hires_scalef = _positive_float(sf_data.get("tissue_hires_scalef"))
    lowres_scalef = _positive_float(sf_data.get("tissue_lowres_scalef"))
    spot_diam = _positive_float(sf_data.get("spot_diameter_fullres"))
    base_mpp = _positive_float(sf_data.get("microns_per_pixel"))
    cal_source: str | None = "scalefactors_json" if base_mpp is not None else None
    if base_mpp is None:
        if is_hd:
            if hd_sf_fallback is not None:
                hd_sf_data = sf_data if sf_path == hd_sf_fallback else _parse_json_dict(hd_sf_fallback)
                hd_mpp = _positive_float(hd_sf_data.get("microns_per_pixel"))
                if hd_mpp is not None:
                    base_mpp = hd_mpp
                    cal_source = "scalefactors_json"
                elif hd_bin_size_um is not None:
                    hd_spot_diam = _positive_float(hd_sf_data.get("spot_diameter_fullres"))
                    if hd_spot_diam is not None:
                        base_mpp = hd_bin_size_um / hd_spot_diam
                        cal_source = "visium-hd-bin-size"
        elif spot_diam is not None:
            base_mpp = 55.0 / spot_diam
            cal_source = "visium-spot-diameter"

    tp_paths: dict[str, Path] = {}
    if is_hd:
        tp_paths.update(hd_bin_paths)
    elif top_tp is not None:
        tp_paths["default"] = top_tp

    spatial_kind = "visium-hd" if is_hd else "visium"
    group = directory.name

    def _make_spatial(scale: float) -> SpatialPaths:
        return SpatialPaths(
            kind=spatial_kind,  # type: ignore[arg-type]
            root=directory,
            tissue_positions_paths=dict(tp_paths),
            scalefactors_json=sf_path,
            scale_factor_to_image=scale,
        )

    def _make_extra(scale: float) -> dict[str, str]:
        out: dict[str, str] = {}
        if base_mpp is not None and scale > 0.0:
            scaled = base_mpp / scale
            out["mppX"] = str(scaled)
            out["mppY"] = str(scaled)
            if cal_source:
                out["calibrationSource"] = cal_source
        return out

    emitted: list[DiscoveredDataset] = []
    consumed_files: set[Path] = set()
    consumed_dirs: set[Path] = set()
    if binned_dir is not None:
        consumed_dirs.add(binned_dir)

    # Full-res TIFF / BTF / OME-TIFF images sitting directly in the Visium root directory
    for entry in sorted(directory.iterdir(), key=lambda p: p.name.lower()):
        if not entry.is_file() or entry.is_symlink():
            continue
        ext = _compound_ext(entry)
        if ext not in _FULLRES_VISIUM_SUFFIXES:
            continue
        safe = _safe_allowed_file(entry, allowlist)
        if safe is None:
            continue
        ds_list = _emit_slide_datasets(
            safe,
            allowlist,
            caps,
            scene_lister,
            group=group,
            kind_override=spatial_kind,
            spatial=_make_spatial(1.0),
            extra_metadata=_make_extra(1.0),
        )
        if ds_list:
            consumed_files.add(safe)
            emitted.extend(ds_list)

    # Hires and lowres images inside spatial/ (or Space Ranger 3.0 binned_outputs/square_*um/spatial/)
    img_dir = spatial_dir if spatial_dir is not None else (hd_sf_fallback.parent if hd_sf_fallback is not None else None)
    if img_dir is not None:
        if spatial_dir is not None:
            consumed_dirs.add(spatial_dir)
        for img_name, scalef in (
            ("tissue_hires_image.png", hires_scalef),
            ("tissue_lowres_image.png", lowres_scalef),
        ):
            safe_img = _safe_allowed_file(img_dir / img_name, allowlist)
            if safe_img is None:
                continue
            scale = scalef if scalef is not None else 1.0
            ds_list = _emit_slide_datasets(
                safe_img,
                allowlist,
                caps,
                scene_lister,
                group=group,
                kind_override=spatial_kind,
                spatial=_make_spatial(scale),
                extra_metadata=_make_extra(scale),
            )
            if ds_list:
                consumed_files.add(safe_img)
                emitted.extend(ds_list)

        for qc_name in _VISIUM_QC_SKIP_NAMES:
            safe_qc = _safe_allowed_file(img_dir / qc_name, allowlist)
            if safe_qc is not None:
                consumed_files.add(safe_qc)

    return emitted, consumed_files, consumed_dirs


def discover_local_datasets(
    allowlist: PathAllowlist,
    capabilities: dict[str, BridgeReaderCapability] | None = None,
    scene_lister: Callable[[Path, str], list[tuple[int, str]]] | None = None,
) -> list[DiscoveredDataset]:
    """Discover slide and spatial datasets strictly within allowlist roots."""
    caps = capabilities if capabilities is not None else probe_reader_capabilities()
    datasets: list[DiscoveredDataset] = []
    seen_ids: set[str] = set()

    def _add(items: list[DiscoveredDataset]) -> None:
        for item in items:
            if item.id not in seen_ids:
                seen_ids.add(item.id)
                datasets.append(item)

    for root in allowlist.roots:
        if root.is_file():
            # Review Focus #2: single-file CLI pass never lists sibling files in parent folder.
            _add(_emit_slide_datasets(root, allowlist, caps, scene_lister))
            continue

        if not root.is_dir():
            continue

        consumed_files: set[Path] = set()
        consumed_dirs: set[Path] = set()

        for dirpath_str, dirnames, filenames in os.walk(root, topdown=True, followlinks=False):
            dirpath = _safe_allowed_dir(Path(dirpath_str), allowlist)
            if dirpath is None or dirpath in consumed_dirs:
                dirnames[:] = []
                continue

            # Detect Xenium and Visium/Visium HD bundles at this directory level.
            xenium_result = _detect_xenium_dir(dirpath, allowlist, caps)
            if xenium_result is not None:
                x_ds, x_files, x_dirs = xenium_result
                _add(x_ds)
                consumed_files.update(x_files)
                consumed_dirs.update(x_dirs)

            visium_result = _detect_visium_dir(dirpath, allowlist, caps, scene_lister)
            if visium_result is not None:
                v_ds, v_files, v_dirs = visium_result
                _add(v_ds)
                consumed_files.update(v_files)
                consumed_dirs.update(v_dirs)

            # Skip companion tile folders owned by sibling .vsi / .mrxs slides.
            skip_companions: set[str] = set()
            for fname in filenames:
                p = Path(fname)
                sfx = p.suffix.lower()
                if sfx == ".vsi":
                    skip_companions.add(f"_{p.stem}_".lower())
                elif sfx == ".mrxs":
                    skip_companions.add(p.stem.lower())

            filtered_dirs: list[str] = []
            for dname in sorted(dirnames, key=str.lower):
                if dname in _SKIP_DIR_NAMES or dname.lower() in skip_companions:
                    continue
                sub = dirpath / dname
                safe_sub = _safe_allowed_dir(sub, allowlist)
                if safe_sub is None or safe_sub in consumed_dirs:
                    continue
                filtered_dirs.append(dname)
            dirnames[:] = filtered_dirs

            # Emit remaining non-consumed slide files in this directory.
            for fname in sorted(filenames, key=str.lower):
                fpath = dirpath / fname
                safe_f = _safe_allowed_file(fpath, allowlist)
                if safe_f is None or safe_f in consumed_files:
                    continue
                # Non-bundle sibling files in Xenium dirs ALWAYS get spatial=None (Review Focus #4).
                group_label = dirpath.name if xenium_result is not None else None
                _add(
                    _emit_slide_datasets(
                        safe_f,
                        allowlist,
                        caps,
                        scene_lister,
                        group=group_label,
                        spatial=None,
                    )
                )

    datasets.sort(
        key=lambda d: (
            d.group or "",
            d.label.lower(),
            d.scene_index if d.scene_index is not None else -1,
            d.id,
        )
    )
    return datasets
