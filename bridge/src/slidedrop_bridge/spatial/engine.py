from __future__ import annotations

import json
import math
import threading
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Literal

import duckdb
import numpy as np

from slidedrop_bridge.binary import pack_boundaries, pack_spots, pack_transcripts
from slidedrop_bridge.models import (
    SpatialGeneInfo,
    SpatialPaths,
    SpatialPickResult,
    SpatialSummary,
    TopGeneCount,
)

DEFAULT_MAX_POINTS = 250_000
DEFAULT_MAX_CELLS = 15_000
DEFAULT_MAX_SPOTS = 150_000

_UNCALIBRATED_WARNING = (
    "Uncalibrated slide — micron-to-pixel scale unavailable "
    "(missing experiment.xenium pixel_size and slide MPP)."
)
_CSV_GZ_HINT = (
    "transcripts.parquet not found; only transcripts.csv.gz is present. "
    "Convert once with DuckDB: "
    "COPY (SELECT * FROM read_csv_auto('transcripts.csv.gz')) "
    "TO 'transcripts.parquet' (FORMAT PARQUET);"
)

_EMPTY_F4 = np.empty(0, dtype="<f4")
_EMPTY_U2 = np.empty(0, dtype="<u2")
_EMPTY_U1 = np.empty(0, dtype="u1")
_EMPTY_OFFSETS = np.array([0], dtype="<u4")

_MAX_GENE_ID = 65_535


def _is_pos_finite(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    fval = float(value)
    return math.isfinite(fval) and fval > 0.0


def _decode_text(value: Any) -> str:
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", errors="replace")
    if isinstance(value, memoryview):
        return value.tobytes().decode("utf-8", errors="replace")
    return str(value)


def _sql_quote_path(path: Path) -> str:
    resolved = path.resolve(strict=False)
    escaped = str(resolved).replace("\\", "/").replace("'", "''")
    return f"'{escaped}'"


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _empty_transcripts(total: int = 0, subsampled: bool = False) -> bytes:
    return pack_transcripts(_EMPTY_F4, _EMPTY_F4, _EMPTY_U2, total, subsampled=subsampled)


def _empty_boundaries(truncated: bool = False) -> bytes:
    return pack_boundaries(_EMPTY_OFFSETS, _EMPTY_F4, truncated=truncated)


def _empty_spots(
    total: int = 0,
    subsampled: bool = False,
    is_square_bin: bool = False,
    spot_radius_px: float = 0.0,
) -> bytes:
    return pack_spots(
        _EMPTY_F4,
        _EMPTY_F4,
        _EMPTY_U1,
        total,
        spot_radius_px=spot_radius_px,
        subsampled=subsampled,
        is_square_bin=is_square_bin,
    )


def _csv_has_header(path: Path) -> bool:
    try:
        with path.open("r", encoding="utf-8", errors="replace") as fh:
            first_line = fh.readline().lower()
    except OSError:
        return True
    return "barcode" in first_line or "pxl_row" in first_line or "pxl_col" in first_line


def _table_expr(
    path: Path,
    *,
    is_positions: bool = False,
    file_row_number: bool = False,
) -> str:
    quoted = _sql_quote_path(path)
    suffix = path.suffix.lower()
    if suffix == ".parquet":
        if file_row_number:
            return f"read_parquet({quoted}, file_row_number=true)"
        return f"read_parquet({quoted})"
    if is_positions and not _csv_has_header(path):
        return (
            f"read_csv_auto({quoted}, header=false, columns={{"
            "'barcode': 'VARCHAR', "
            "'in_tissue': 'INTEGER', "
            "'array_row': 'INTEGER', "
            "'array_col': 'INTEGER', "
            "'pxl_row_in_fullres': 'DOUBLE', "
            "'pxl_col_in_fullres': 'DOUBLE'"
            "})"
        )
    return f"read_csv_auto({quoted}, header=true)"


def _describe_columns(con: duckdb.DuckDBPyConnection, table_sql: str) -> dict[str, str]:
    rows = con.execute(f"DESCRIBE SELECT * FROM {table_sql} LIMIT 0").fetchall()
    return {str(row[0]): str(row[1]).upper() for row in rows}


def _read_json(path: Path | None) -> dict[str, Any]:
    if path is None or not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError, ValueError):
        return {}


