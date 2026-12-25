from __future__ import annotations

import json
from pathlib import Path

import duckdb
import numpy as np
import tifffile
from PIL import Image

_DEMO_MARKER = ".slidedrop-demo-v1.json"
_DEMO_VERSION = 1

_PANEL_GENES = (
    "EPCAM",
    "CD3E",
    "CD8A",
    "CD4",
    "CD68",
    "MS4A1",
    "KRT19",
    "COL1A1",
    "ACTA2",
    "PECAM1",
    "MKI67",
    "TP53",
    "ESR1",
    "ERBB2",
    "FOXP3",
    "CD163",
    "VIM",
    "FAP",
    "PTPRC",
    "EGFR",
)


def _lobed_radius(theta: np.ndarray, base: float = 172.0) -> np.ndarray:
    return base + 32.0 * np.cos(3.0 * theta) + 18.0 * np.sin(5.0 * theta)


def _inside_tissue(x: np.ndarray, y: np.ndarray, center: float = 256.0, base: float = 172.0) -> np.ndarray:
    dx = x - center
    dy = y - center
    r = np.hypot(dx, dy)
    theta = np.arctan2(dy, dx)
    return r <= _lobed_radius(theta, base=base)


def _sql_path(path: Path) -> str:
    return "'" + str(path.resolve()).replace("\\", "/").replace("'", "''") + "'"


def _write_parquet_from_csv(con: duckdb.DuckDBPyConnection, csv_path: Path, select_sql: str, out_path: Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    src = _sql_path(csv_path)
    dst = _sql_path(out_path)
    con.execute(
        f"COPY (SELECT {select_sql} FROM read_csv({src}, header=true)) "
        f"TO {dst} (FORMAT PARQUET)"
    )


def _marker_matches(marker_path: Path, base_dir: Path, num_transcripts: int, num_cells: int) -> bool:
    if not marker_path.is_file():
        return False
    try:
        data = json.loads(marker_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, ValueError):
        return False
    if (
        data.get("version") != _DEMO_VERSION
        or data.get("num_transcripts") != num_transcripts
        or data.get("num_cells") != num_cells
    ):
        return False
    required = (
        base_dir / "demo_xenium_run" / "experiment.xenium",
        base_dir / "demo_xenium_run" / "morphology_focus" / "morphology_focus_0000.ome.tif",
        base_dir / "demo_xenium_run" / "morphology_focus" / "morphology_focus_0001.ome.tif",
        base_dir / "demo_xenium_run" / "cells.parquet",
        base_dir / "demo_xenium_run" / "cell_boundaries.parquet",
        base_dir / "demo_xenium_run" / "nucleus_boundaries.parquet",
        base_dir / "demo_xenium_run" / "transcripts.parquet",
        base_dir / "demo_visium_hd" / "spatial" / "tissue_hires_image.png",
        base_dir / "demo_visium_hd" / "spatial" / "scalefactors_json.json",
        base_dir / "demo_visium_hd" / "binned_outputs" / "square_008um" / "spatial" / "tissue_positions.parquet",
        base_dir / "demo_visium_hd" / "binned_outputs" / "square_016um" / "spatial" / "tissue_positions.parquet",
        base_dir / "demo_visium_hd" / "binned_outputs" / "square_016um" / "spatial" / "scalefactors_json.json",
    )
    return all(p.is_file() for p in required)


def _write_two_level_ome_tiff(path: Path, level0: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    level1 = level0[::2, ::2]
    metadata = {
        "axes": "YX",
        "PhysicalSizeX": 0.25,
        "PhysicalSizeXUnit": "\u00b5m",
        "PhysicalSizeY": 0.25,
        "PhysicalSizeYUnit": "\u00b5m",
    }
    with tifffile.TiffWriter(path, bigtiff=False) as tif:
        tif.write(
            level0,
            tile=(256, 256),
            compression="zlib",
            subifds=1,
            metadata=metadata,
        )
        tif.write(
            level1,
            tile=(256, 256),
            compression="zlib",
            subfiletype=1,
        )


def _generate_xenium_demo(
    xenium_dir: Path,
    *,
    num_transcripts: int,
    num_cells: int,
    rng: np.random.Generator,
    con: duckdb.DuckDBPyConnection,
) -> None:
    xenium_dir.mkdir(parents=True, exist_ok=True)
    pixel_size = 0.25
    extent_um = 512.0  # 2048 px * 0.25 um/px

    (xenium_dir / "experiment.xenium").write_text(
        json.dumps(
            {
                "run_name": "SlideDrop Demo Xenium",
                "pixel_size": pixel_size,
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    # Sample cell centroids inside the lobed tissue silhouette via rejection sampling
    cx_list: list[np.ndarray] = []
    cy_list: list[np.ndarray] = []
    remaining = num_cells
    while remaining > 0:
        batch = max(remaining * 2, 512)
        bx = rng.uniform(32.0, extent_um - 32.0, size=batch)
        by = rng.uniform(32.0, extent_um - 32.0, size=batch)
        mask = _inside_tissue(bx, by, center=256.0, base=165.0)
        keep_x = bx[mask][:remaining]
        keep_y = by[mask][:remaining]
        cx_list.append(keep_x)
        cy_list.append(keep_y)
        remaining -= keep_x.shape[0]

    cell_x = np.concatenate(cx_list)
    cell_y = np.concatenate(cy_list)
    cell_radii = rng.uniform(4.2, 6.8, size=num_cells)
    nuc_radii = cell_radii * rng.uniform(0.45, 0.62, size=num_cells)
    cell_areas = np.pi * (cell_radii ** 2)
    nuc_areas = np.pi * (nuc_radii ** 2)

    # Generate transcripts (85% assigned to cells, 15% unassigned across silhouette)
    num_assigned = int(num_transcripts * 0.85)
    num_unassigned = num_transcripts - num_assigned

    assigned_cell_idx = rng.integers(0, num_cells, size=num_assigned)
    t_angle = rng.uniform(0.0, 2.0 * np.pi, size=num_assigned)
    t_rad = cell_radii[assigned_cell_idx] * np.sqrt(rng.uniform(0.0, 1.0, size=num_assigned))
    tx_assigned = np.clip(cell_x[assigned_cell_idx] + t_rad * np.cos(t_angle), 0.0, extent_um)
    ty_assigned = np.clip(cell_y[assigned_cell_idx] + t_rad * np.sin(t_angle), 0.0, extent_um)

    # Spatial gene enrichment by quadrant so top genes vary realistically across tissue regions
    qx = tx_assigned >= 256.0
    qy = ty_assigned >= 256.0
    gene_idx_assigned = np.empty(num_assigned, dtype=np.int32)
    for mask_q, base_idx in (
        ((~qx) & (~qy), 0),
        (qx & (~qy), 5),
        ((~qx) & qy, 10),
        (qx & qy, 15),
    ):
        cnt_q = int(np.sum(mask_q))
        if cnt_q == 0:
            continue
        is_enriched = rng.random(cnt_q) < 0.55
        enriched_pick = base_idx + rng.integers(0, 5, size=cnt_q)
        bg_pick = rng.integers(0, len(_PANEL_GENES), size=cnt_q)
        gene_idx_assigned[mask_q] = np.where(is_enriched, enriched_pick, bg_pick)

    # Unassigned background transcripts
    ux_list: list[np.ndarray] = []
    uy_list: list[np.ndarray] = []
    rem_u = num_unassigned
    while rem_u > 0:
        batch = max(rem_u * 2, 256)
        bx = rng.uniform(16.0, extent_um - 16.0, size=batch)
        by = rng.uniform(16.0, extent_um - 16.0, size=batch)
        mask = _inside_tissue(bx, by, center=256.0, base=175.0)
        kx = bx[mask][:rem_u]
        ky = by[mask][:rem_u]
        ux_list.append(kx)
        uy_list.append(ky)
        rem_u -= kx.shape[0]
    tx_unassigned = np.concatenate(ux_list) if ux_list else np.empty(0, dtype=np.float64)
    ty_unassigned = np.concatenate(uy_list) if uy_list else np.empty(0, dtype=np.float64)
    gene_idx_unassigned = rng.integers(0, len(_PANEL_GENES), size=num_unassigned, dtype=np.int32)

    tx_counts = np.bincount(assigned_cell_idx, minlength=num_cells)

    # Write cells.parquet
    cells_csv = xenium_dir / "_cells.tmp.csv"
    with cells_csv.open("w", encoding="utf-8") as fh:
        fh.write("cell_id,x_centroid,y_centroid,cell_area,nucleus_area,transcript_counts\n")
        lines = [
            f"cell_{i:05d},{cell_x[i]:.3f},{cell_y[i]:.3f},{cell_areas[i]:.2f},"
            f"{nuc_areas[i]:.2f},{int(tx_counts[i])}"
            for i in range(num_cells)
        ]
        fh.write("\n".join(lines) + "\n")
    _write_parquet_from_csv(
        con,
        cells_csv,
        "CAST(cell_id AS VARCHAR) AS cell_id, "
        "CAST(x_centroid AS DOUBLE) AS x_centroid, "
        "CAST(y_centroid AS DOUBLE) AS y_centroid, "
        "CAST(cell_area AS DOUBLE) AS cell_area, "
        "CAST(nucleus_area AS DOUBLE) AS nucleus_area, "
        "CAST(transcript_counts AS INTEGER) AS transcript_counts",
        xenium_dir / "cells.parquet",
    )
    cells_csv.unlink(missing_ok=True)

    # Write cell_boundaries.parquet and nucleus_boundaries.parquet (closed 8-vertex polygons)
    angles = np.linspace(0.0, 2.0 * np.pi, 8, endpoint=True)
    cos_a = np.cos(angles)
    sin_a = np.sin(angles)
    for out_name, radii in (
        ("cell_boundaries.parquet", cell_radii),
        ("nucleus_boundaries.parquet", nuc_radii),
    ):
        tmp_csv = xenium_dir / f"_{out_name}.tmp.csv"
        with tmp_csv.open("w", encoding="utf-8") as fh:
            fh.write("cell_id,vertex_x,vertex_y\n")
            chunk: list[str] = []
            for i in range(num_cells):
                cid = f"cell_{i:05d}"
                cx = cell_x[i]
                cy = cell_y[i]
                r = radii[i]
                for k in range(8):
                    chunk.append(f"{cid},{cx + r * cos_a[k]:.3f},{cy + r * sin_a[k]:.3f}")
                if len(chunk) >= 8_000:
                    fh.write("\n".join(chunk) + "\n")
                    chunk.clear()
            if chunk:
                fh.write("\n".join(chunk) + "\n")
        _write_parquet_from_csv(
            con,
            tmp_csv,
            "CAST(cell_id AS VARCHAR) AS cell_id, "
            "CAST(vertex_x AS DOUBLE) AS vertex_x, "
            "CAST(vertex_y AS DOUBLE) AS vertex_y",
            xenium_dir / out_name,
        )
        tmp_csv.unlink(missing_ok=True)

    # Write transcripts.parquet
    qvs = rng.uniform(15.0, 40.0, size=num_transcripts)
    tx_csv = xenium_dir / "_tx.tmp.csv"
    with tx_csv.open("w", encoding="utf-8") as fh:
        fh.write("transcript_id,cell_id,feature_name,x_location,y_location,qv\n")
        chunk = []
        for i in range(num_assigned):
            chunk.append(
                f"{i + 1},cell_{int(assigned_cell_idx[i]):05d},"
                f"{_PANEL_GENES[int(gene_idx_assigned[i])]},"
                f"{tx_assigned[i]:.3f},{ty_assigned[i]:.3f},{qvs[i]:.2f}"
            )
            if len(chunk) >= 10_000:
                fh.write("\n".join(chunk) + "\n")
                chunk.clear()
        for j in range(num_unassigned):
            tid = num_assigned + j + 1
            chunk.append(
                f"{tid},UNASSIGNED,{_PANEL_GENES[int(gene_idx_unassigned[j])]},"
                f"{tx_unassigned[j]:.3f},{ty_unassigned[j]:.3f},{qvs[num_assigned + j]:.2f}"
            )
            if len(chunk) >= 10_000:
                fh.write("\n".join(chunk) + "\n")
                chunk.clear()
        if chunk:
            fh.write("\n".join(chunk) + "\n")
    _write_parquet_from_csv(
        con,
        tx_csv,
        "CAST(transcript_id AS UBIGINT) AS transcript_id, "
        "CAST(cell_id AS VARCHAR) AS cell_id, "
        "CAST(feature_name AS VARCHAR) AS feature_name, "
        "CAST(x_location AS DOUBLE) AS x_location, "
        "CAST(y_location AS DOUBLE) AS y_location, "
        "CAST(qv AS DOUBLE) AS qv",
        xenium_dir / "transcripts.parquet",
    )
    tx_csv.unlink(missing_ok=True)

    # Render synthetic 2048x2048 DAPI and Membrane 16-bit OME-TIFFs aligned with cells
    grid_size = 512
    yy, xx = np.mgrid[0:grid_size, 0:grid_size]
    tissue_mask = _inside_tissue(xx.astype(np.float32), yy.astype(np.float32), center=256.0, base=172.0)

    dapi_small = np.where(tissue_mask, 420.0, 120.0).astype(np.float32)
    mem_small = np.where(tissue_mask, 680.0, 100.0).astype(np.float32)

    for i in range(num_cells):
        cx_i = int(round(cell_x[i]))
        cy_i = int(round(cell_y[i]))
        nr = max(2, int(round(nuc_radii[i])))
        cr = max(nr + 1, int(round(cell_radii[i])))
        y0, y1 = max(0, cy_i - cr - 1), min(grid_size, cy_i + cr + 2)
        x0, x1 = max(0, cx_i - cr - 1), min(grid_size, cx_i + cr + 2)
        if y1 <= y0 or x1 <= x0:
            continue
        dy = np.arange(y0, y1, dtype=np.float32)[:, None] - float(cell_y[i])
        dx = np.arange(x0, x1, dtype=np.float32)[None, :] - float(cell_x[i])
        dist2 = dx * dx + dy * dy
        nr2 = float(nuc_radii[i] ** 2)
        cr2 = float(cell_radii[i] ** 2)
        dapi_patch = 36_000.0 * np.exp(-dist2 / max(1.0, nr2 * 0.7))
        dapi_small[y0:y1, x0:x1] += dapi_patch
        dist = np.sqrt(dist2)
        ring = np.exp(-((dist - float(cell_radii[i])) ** 2) / 1.8) * 28_000.0
        mem_patch = np.where(dist2 <= cr2 * 1.35, ring, 0.0)
        mem_small[y0:y1, x0:x1] += mem_patch

    dapi_u16 = np.clip(dapi_small, 0, 65_535).astype(np.uint16)
    mem_u16 = np.clip(mem_small, 0, 65_535).astype(np.uint16)
    # Repeat 4x to reach 2048x2048 quickly (1 um -> 4 px at 0.25 um/px)
    dapi_2048 = np.repeat(np.repeat(dapi_u16, 4, axis=0), 4, axis=1)
    mem_2048 = np.repeat(np.repeat(mem_u16, 4, axis=0), 4, axis=1)

    morph_dir = xenium_dir / "morphology_focus"
    _write_two_level_ome_tiff(morph_dir / "morphology_focus_0000.ome.tif", dapi_2048)
    _write_two_level_ome_tiff(morph_dir / "morphology_focus_0001.ome.tif", mem_2048)


def _generate_visium_hd_demo(
    visium_dir: Path,
    *,
    rng: np.random.Generator,
    con: duckdb.DuckDBPyConnection,
) -> None:
    spatial_dir = visium_dir / "spatial"
    spatial_dir.mkdir(parents=True, exist_ok=True)

    (spatial_dir / "scalefactors_json.json").write_text(
        json.dumps(
            {
                "microns_per_pixel": 0.5,
                "tissue_hires_scalef": 0.25,
                "spot_diameter_fullres": 32.0,
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    # 512x512 synthetic H&E PNG matching fullres 2048x2048 at tissue_hires_scalef=0.25
    yy, xx = np.mgrid[0:512, 0:512]
    tmask = _inside_tissue(xx.astype(np.float32), yy.astype(np.float32), center=256.0, base=168.0)
    noise = rng.normal(0.0, 10.0, size=(512, 512))
    striation = 18.0 * np.sin(xx * 0.08 + yy * 0.05) * np.cos(yy * 0.07)

    r = np.where(tmask, 212.0 + striation + noise, 245.0)
    g = np.where(tmask, 132.0 + 0.6 * striation + noise, 244.0)
    b = np.where(tmask, 186.0 - 0.5 * striation + noise, 248.0)
    rgb = np.stack([np.clip(r, 0, 255), np.clip(g, 0, 255), np.clip(b, 0, 255)], axis=-1).astype(
        np.uint8
    )
    Image.fromarray(rgb, mode="RGB").save(spatial_dir / "tissue_hires_image.png")

    for res_name, grid_n, step_fullres in (
        ("square_008um", 64, 32.0),   # 4,096 bins
        ("square_016um", 32, 64.0),   # 1,024 bins
    ):
        pos_path = visium_dir / "binned_outputs" / res_name / "spatial" / "tissue_positions.parquet"
        pos_path.parent.mkdir(parents=True, exist_ok=True)
        if res_name == "square_016um":
            (pos_path.parent / "scalefactors_json.json").write_text(
                json.dumps(
                    {
                        "microns_per_pixel": 0.5,
                        "tissue_hires_scalef": 0.25,
                        "spot_diameter_fullres": 64.0,
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )
        tmp_csv = pos_path.with_suffix(".tmp.csv")
        with tmp_csv.open("w", encoding="utf-8") as fh:
            fh.write("barcode,in_tissue,array_row,array_col,pxl_row_in_fullres,pxl_col_in_fullres\n")
            lines: list[str] = []
            offset = step_fullres * 0.5
            for row in range(grid_n):
                py = offset + row * step_fullres
                for col in range(grid_n):
                    px = offset + col * step_fullres
                    in_t = 1 if bool(_inside_tissue(np.array(px / 4.0), np.array(py / 4.0), center=256.0, base=168.0)) else 0
                    lines.append(
                        f"s_{res_name}_{row:03d}_{col:03d},{in_t},{row},{col},{py:.2f},{px:.2f}"
                    )
            fh.write("\n".join(lines) + "\n")
        _write_parquet_from_csv(
            con,
            tmp_csv,
            "CAST(barcode AS VARCHAR) AS barcode, "
            "CAST(in_tissue AS INTEGER) AS in_tissue, "
            "CAST(array_row AS INTEGER) AS array_row, "
            "CAST(array_col AS INTEGER) AS array_col, "
            "CAST(pxl_row_in_fullres AS DOUBLE) AS pxl_row_in_fullres, "
            "CAST(pxl_col_in_fullres AS DOUBLE) AS pxl_col_in_fullres",
            pos_path,
        )
        tmp_csv.unlink(missing_ok=True)


def ensure_demo_datasets(
    base_dir: Path,
    *,
    num_transcripts: int = 100_000,
    num_cells: int = 2_500,
) -> Path:
    """Idempotently generate deterministic Xenium and Visium HD demo datasets."""
    if num_transcripts < 1 or num_cells < 1:
        raise ValueError("num_transcripts and num_cells must be positive integers")

    target_dir = Path(base_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    marker_path = target_dir / _DEMO_MARKER
    if _marker_matches(marker_path, target_dir, num_transcripts, num_cells):
        return target_dir

    rng = np.random.default_rng(42)
    con = duckdb.connect(":memory:")
    try:
        _generate_xenium_demo(
            target_dir / "demo_xenium_run",
            num_transcripts=num_transcripts,
            num_cells=num_cells,
            rng=rng,
            con=con,
        )
        _generate_visium_hd_demo(
            target_dir / "demo_visium_hd",
            rng=rng,
            con=con,
        )
    finally:
        con.close()

    marker_path.write_text(
        json.dumps(
            {
                "version": _DEMO_VERSION,
                "num_transcripts": num_transcripts,
                "num_cells": num_cells,
                "panel_genes": list(_PANEL_GENES),
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    return target_dir