class SpatialDatasetEngine:
    """Thread-safe DuckDB Parquet/CSV spatial query engine for Xenium and Visium/HD."""

    def __init__(
        self,
        spatial: SpatialPaths,
        slide_mpp_x: float | None = None,
        slide_mpp_y: float | None = None,
    ) -> None:
        self._spatial = spatial
        self._slide_mpp_x = slide_mpp_x
        self._slide_mpp_y = slide_mpp_y
        self._lock = threading.Lock()
        self._closed = False

        self._summary_cache: SpatialSummary | None = None
        self._mpp_x: float | None = None
        self._mpp_y: float | None = None
        self._calibrated = False

        # Cached Xenium transcript metadata
        self._tx_cols: dict[str, str] = {}
        self._gene_col: str | None = None
        self._gene_is_blob = False
        self._gene_raw_to_id: dict[bytes | str, int] = {}
        self._gene_id_to_raw: dict[int, bytes | str] = {}
        self._genes: list[SpatialGeneInfo] = []

        # Cached Visium scalefactors
        self._global_scalefactors: dict[str, Any] = {}
        self._res_spot_radius_px: dict[str, float] = {}

        self._init_calibration_and_scalefactors()

    def _init_calibration_and_scalefactors(self) -> None:
        if self._spatial.kind == "xenium":
            exp = _read_json(self._spatial.experiment_xenium)
            pixel_size = exp.get("pixel_size")
            if _is_pos_finite(pixel_size):
                ps = float(pixel_size)
                self._mpp_x = ps
                self._mpp_y = ps
                self._calibrated = True
            elif _is_pos_finite(self._slide_mpp_x):
                mx = float(self._slide_mpp_x)
                my = float(self._slide_mpp_y) if _is_pos_finite(self._slide_mpp_y) else mx
                self._mpp_x = mx
                self._mpp_y = my
                self._calibrated = True
            else:
                self._mpp_x = None
                self._mpp_y = None
                self._calibrated = False
        else:
            self._global_scalefactors = _read_json(self._spatial.scalefactors_json)
            mpp_raw = self._global_scalefactors.get("microns_per_pixel")
            if _is_pos_finite(mpp_raw):
                scale = self._scale_factor()
                self._mpp_x = float(mpp_raw) / scale
                self._mpp_y = float(mpp_raw) / scale
            elif _is_pos_finite(self._slide_mpp_x):
                mx = float(self._slide_mpp_x)
                my = float(self._slide_mpp_y) if _is_pos_finite(self._slide_mpp_y) else mx
                self._mpp_x = mx
                self._mpp_y = my
            self._calibrated = True

    def _connect(self) -> duckdb.DuckDBPyConnection:
        return duckdb.connect(":memory:")

    def _scale_factor(self) -> float:
        raw = self._spatial.scale_factor_to_image
        return float(raw) if _is_pos_finite(raw) else 1.0

    def _sorted_resolutions(self) -> list[str]:
        return sorted(self._spatial.tissue_positions_paths.keys())

    def _default_resolution(self) -> str | None:
        res_map = self._spatial.tissue_positions_paths
        if not res_map:
            return None
        if "square_008um" in res_map:
            return "square_008um"
        if "square_016um" in res_map:
            return "square_016um"
        return sorted(res_map.keys())[0]

    def _resolve_resolution(self, bin_resolution: str | None) -> str | None:
        if bin_resolution is None or bin_resolution == "":
            return self._default_resolution()
        if bin_resolution in self._spatial.tissue_positions_paths:
            return bin_resolution
        return None

    def _is_square_bin(self, resolution: str | None) -> bool:
        return self._spatial.kind == "visium-hd" or (
            bool(resolution) and resolution.startswith("square_")
        )

    def _spot_radius_px(self, resolution: str) -> float:
        with self._lock:
            cached = self._res_spot_radius_px.get(resolution)
            if cached is not None:
                return cached

        pos_path = self._spatial.tissue_positions_paths[resolution]
        local_sf = _read_json(pos_path.parent / "scalefactors_json.json")
        diameter = local_sf.get("spot_diameter_fullres")
        if not _is_pos_finite(diameter):
            diameter = self._global_scalefactors.get("spot_diameter_fullres")
        radius = (float(diameter) * self._scale_factor() / 2.0) if _is_pos_finite(diameter) else 0.0

        with self._lock:
            self._res_spot_radius_px[resolution] = radius
        return radius

    def _ensure_xenium_summary_locked(self) -> SpatialSummary:
        if self._summary_cache is not None:
            return self._summary_cache

        warnings: list[str] = []
        if not self._calibrated:
            warnings.append(_UNCALIBRATED_WARNING)

        tx_path = self._spatial.transcripts_parquet
        has_tx_file = tx_path is not None and tx_path.is_file()
        has_csv_gz = (
            self._spatial.transcripts_csv_gz is not None
            and self._spatial.transcripts_csv_gz.is_file()
        )
        if not has_tx_file and has_csv_gz:
            warnings.append(_CSV_GZ_HINT)

        cb_path = self._spatial.cell_boundaries_parquet
        has_cb = cb_path is not None and cb_path.is_file()
        nb_path = self._spatial.nucleus_boundaries_parquet
        has_nb = nb_path is not None and nb_path.is_file()
        cells_path = self._spatial.cells_parquet
        has_cells = cells_path is not None and cells_path.is_file()

        total_transcripts = 0
        total_cells = 0
        genes: list[SpatialGeneInfo] = []

        has_any_xenium_data = has_tx_file or has_cb or has_nb or has_cells
        if self._calibrated and has_any_xenium_data:
            con = self._connect()
            try:
                if has_tx_file and tx_path is not None:
                    tx_tbl = _table_expr(tx_path)
                    cols = _describe_columns(con, tx_tbl)
                    self._tx_cols = cols
                    gene_col = (
                        "feature_name"
                        if "feature_name" in cols
                        else ("gene" if "gene" in cols else None)
                    )
                    self._gene_col = gene_col
                    self._gene_is_blob = bool(gene_col and "BLOB" in cols[gene_col])

                    count_row = con.execute(f"SELECT COUNT(*) FROM {tx_tbl}").fetchone()
                    total_transcripts = int(count_row[0]) if count_row else 0

                    if gene_col is not None:
                        gi = _quote_ident(gene_col)
                        grows = con.execute(
                            f"SELECT {gi}, COUNT(*) AS cnt FROM {tx_tbl} "
                            f"WHERE {gi} IS NOT NULL "
                            f"GROUP BY {gi} "
                            f"ORDER BY cnt DESC, {gi} ASC"
                        ).fetchall()
                        raw_to_id: dict[bytes | str, int] = {}
                        id_to_raw: dict[int, bytes | str] = {}
                        for idx, (raw_name, cnt) in enumerate(grows):
                            if idx > _MAX_GENE_ID:
                                break
                            key: bytes | str = (
                                bytes(raw_name)
                                if isinstance(raw_name, (bytes, bytearray, memoryview))
                                else str(raw_name)
                            )
                            raw_to_id[key] = idx
                            id_to_raw[idx] = key
                            genes.append(
                                SpatialGeneInfo(id=idx, name=_decode_text(key), count=int(cnt))
                            )
                        self._gene_raw_to_id = raw_to_id
                        self._gene_id_to_raw = id_to_raw
                        self._genes = genes

                if has_cells and cells_path is not None:
                    cells_tbl = _table_expr(cells_path)
                    crow = con.execute(f"SELECT COUNT(*) FROM {cells_tbl}").fetchone()
                    total_cells = int(crow[0]) if crow else 0
                elif has_cb and cb_path is not None:
                    cb_tbl = _table_expr(cb_path)
                    cb_cols = _describe_columns(con, cb_tbl)
                    if "cell_id" in cb_cols:
                        crow = con.execute(
                            f"SELECT COUNT(DISTINCT {_quote_ident('cell_id')}) FROM {cb_tbl}"
                        ).fetchone()
                        total_cells = int(crow[0]) if crow else 0
            finally:
                con.close()

        summary = SpatialSummary(
            kind="xenium",
            available=self._calibrated and has_any_xenium_data,
            warning=" ".join(warnings) if warnings else None,
            has_transcripts=has_tx_file,
            has_cell_boundaries=has_cb,
            has_nucleus_boundaries=has_nb,
            has_spots=False,
            total_transcripts=total_transcripts,
            total_cells=total_cells,
            total_spots=0,
            mpp_x=self._mpp_x,
            mpp_y=self._mpp_y,
            genes=genes,
        )
        self._summary_cache = summary
        return summary

    def _ensure_visium_summary_locked(self) -> SpatialSummary:
        if self._summary_cache is not None:
            return self._summary_cache

        resolutions = self._sorted_resolutions()
        active_res = self._default_resolution()
        valid_active = (
            active_res is not None
            and self._spatial.tissue_positions_paths[active_res].is_file()
        )
        total_spots = 0
        warning: str | None = None

        if valid_active and active_res is not None:
            pos_path = self._spatial.tissue_positions_paths[active_res]
            tbl = _table_expr(pos_path, is_positions=True)
            con = self._connect()
            try:
                row = con.execute(f"SELECT COUNT(*) FROM {tbl}").fetchone()
                total_spots = int(row[0]) if row else 0
            finally:
                con.close()
        else:
            warning = "No tissue positions file found for Visium dataset."

        summary = SpatialSummary(
            kind=self._spatial.kind,
            available=valid_active,
            warning=warning,
            has_spots=valid_active,
            total_spots=total_spots,
            mpp_x=self._mpp_x,
            mpp_y=self._mpp_y,
            bin_resolutions=resolutions if resolutions else None,
            active_bin_resolution=active_res,
            genes=[],
        )
        self._summary_cache = summary
        return summary

    def summary(self) -> SpatialSummary:
        with self._lock:
            if self._closed:
                return SpatialSummary(kind=self._spatial.kind, available=False, warning="Engine closed.")
            if self._spatial.kind == "xenium":
                return self._ensure_xenium_summary_locked()
            return self._ensure_visium_summary_locked()

    def query_transcripts(
        self,
        xmin: float,
        ymin: float,
        xmax: float,
        ymax: float,
        gene_ids: Sequence[int] | None = None,
        min_qv: float = 0.0,
        max_points: int = DEFAULT_MAX_POINTS,
    ) -> bytes:
        if self._spatial.kind != "xenium":
            return _empty_transcripts()
        if not all(math.isfinite(v) for v in (xmin, ymin, xmax, ymax, min_qv)):
            return _empty_transcripts()
        if xmax < xmin or ymax < ymin:
            return _empty_transcripts()

        summary = self.summary()
        if not summary.available or not summary.has_transcripts:
            return _empty_transcripts()
        tx_path = self._spatial.transcripts_parquet
        if tx_path is None or not tx_path.is_file():
            return _empty_transcripts()

        mpp_x = self._mpp_x
        mpp_y = self._mpp_y
        if not _is_pos_finite(mpp_x) or not _is_pos_finite(mpp_y):
            return _empty_transcripts()
        assert mpp_x is not None and mpp_y is not None

        with self._lock:
            if self._closed:
                return _empty_transcripts()
            tx_cols = dict(self._tx_cols)
            gene_col = self._gene_col
            gene_raw_to_id = dict(self._gene_raw_to_id)
            gene_id_to_raw = dict(self._gene_id_to_raw)

        if "x_location" not in tx_cols or "y_location" not in tx_cols:
            return _empty_transcripts()

        x_ident = _quote_ident("x_location")
        y_ident = _quote_ident("y_location")
        gene_ident = _quote_ident(gene_col) if gene_col else None

        clauses = [
            f"{x_ident} BETWEEN ? AND ?",
            f"{y_ident} BETWEEN ? AND ?",
        ]
        params: list[Any] = [xmin * mpp_x, xmax * mpp_x, ymin * mpp_y, ymax * mpp_y]

        if gene_ident is not None:
            clauses.append(f"{gene_ident} IS NOT NULL")

        if gene_ids is not None:
            if gene_ident is None:
                return _empty_transcripts()
            selected_raw: list[bytes | str] = []
            seen: set[int] = set()
            for gid in gene_ids:
                int_id = int(gid)
                if int_id in seen:
                    continue
                seen.add(int_id)
                raw_val = gene_id_to_raw.get(int_id)
                if raw_val is not None:
                    selected_raw.append(raw_val)
            if not selected_raw:
                return _empty_transcripts()
            placeholders = ", ".join("?" for _ in selected_raw)
            clauses.append(f"{gene_ident} IN ({placeholders})")
            params.extend(selected_raw)

        if min_qv > 0.0 and "qv" in tx_cols:
            clauses.append(f"CAST({_quote_ident('qv')} AS DOUBLE) >= ?")
            params.append(float(min_qv))

        where_sql = " AND ".join(clauses)
        tx_tbl = _table_expr(tx_path)

        con = self._connect()
        try:
            count_row = con.execute(
                f"SELECT COUNT(*) FROM {tx_tbl} WHERE {where_sql}",
                params,
            ).fetchone()
            total = int(count_row[0]) if count_row else 0
            if total == 0:
                return _empty_transcripts(0, subsampled=False)
            if max_points <= 0:
                return _empty_transcripts(total, subsampled=True)

            subsampled = total > max_points
            select_gene = f", {gene_ident} AS _gene" if gene_ident is not None else ""
            if subsampled:
                stride = max(2, math.ceil(total / max_points))
                if "transcript_id" in tx_cols:
                    hash_expr = f"hash({_quote_ident('transcript_id')})"
                elif gene_ident is not None:
                    hash_expr = f"hash({x_ident}, {y_ident}, {gene_ident})"
                else:
                    hash_expr = f"hash({x_ident}, {y_ident})"
                sql = (
                    f"SELECT {x_ident} AS _x, {y_ident} AS _y{select_gene} "
                    f"FROM {tx_tbl} "
                    f"WHERE {where_sql} AND ({hash_expr} % CAST(? AS UBIGINT)) = 0 "
                    f"LIMIT {int(max_points)}"
                )
                query_params = [*params, stride]
            else:
                sql = (
                    f"SELECT {x_ident} AS _x, {y_ident} AS _y{select_gene} "
                    f"FROM {tx_tbl} WHERE {where_sql}"
                )
                query_params = params

            cols_np = con.execute(sql, query_params).fetchnumpy()
        finally:
            con.close()

        raw_x = np.asarray(cols_np["_x"], dtype=np.float64)
        raw_y = np.asarray(cols_np["_y"], dtype=np.float64)
        n = raw_x.shape[0]
        if n == 0:
            return _empty_transcripts(total, subsampled=subsampled)

        if gene_ident is not None:
            raw_genes = cols_np["_gene"].tolist()
            mapped_ids = np.empty(n, dtype="<u2")
            keep = np.ones(n, dtype=bool)
            for i, gval in enumerate(raw_genes):
                key: bytes | str = (
                    bytes(gval)
                    if isinstance(gval, (bytes, bytearray, memoryview))
                    else str(gval)
                )
                gid_opt = gene_raw_to_id.get(key)
                if gid_opt is None:
                    keep[i] = False
                else:
                    mapped_ids[i] = gid_opt
            if not bool(np.all(keep)):
                raw_x = raw_x[keep]
                raw_y = raw_y[keep]
                mapped_ids = mapped_ids[keep]
        else:
            mapped_ids = np.zeros(n, dtype="<u2")

        x_px = np.ascontiguousarray(raw_x / mpp_x, dtype="<f4")
        y_px = np.ascontiguousarray(raw_y / mpp_y, dtype="<f4")
        return pack_transcripts(x_px, y_px, mapped_ids, total_in_viewport=total, subsampled=subsampled)

    def query_boundaries(
        self,
        kind: Literal["cell", "nucleus"],
        xmin: float,
        ymin: float,
        xmax: float,
        ymax: float,
        max_cells: int = DEFAULT_MAX_CELLS,
    ) -> bytes:
        if self._spatial.kind != "xenium":
            return _empty_boundaries()
        if not all(math.isfinite(v) for v in (xmin, ymin, xmax, ymax)):
            return _empty_boundaries()
        if xmax < xmin or ymax < ymin:
            return _empty_boundaries()

        summary = self.summary()
        if not summary.available:
            return _empty_boundaries()

        path = (
            self._spatial.cell_boundaries_parquet
            if kind == "cell"
            else self._spatial.nucleus_boundaries_parquet
        )
        if path is None or not path.is_file():
            return _empty_boundaries()

        mpp_x = self._mpp_x
        mpp_y = self._mpp_y
        if not _is_pos_finite(mpp_x) or not _is_pos_finite(mpp_y):
            return _empty_boundaries()
        assert mpp_x is not None and mpp_y is not None

        with self._lock:
            if self._closed:
                return _empty_boundaries()

        tbl = _table_expr(path, file_row_number=True)
        bbox_params = [xmin * mpp_x, xmax * mpp_x, ymin * mpp_y, ymax * mpp_y]

        con = self._connect()
        try:
            cols = _describe_columns(con, tbl)
            if not {"cell_id", "vertex_x", "vertex_y"}.issubset(cols.keys()):
                return _empty_boundaries()

            cid = _quote_ident("cell_id")
            vx = _quote_ident("vertex_x")
            vy = _quote_ident("vertex_y")
            has_label = "label_id" in cols
            label_ident = _quote_ident("label_id") if has_label else None

            cnt_row = con.execute(
                f"SELECT COUNT(DISTINCT {cid}) FROM {tbl} "
                f"WHERE {vx} BETWEEN ? AND ? AND {vy} BETWEEN ? AND ?",
                bbox_params,
            ).fetchone()
            total_cells = int(cnt_row[0]) if cnt_row else 0
            if total_cells == 0:
                return _empty_boundaries(truncated=False)
            if max_cells <= 0:
                return _empty_boundaries(truncated=True)

            truncated = total_cells > max_cells
            group_col_sql = f", b.{label_ident} AS _lid" if label_ident else ""
            order_sql = (
                f"b.{cid}, b.{label_ident}, b.file_row_number"
                if label_ident
                else f"b.{cid}, b.file_row_number"
            )

            if truncated:
                stride = max(2, math.ceil(total_cells / max_cells))
                sql = (
                    f"WITH matching AS ("
                    f"  SELECT DISTINCT {cid} AS _cid FROM {tbl} "
                    f"  WHERE {vx} BETWEEN ? AND ? AND {vy} BETWEEN ? AND ?"
                    f"), sampled AS ("
                    f"  SELECT _cid FROM matching "
                    f"  WHERE (hash(_cid) % CAST(? AS UBIGINT)) = 0 "
                    f"  LIMIT {int(max_cells)}"
                    f") "
                    f"SELECT b.{cid} AS _cid{group_col_sql}, b.{vx} AS _vx, b.{vy} AS _vy "
                    f"FROM {tbl} AS b "
                    f"INNER JOIN sampled AS s ON b.{cid} = s._cid "
                    f"ORDER BY {order_sql}"
                )
                query_params = [*bbox_params, stride]
            else:
                sql = (
                    f"WITH matching AS ("
                    f"  SELECT DISTINCT {cid} AS _cid FROM {tbl} "
                    f"  WHERE {vx} BETWEEN ? AND ? AND {vy} BETWEEN ? AND ?"
                    f") "
                    f"SELECT b.{cid} AS _cid{group_col_sql}, b.{vx} AS _vx, b.{vy} AS _vy "
                    f"FROM {tbl} AS b "
                    f"INNER JOIN matching AS m ON b.{cid} = m._cid "
                    f"ORDER BY {order_sql}"
                )
                query_params = bbox_params

            rows = con.execute(sql, query_params).fetchall()
        finally:
            con.close()

        if not rows:
            return _empty_boundaries(truncated=truncated)

        offsets_list: list[int] = [0]
        xy_list: list[float] = []
        prev_key: tuple[Any, ...] | None = None
        vertex_idx = 0

        for row in rows:
            if has_label:
                key = (row[0], row[1])
                x_val, y_val = float(row[2]), float(row[3])
            else:
                key = (row[0],)
                x_val, y_val = float(row[1]), float(row[2])

            if prev_key is not None and key != prev_key:
                offsets_list.append(vertex_idx)
            prev_key = key
            xy_list.append(x_val / mpp_x)
            xy_list.append(y_val / mpp_y)
            vertex_idx += 1

        offsets_list.append(vertex_idx)
        offsets_arr = np.asarray(offsets_list, dtype="<u4")
        xy_arr = np.asarray(xy_list, dtype="<f4")
        return pack_boundaries(offsets_arr, xy_arr, truncated=truncated)

    def query_spots(
        self,
        xmin: float,
        ymin: float,
        xmax: float,
        ymax: float,
        in_tissue_only: bool = True,
        bin_resolution: str | None = None,
        max_spots: int = DEFAULT_MAX_SPOTS,
    ) -> bytes:
        if self._spatial.kind not in ("visium", "visium-hd"):
            return _empty_spots()
        if not all(math.isfinite(v) for v in (xmin, ymin, xmax, ymax)):
            return _empty_spots()
        if xmax < xmin or ymax < ymin:
            return _empty_spots()

        resolved_res = self._resolve_resolution(bin_resolution)
        is_sq = self._is_square_bin(resolved_res if resolved_res is not None else bin_resolution)
        if resolved_res is None:
            return _empty_spots(is_square_bin=is_sq)

        pos_path = self._spatial.tissue_positions_paths[resolved_res]
        if not pos_path.is_file():
            return _empty_spots(is_square_bin=is_sq)

        with self._lock:
            if self._closed:
                return _empty_spots(is_square_bin=is_sq)

        scale = self._scale_factor()
        spot_radius_px = self._spot_radius_px(resolved_res)
        tbl = _table_expr(pos_path, is_positions=True)

        con = self._connect()
        try:
            cols = _describe_columns(con, tbl)
            if not {"pxl_col_in_fullres", "pxl_row_in_fullres"}.issubset(cols.keys()):
                return _empty_spots(is_square_bin=is_sq, spot_radius_px=spot_radius_px)

            col_x = _quote_ident("pxl_col_in_fullres")
            col_y = _quote_ident("pxl_row_in_fullres")
            has_in_tissue = "in_tissue" in cols
            col_tissue = _quote_ident("in_tissue") if has_in_tissue else None
            col_barcode = _quote_ident("barcode") if "barcode" in cols else None

            clauses = [
                f"CAST({col_x} AS DOUBLE) BETWEEN ? AND ?",
                f"CAST({col_y} AS DOUBLE) BETWEEN ? AND ?",
            ]
            params: list[Any] = [xmin / scale, xmax / scale, ymin / scale, ymax / scale]

            if in_tissue_only and col_tissue is not None:
                clauses.append(f"CAST({col_tissue} AS INTEGER) = 1")

            where_sql = " AND ".join(clauses)
            cnt_row = con.execute(f"SELECT COUNT(*) FROM {tbl} WHERE {where_sql}", params).fetchone()
            total = int(cnt_row[0]) if cnt_row else 0
            if total == 0:
                return _empty_spots(
                    0, subsampled=False, is_square_bin=is_sq, spot_radius_px=spot_radius_px
                )
            if max_spots <= 0:
                return _empty_spots(
                    total, subsampled=True, is_square_bin=is_sq, spot_radius_px=spot_radius_px
                )

            subsampled = total > max_spots
            tissue_expr = f"CAST({col_tissue} AS INTEGER)" if col_tissue else "1"
            if subsampled:
                stride = max(2, math.ceil(total / max_spots))
                hash_expr = (
                    f"hash({col_barcode})"
                    if col_barcode is not None
                    else f"hash({col_x}, {col_y})"
                )
                sql = (
                    f"SELECT CAST({col_x} AS DOUBLE) AS _x, "
                    f"CAST({col_y} AS DOUBLE) AS _y, "
                    f"{tissue_expr} AS _in_tissue "
                    f"FROM {tbl} "
                    f"WHERE {where_sql} AND ({hash_expr} % CAST(? AS UBIGINT)) = 0 "
                    f"LIMIT {int(max_spots)}"
                )
                query_params = [*params, stride]
            else:
                sql = (
                    f"SELECT CAST({col_x} AS DOUBLE) AS _x, "
                    f"CAST({col_y} AS DOUBLE) AS _y, "
                    f"{tissue_expr} AS _in_tissue "
                    f"FROM {tbl} WHERE {where_sql}"
                )
                query_params = params

            cols_np = con.execute(sql, query_params).fetchnumpy()
        finally:
            con.close()

        raw_x = np.asarray(cols_np["_x"], dtype=np.float64)
        raw_y = np.asarray(cols_np["_y"], dtype=np.float64)
        raw_tissue = np.asarray(cols_np["_in_tissue"], dtype=np.int64)
        if raw_x.shape[0] == 0:
            return _empty_spots(
                total, subsampled=subsampled, is_square_bin=is_sq, spot_radius_px=spot_radius_px
            )

        x_px = np.ascontiguousarray(raw_x * scale, dtype="<f4")
        y_px = np.ascontiguousarray(raw_y * scale, dtype="<f4")
        in_tissue_arr = np.ascontiguousarray((raw_tissue != 0).astype(np.uint8), dtype="u1")
        return pack_spots(
            x_px,
            y_px,
            in_tissue_arr,
            total_in_viewport=total,
            spot_radius_px=spot_radius_px,
            subsampled=subsampled,
            is_square_bin=is_sq,
        )

    def pick(
        self,
        x: float,
        y: float,
        radius_px: float = 32.0,
        bin_resolution: str | None = None,
    ) -> SpatialPickResult:
        if not all(math.isfinite(v) for v in (x, y, radius_px)) or radius_px < 0.0:
            return SpatialPickResult(kind="none", x=x if math.isfinite(x) else 0.0, y=y if math.isfinite(y) else 0.0)

        with self._lock:
            if self._closed:
                return SpatialPickResult(kind="none", x=x, y=y)

        if self._spatial.kind == "xenium":
            return self._pick_xenium(x, y, radius_px)
        return self._pick_visium(x, y, radius_px, bin_resolution)

    def _pick_xenium(self, x: float, y: float, radius_px: float) -> SpatialPickResult:
        summary = self.summary()
        if not summary.available:
            return SpatialPickResult(kind="none", x=x, y=y)
        cells_path = self._spatial.cells_parquet
        if cells_path is None or not cells_path.is_file():
            return SpatialPickResult(kind="none", x=x, y=y)

        mpp_x = self._mpp_x
        mpp_y = self._mpp_y
        if not _is_pos_finite(mpp_x) or not _is_pos_finite(mpp_y):
            return SpatialPickResult(kind="none", x=x, y=y)
        assert mpp_x is not None and mpp_y is not None

        x_um = x * mpp_x
        y_um = y * mpp_y
        rx_um = radius_px * mpp_x
        ry_um = radius_px * mpp_y

        cells_tbl = _table_expr(cells_path)
        con = self._connect()
        try:
            cols = _describe_columns(con, cells_tbl)
            if not {"cell_id", "x_centroid", "y_centroid"}.issubset(cols.keys()):
                return SpatialPickResult(kind="none", x=x, y=y)

            cid = _quote_ident("cell_id")
            xc = _quote_ident("x_centroid")
            yc = _quote_ident("y_centroid")
            area_sql = _quote_ident("cell_area") if "cell_area" in cols else "NULL"
            nuc_sql = _quote_ident("nucleus_area") if "nucleus_area" in cols else "NULL"
            cnt_sql = _quote_ident("transcript_counts") if "transcript_counts" in cols else "NULL"

            row = con.execute(
                f"SELECT {cid}, {xc}, {yc}, {area_sql}, {nuc_sql}, {cnt_sql}, "
                f"SQRT(POWER({xc} / ? - ?, 2) + POWER({yc} / ? - ?, 2)) AS _dist_px "
                f"FROM {cells_tbl} "
                f"WHERE {xc} BETWEEN ? AND ? AND {yc} BETWEEN ? AND ? "
                f"ORDER BY _dist_px ASC LIMIT 1",
                [
                    mpp_x,
                    x,
                    mpp_y,
                    y,
                    x_um - rx_um,
                    x_um + rx_um,
                    y_um - ry_um,
                    y_um + ry_um,
                ],
            ).fetchone()

            if row is None:
                return SpatialPickResult(kind="none", x=x, y=y)

            raw_cid, cx_um, cy_um, cell_area, nuc_area, tx_count, dist_px = row
            if float(dist_px) > radius_px:
                return SpatialPickResult(kind="none", x=x, y=y)

            top_genes: list[TopGeneCount] | None = None
            tx_path = self._spatial.transcripts_parquet
            if tx_path is not None and tx_path.is_file():
                tx_tbl = _table_expr(tx_path)
                tx_cols = _describe_columns(con, tx_tbl)
                gene_col = (
                    "feature_name"
                    if "feature_name" in tx_cols
                    else ("gene" if "gene" in tx_cols else None)
                )
                if (
                    gene_col is not None
                    and "cell_id" in tx_cols
                    and "x_location" in tx_cols
                    and "y_location" in tx_cols
                ):
                    tx_cid_is_blob = "BLOB" in tx_cols["cell_id"]
                    cid_str = _decode_text(raw_cid)
                    cid_param: Any = cid_str.encode("utf-8") if tx_cid_is_blob else cid_str
                    win_um = (
                        max(100.0, math.sqrt(float(cell_area)) * 4.0)
                        if _is_pos_finite(cell_area)
                        else 100.0
                    )
                    gi = _quote_ident(gene_col)
                    tci = _quote_ident("cell_id")
                    txi = _quote_ident("x_location")
                    tyi = _quote_ident("y_location")
                    grows = con.execute(
                        f"SELECT {gi}, COUNT(*) AS cnt FROM {tx_tbl} "
                        f"WHERE {tci} = ? AND {txi} BETWEEN ? AND ? AND {tyi} BETWEEN ? AND ? "
                        f"AND {gi} IS NOT NULL "
                        f"GROUP BY {gi} "
                        f"ORDER BY cnt DESC, {gi} ASC "
                        f"LIMIT 10",
                        [
                            cid_param,
                            float(cx_um) - win_um,
                            float(cx_um) + win_um,
                            float(cy_um) - win_um,
                            float(cy_um) + win_um,
                        ],
                    ).fetchall()
                    top_genes = [
                        TopGeneCount(name=_decode_text(gname), count=int(gcnt))
                        for gname, gcnt in grows
                    ]
        finally:
            con.close()

        return SpatialPickResult(
            kind="cell",
            id=_decode_text(raw_cid),
            x=float(cx_um) / mpp_x,
            y=float(cy_um) / mpp_y,
            distance_px=float(dist_px),
            cell_area_um2=float(cell_area) if cell_area is not None else None,
            nucleus_area_um2=float(nuc_area) if nuc_area is not None else None,
            transcript_count=int(tx_count) if tx_count is not None else None,
            top_genes=top_genes,
        )

    def _pick_visium(
        self,
        x: float,
        y: float,
        radius_px: float,
        bin_resolution: str | None,
    ) -> SpatialPickResult:
        resolved_res = self._resolve_resolution(bin_resolution)
        if resolved_res is None:
            return SpatialPickResult(kind="none", x=x, y=y)
        pos_path = self._spatial.tissue_positions_paths[resolved_res]
        if not pos_path.is_file():
            return SpatialPickResult(kind="none", x=x, y=y)

        scale = self._scale_factor()
        spot_radius_px = self._spot_radius_px(resolved_res)
        search_radius_px = max(float(radius_px), spot_radius_px * 1.5)
        x_full = x / scale
        y_full = y / scale
        r_full = search_radius_px / scale

        tbl = _table_expr(pos_path, is_positions=True)
        con = self._connect()
        try:
            cols = _describe_columns(con, tbl)
            if not {"pxl_col_in_fullres", "pxl_row_in_fullres"}.issubset(cols.keys()):
                return SpatialPickResult(kind="none", x=x, y=y)

            col_x = _quote_ident("pxl_col_in_fullres")
            col_y = _quote_ident("pxl_row_in_fullres")
            bc_sql = _quote_ident("barcode") if "barcode" in cols else "NULL"
            ar_sql = _quote_ident("array_row") if "array_row" in cols else "NULL"
            ac_sql = _quote_ident("array_col") if "array_col" in cols else "NULL"
            it_sql = f"CAST({_quote_ident('in_tissue')} AS INTEGER)" if "in_tissue" in cols else "NULL"

            row = con.execute(
                f"SELECT {bc_sql}, CAST({col_x} AS DOUBLE), CAST({col_y} AS DOUBLE), "
                f"{ar_sql}, {ac_sql}, {it_sql}, "
                f"SQRT(POWER(CAST({col_x} AS DOUBLE) * ? - ?, 2) + "
                f"     POWER(CAST({col_y} AS DOUBLE) * ? - ?, 2)) AS _dist_px "
                f"FROM {tbl} "
                f"WHERE CAST({col_x} AS DOUBLE) BETWEEN ? AND ? "
                f"  AND CAST({col_y} AS DOUBLE) BETWEEN ? AND ? "
                f"ORDER BY _dist_px ASC LIMIT 1",
                [
                    scale,
                    x,
                    scale,
                    y,
                    x_full - r_full,
                    x_full + r_full,
                    y_full - r_full,
                    y_full + r_full,
                ],
            ).fetchone()
        finally:
            con.close()

        if row is None:
            return SpatialPickResult(kind="none", x=x, y=y)

        barcode, sx_full, sy_full, array_row, array_col, in_tissue, dist_px = row
        if float(dist_px) > search_radius_px:
            return SpatialPickResult(kind="none", x=x, y=y)

        return SpatialPickResult(
            kind="spot",
            id=_decode_text(barcode) if barcode is not None else None,
            x=float(sx_full) * scale,
            y=float(sy_full) * scale,
            distance_px=float(dist_px),
            array_row=int(array_row) if array_row is not None else None,
            array_col=int(array_col) if array_col is not None else None,
            in_tissue=bool(int(in_tissue) != 0) if in_tissue is not None else None,
        )

    def close(self) -> None:
        with self._lock:
            self._closed = True
            self._summary_cache = None
