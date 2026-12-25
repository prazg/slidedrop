from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import duckdb
import numpy as np
import pytest
import tifffile
from fastapi.testclient import TestClient
from PIL import Image

from slidedrop_bridge.binary import unpack_boundaries, unpack_spots, unpack_transcripts
from slidedrop_bridge.cli import main as cli_main
from slidedrop_bridge.demo import ensure_demo_datasets
from slidedrop_bridge.models import (
    BridgeReaderCapability,
    ChannelHistogramModel,
    ChannelMetadataModel,
    DiscoveredDataset,
    PyramidLevelModel,
    SlideMetadataModel,
    SpatialPaths,
    TileData,
)
from slidedrop_bridge.server import create_app
from slidedrop_bridge.spatial import SpatialDatasetEngine


def _write_parquet_via_duckdb(path: Path, columns_sql: str, csv_lines: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    csv_path = path.with_suffix(".tmp.csv")
    csv_path.write_text("\n".join(csv_lines) + "\n", encoding="utf-8")
    con = duckdb.connect(":memory:")
    try:
        src = str(csv_path.resolve()).replace("\\", "/").replace("'", "''")
        dst = str(path.resolve()).replace("\\", "/").replace("'", "''")
        con.execute(
            f"COPY (SELECT {columns_sql} FROM read_csv('{src}', header=true)) "
            f"TO '{dst}' (FORMAT PARQUET)"
        )
    finally:
        con.close()
        csv_path.unlink(missing_ok=True)


class _FakeSlideReader:
    def __init__(self, mpp_x: float | None = 0.25, mpp_y: float | None = 0.25) -> None:
        self.closed = False
        self._mpp_x = mpp_x
        self._mpp_y = mpp_y

    def metadata(self) -> SlideMetadataModel:
        return SlideMetadataModel(
            name="fake.ome.tif",
            format_label="OME-TIFF",
            width=2048,
            height=2048,
            levels=[
                PyramidLevelModel(
                    level=0,
                    width=2048,
                    height=2048,
                    tile_width=256,
                    tile_height=256,
                    downsample=1.0,
                    cols=8,
                    rows=8,
                )
            ],
            render_mode="fluorescence",
            dtype="uint16",
            channels=[
                ChannelMetadataModel(index=0, name="DAPI", default_color=(0, 128, 255))
            ],
            mpp_x=self._mpp_x,
            mpp_y=self._mpp_y,
        )

    def read_tile(
        self,
        level: int,
        col: int,
        row: int,
        channel: int = 0,
        z: int = 0,
        t: int = 0,
    ) -> TileData:
        payload = np.full((16, 16), col * 10 + row, dtype=np.uint16).tobytes()
        return TileData(
            width=16,
            height=16,
            channels=1,
            dtype="uint16",
            media_type="application/octet-stream",
            payload=payload,
        )

    def read_thumbnail(self, max_dim: int = 512) -> TileData | None:
        return TileData(
            width=32,
            height=32,
            channels=3,
            dtype="uint8",
            media_type="image/png",
            payload=b"\x89PNG\r\n\x1a\n",
        )

    def read_associated(self, name: str) -> TileData | None:
        if name == "label":
            return TileData(
                width=16,
                height=8,
                channels=3,
                dtype="uint8",
                media_type="image/png",
                payload=b"\x89PNG\r\n\x1a\n",
            )
        return None

    def sample_histogram(self, channel: int = 0, z: int = 0) -> ChannelHistogramModel:
        return ChannelHistogramModel(
            bins=[1, 2, 3, 4],
            min=0.0,
            max=65535.0,
            p01=10.0,
            p998=50000.0,
        )

    def close(self) -> None:
        self.closed = True


def _make_xenium_fixture(
    root: Path,
    *,
    num_transcripts: int = 20_000,
    write_experiment: bool = True,
    pixel_size: float = 0.25,
    blob_gene_names: bool = False,
) -> SpatialPaths:
    root.mkdir(parents=True, exist_ok=True)
    experiment_path: Path | None = None
    if write_experiment:
        experiment_path = root / "experiment.xenium"
        experiment_path.write_text(
            json.dumps({"run_name": "Synthetic Xenium", "pixel_size": pixel_size}),
            encoding="utf-8",
        )

    rng = np.random.default_rng(123)
    genes = ["EPCAM", "CD3E", "CD8A", "COL1A1", "MKI67"]
    # Uniformly cover [0, 400] x [0, 400] um (1600 x 1600 px at 0.25 um/px)
    xs = rng.uniform(0.0, 400.0, size=num_transcripts)
    ys = rng.uniform(0.0, 400.0, size=num_transcripts)
    gene_indices = rng.integers(0, len(genes), size=num_transcripts)
    qvs = rng.uniform(15.0, 40.0, size=num_transcripts)

    # Place 4 deterministic cells in the 4 quadrants
    cells = [
        ("cell_A", 100.0, 100.0, 120.0, 40.0, 25),
        ("cell_B", 300.0, 100.0, 110.0, 35.0, 10),
        ("cell_C", 100.0, 300.0, 130.0, 45.0, 10),
        ("cell_D", 300.0, 300.0, 115.0, 38.0, 10),
    ]
    cell_lines = ["cell_id,x_centroid,y_centroid,cell_area,nucleus_area,transcript_counts"]
    cb_lines = ["cell_id,vertex_x,vertex_y"]
    nb_lines = ["cell_id,vertex_x,vertex_y"]
    for cid, cx, cy, _ca, _na, _cnt in cells:
        cell_lines.append(f"{cid},{cx},{cy},{_ca},{_na},{_cnt}")
        for radius, target in ((6.0, cb_lines), (3.0, nb_lines)):
            for k in range(5):
                angle = (k % 4) * (np.pi / 2.0)
                target.append(
                    f"{cid},{cx + radius * np.cos(angle):.4f},{cy + radius * np.sin(angle):.4f}"
                )

    cells_path = root / "cells.parquet"
    cb_path = root / "cell_boundaries.parquet"
    nb_path = root / "nucleus_boundaries.parquet"
    _write_parquet_via_duckdb(
        cells_path,
        "CAST(cell_id AS VARCHAR) AS cell_id, CAST(x_centroid AS DOUBLE) AS x_centroid, "
        "CAST(y_centroid AS DOUBLE) AS y_centroid, CAST(cell_area AS DOUBLE) AS cell_area, "
        "CAST(nucleus_area AS DOUBLE) AS nucleus_area, "
        "CAST(transcript_counts AS INTEGER) AS transcript_counts",
        cell_lines,
    )
    _write_parquet_via_duckdb(
        cb_path,
        "CAST(cell_id AS VARCHAR) AS cell_id, CAST(vertex_x AS DOUBLE) AS vertex_x, "
        "CAST(vertex_y AS DOUBLE) AS vertex_y",
        cb_lines,
    )
    _write_parquet_via_duckdb(
        nb_path,
        "CAST(cell_id AS VARCHAR) AS cell_id, CAST(vertex_x AS DOUBLE) AS vertex_x, "
        "CAST(vertex_y AS DOUBLE) AS vertex_y",
        nb_lines,
    )

    tx_lines = ["transcript_id,cell_id,feature_name,x_location,y_location,qv"]
    for i in range(num_transcripts):
        cid = "UNASSIGNED"
        gene = genes[int(gene_indices[i])]
        x_val = float(xs[i])
        y_val = float(ys[i])
        if i < 20:
            cid = "cell_A"
            gene = "EPCAM" if i < 12 else ("CD3E" if i < 17 else "MKI67")
            x_val = 100.0 + (i % 5) * 0.4
            y_val = 100.0 + (i // 5) * 0.4
        tx_lines.append(f"{i + 1},{cid},{gene},{x_val:.4f},{y_val:.4f},{float(qvs[i]):.2f}")

    tx_path = root / "transcripts.parquet"
    gene_sql = (
        "CAST(feature_name AS BLOB) AS feature_name"
        if blob_gene_names
        else "CAST(feature_name AS VARCHAR) AS feature_name"
    )
    _write_parquet_via_duckdb(
        tx_path,
        "CAST(transcript_id AS UBIGINT) AS transcript_id, "
        "CAST(cell_id AS VARCHAR) AS cell_id, "
        f"{gene_sql}, "
        "CAST(x_location AS DOUBLE) AS x_location, "
        "CAST(y_location AS DOUBLE) AS y_location, "
        "CAST(qv AS DOUBLE) AS qv",
        tx_lines,
    )

    return SpatialPaths(
        kind="xenium",
        root=root,
        transcripts_parquet=tx_path,
        cell_boundaries_parquet=cb_path,
        nucleus_boundaries_parquet=nb_path,
        cells_parquet=cells_path,
        experiment_xenium=experiment_path,
    )


def _make_visium_hd_fixture(root: Path) -> SpatialPaths:
    root.mkdir(parents=True, exist_ok=True)
    spatial_dir = root / "spatial"
    spatial_dir.mkdir(parents=True, exist_ok=True)
    scalefactors_path = spatial_dir / "scalefactors_json.json"
    scalefactors_path.write_text(
        json.dumps(
            {
                "microns_per_pixel": 0.5,
                "tissue_hires_scalef": 0.25,
                "spot_diameter_fullres": 32.0,
            }
        ),
        encoding="utf-8",
    )

    pos_8 = root / "binned_outputs" / "square_008um" / "spatial" / "tissue_positions.parquet"
    pos_16 = root / "binned_outputs" / "square_016um" / "spatial" / "tissue_positions.parquet"

    # 80 x 80 = 6,400 spots spanning fullres [0, 2000] x [0, 2000]
    lines_8 = ["barcode,in_tissue,array_row,array_col,pxl_row_in_fullres,pxl_col_in_fullres"]
    for r in range(80):
        for c in range(80):
            in_t = 1 if (r + c) % 4 != 0 else 0
            lines_8.append(f"bc8_{r}_{c},{in_t},{r},{c},{r * 25.0:.2f},{c * 25.0:.2f}")
    _write_parquet_via_duckdb(
        pos_8,
        "CAST(barcode AS VARCHAR) AS barcode, CAST(in_tissue AS INTEGER) AS in_tissue, "
        "CAST(array_row AS INTEGER) AS array_row, CAST(array_col AS INTEGER) AS array_col, "
        "CAST(pxl_row_in_fullres AS DOUBLE) AS pxl_row_in_fullres, "
        "CAST(pxl_col_in_fullres AS DOUBLE) AS pxl_col_in_fullres",
        lines_8,
    )

    # 40 x 40 = 1,600 spots
    lines_16 = ["barcode,in_tissue,array_row,array_col,pxl_row_in_fullres,pxl_col_in_fullres"]
    for r in range(40):
        for c in range(40):
            lines_16.append(f"bc16_{r}_{c},1,{r},{c},{r * 50.0:.2f},{c * 50.0:.2f}")
    _write_parquet_via_duckdb(
        pos_16,
        "CAST(barcode AS VARCHAR) AS barcode, CAST(in_tissue AS INTEGER) AS in_tissue, "
        "CAST(array_row AS INTEGER) AS array_row, CAST(array_col AS INTEGER) AS array_col, "
        "CAST(pxl_row_in_fullres AS DOUBLE) AS pxl_row_in_fullres, "
        "CAST(pxl_col_in_fullres AS DOUBLE) AS pxl_col_in_fullres",
        lines_16,
    )

    return SpatialPaths(
        kind="visium-hd",
        root=root,
        tissue_positions_paths={"square_008um": pos_8, "square_016um": pos_16},
        scalefactors_json=scalefactors_path,
        scale_factor_to_image=0.25,
    )


def test_xenium_hash_modulo_lod_uniform_across_quadrants(tmp_path: Path) -> None:
    spatial = _make_xenium_fixture(tmp_path / "xenium", num_transcripts=20_000, pixel_size=0.25)
    engine = SpatialDatasetEngine(spatial)
    try:
        summary = engine.summary()
        assert summary.available is True
        assert summary.warning is None
        assert summary.has_transcripts is True
        assert summary.has_cell_boundaries is True
        assert summary.has_nucleus_boundaries is True
        assert summary.total_transcripts == 20_000
        assert summary.total_cells == 4
        assert summary.mpp_x == pytest.approx(0.25)
        assert summary.mpp_y == pytest.approx(0.25)
        assert len(summary.genes) == 5

        buf = engine.query_transcripts(0.0, 0.0, 1600.0, 1600.0, max_points=2_000)
        decoded = unpack_transcripts(buf)
        assert decoded.total_in_viewport == 20_000
        assert decoded.subsampled is True
        assert 0 < decoded.returned_count <= 2_000

        mid_x, mid_y = 800.0, 800.0
        q1 = int(np.sum((decoded.x < mid_x) & (decoded.y < mid_y)))
        q2 = int(np.sum((decoded.x >= mid_x) & (decoded.y < mid_y)))
        q3 = int(np.sum((decoded.x < mid_x) & (decoded.y >= mid_y)))
        q4 = int(np.sum((decoded.x >= mid_x) & (decoded.y >= mid_y)))
        for count in (q1, q2, q3, q4):
            assert count > 250, f"Expected uniform quadrant coverage, got {(q1, q2, q3, q4)}"
    finally:
        engine.close()


def test_xenium_boundaries_pick_and_blob_gene_names(tmp_path: Path) -> None:
    spatial = _make_xenium_fixture(
        tmp_path / "xenium_blob",
        num_transcripts=500,
        pixel_size=0.25,
        blob_gene_names=True,
    )
    engine = SpatialDatasetEngine(spatial)
    try:
        summary = engine.summary()
        assert summary.available is True
        gene_names = {g.name for g in summary.genes}
        assert "EPCAM" in gene_names

        cell_buf = engine.query_boundaries("cell", 0.0, 0.0, 1600.0, 1600.0)
        cell_bd = unpack_boundaries(cell_buf)
        assert cell_bd.polygon_count == 4
        assert cell_bd.vertex_count == 20
        assert cell_bd.truncated is False

        nuc_buf = engine.query_boundaries("nucleus", 0.0, 0.0, 800.0, 800.0)
        nuc_bd = unpack_boundaries(nuc_buf)
        assert nuc_bd.polygon_count == 1
        assert nuc_bd.vertex_count == 5

        # Filter transcripts by a single gene ID
        epcam_id = next(g.id for g in summary.genes if g.name == "EPCAM")
        tx_buf = engine.query_transcripts(0.0, 0.0, 1600.0, 1600.0, gene_ids=[epcam_id])
        tx_dec = unpack_transcripts(tx_buf)
        assert tx_dec.returned_count > 0
        assert np.all(tx_dec.gene_idx == epcam_id)

        # Pick cell_A (centroid at 100 um = 400 px)
        pick = engine.pick(404.0, 400.0, radius_px=32.0)
        assert pick.kind == "cell"
        assert pick.id == "cell_A"
        assert pick.distance_px == pytest.approx(4.0, abs=0.01)
        assert pick.cell_area_um2 == pytest.approx(120.0)
        assert pick.nucleus_area_um2 == pytest.approx(40.0)
        assert pick.top_genes is not None
        assert pick.top_genes[0].name == "EPCAM"
        assert pick.top_genes[0].count >= 12
        assert any(g.name == "CD3E" and g.count >= 5 for g in pick.top_genes)

        # Pick far from any cell
        miss = engine.pick(1500.0, 1500.0, radius_px=10.0)
        assert miss.kind == "none"
    finally:
        engine.close()


def test_xenium_uncalibrated_and_csv_gz_only_guards(tmp_path: Path) -> None:
    uncal = _make_xenium_fixture(
        tmp_path / "uncal",
        num_transcripts=100,
        write_experiment=False,
    )
    engine = SpatialDatasetEngine(uncal, slide_mpp_x=None, slide_mpp_y=None)
    try:
        summary = engine.summary()
        assert summary.available is False
        assert summary.warning is not None
        assert "Uncalibrated slide" in summary.warning
        assert unpack_transcripts(engine.query_transcripts(0, 0, 1000, 1000)).returned_count == 0
        assert (
            unpack_boundaries(engine.query_boundaries("cell", 0, 0, 1000, 1000)).polygon_count
            == 0
        )
        assert engine.pick(100, 100).kind == "none"
    finally:
        engine.close()

    csv_dir = tmp_path / "legacy_csv"
    csv_dir.mkdir()
    exp = csv_dir / "experiment.xenium"
    exp.write_text(json.dumps({"pixel_size": 0.25}), encoding="utf-8")
    csv_gz = csv_dir / "transcripts.csv.gz"
    csv_gz.write_bytes(b"placeholder")
    legacy_paths = SpatialPaths(
        kind="xenium",
        root=csv_dir,
        transcripts_parquet=None,
        transcripts_csv_gz=csv_gz,
        experiment_xenium=exp,
    )
    legacy_engine = SpatialDatasetEngine(legacy_paths)
    try:
        legacy_summary = legacy_engine.summary()
        assert legacy_summary.available is False
        assert legacy_summary.has_transcripts is False
        assert legacy_summary.warning is not None
        assert "COPY (SELECT * FROM read_csv_auto('transcripts.csv.gz')) TO 'transcripts.parquet' (FORMAT PARQUET);" in legacy_summary.warning
    finally:
        legacy_engine.close()


def test_visium_hd_scaling_square_bins_lod_and_pick(tmp_path: Path) -> None:
    spatial = _make_visium_hd_fixture(tmp_path / "visium_hd")
    engine = SpatialDatasetEngine(spatial)
    try:
        summary = engine.summary()
        assert summary.available is True
        assert summary.kind == "visium-hd"
        assert summary.has_spots is True
        assert summary.bin_resolutions == ["square_008um", "square_016um"]
        assert summary.active_bin_resolution == "square_008um"
        assert summary.total_spots == 6_400
        # scalefactors microns_per_pixel=0.5 / scale_factor_to_image=0.25 -> 2.0 um/px
        assert summary.mpp_x == pytest.approx(2.0)
        assert summary.mpp_y == pytest.approx(2.0)

        # Scale factor 0.25 maps fullres [0, 2000] to hires [0, 500]
        buf = engine.query_spots(0.0, 0.0, 500.0, 500.0, in_tissue_only=False, max_spots=1_000)
        spots = unpack_spots(buf)
        assert spots.total_in_viewport == 6_400
        assert spots.subsampled is True
        assert spots.is_square_bin is True
        assert spots.spot_radius_px == pytest.approx(4.0)  # 32.0 * 0.25 / 2.0
        assert 0 < spots.returned_count <= 1_000
        assert float(np.max(spots.x)) <= 500.0
        assert float(np.max(spots.y)) <= 500.0

        # Verify uniform quadrant distribution
        q1 = int(np.sum((spots.x < 250.0) & (spots.y < 250.0)))
        q2 = int(np.sum((spots.x >= 250.0) & (spots.y < 250.0)))
        q3 = int(np.sum((spots.x < 250.0) & (spots.y >= 250.0)))
        q4 = int(np.sum((spots.x >= 250.0) & (spots.y >= 250.0)))
        for count in (q1, q2, q3, q4):
            assert count > 100, f"Expected uniform spot coverage, got {(q1, q2, q3, q4)}"

        # Pick spot near fullres (25, 50) -> hires (6.25, 12.5)
        pick = engine.pick(6.25, 12.5, radius_px=8.0, bin_resolution="square_008um")
        assert pick.kind == "spot"
        assert pick.id == "bc8_2_1"
        assert pick.array_row == 2
        assert pick.array_col == 1
        assert pick.in_tissue is True
    finally:
        engine.close()


def test_server_auth_cors_pna_health_and_spatial_routes(tmp_path: Path) -> None:
    spatial = _make_xenium_fixture(tmp_path / "srv_xenium", num_transcripts=500, pixel_size=0.25)
    dataset = DiscoveredDataset(
        id="ds-xenium",
        label="Demo Xenium",
        format_label="OME-TIFF",
        kind="xenium-run",
        primary_path=tmp_path / "srv_xenium" / "morphology.ome.tif",
        files=[tmp_path / "srv_xenium" / "morphology.ome.tif"],
        reader_key="tiff",
        reader_available=True,
        spatial=spatial,
    )
    fake_reader = _FakeSlideReader()
    ui_dir = tmp_path / "dist"
    ui_dir.mkdir()
    (ui_dir / "index.html").write_text("<html><body>SlideDrop UI</body></html>", encoding="utf-8")
    (tmp_path / "secret.txt").write_text("TOP SECRET", encoding="utf-8")

    token = "test-secret-token-123456"
    app = create_app(
        datasets=[dataset],
        token=token,
        ui_dir=ui_dir,
        reader_opener=lambda _ds: fake_reader,
        capabilities={
            "tiff": BridgeReaderCapability(available=True, backend="tifffile"),
            "isyntax": BridgeReaderCapability(
                available=False,
                backend=None,
                install_hint="pip install pyisyntax",
            ),
        },
        allowed_roots_count=1,
    )

    with TestClient(app) as client:
        # 401 on missing / invalid tokens across /api/*
        for path in ("/api/health", "/api/datasets", "/api/datasets/ds-xenium/spatial/summary"):
            r_missing = client.get(path)
            assert r_missing.status_code == 401
            assert r_missing.headers.get("cache-control") == "no-store"

            r_bad = client.get(path, headers={"Authorization": "Bearer wrong"})
            assert r_bad.status_code == 401
            assert r_bad.headers.get("cache-control") == "no-store"

        # Allowed origins CORS + PNA preflight
        for allowed in ("https://demo.github.io", "http://127.0.0.1:4173"):
            r_opt = client.options("/api/health", headers={"Origin": allowed})
            assert r_opt.status_code == 204
            assert r_opt.headers["access-control-allow-origin"] == allowed
            assert r_opt.headers["access-control-allow-private-network"] == "true"
            assert "Origin" in r_opt.headers.get("vary", "")

        # Disallowed origin rejected without ACAO
        r_evil_opt = client.options("/api/health", headers={"Origin": "https://evil.example"})
        assert r_evil_opt.status_code == 403
        assert "access-control-allow-origin" not in r_evil_opt.headers

        r_evil_get = client.get(
            "/api/health",
            headers={
                "Authorization": f"Bearer {token}",
                "Origin": "https://evil.example",
            },
        )
        assert r_evil_get.status_code == 200
        assert "access-control-allow-origin" not in r_evil_get.headers
        assert r_evil_get.headers.get("cache-control") == "no-store"

        # Health keeps backend: null present
        r_health = client.get(
            "/api/health",
            headers={
                "Authorization": f"Bearer {token}",
                "Origin": "https://demo.github.io",
            },
        )
        assert r_health.status_code == 200
        assert r_health.headers["access-control-allow-origin"] == "https://demo.github.io"
        assert r_health.headers["cross-origin-resource-policy"] == "cross-origin"
        health_json = r_health.json()
        assert "backend" in health_json["readers"]["isyntax"]
        assert health_json["readers"]["isyntax"]["backend"] is None
        assert health_json["allowedRootsCount"] == 1
        assert health_json["datasetCount"] == 1

        # X-SlideDrop-Token auth works too
        r_datasets = client.get("/api/datasets", headers={"X-SlideDrop-Token": token})
        assert r_datasets.status_code == 200
        assert r_datasets.json()[0]["hasSpatial"] is True

        # Tile, thumbnail, associated, histogram
        auth = {"Authorization": f"Bearer {token}"}
        r_tile = client.get(
            "/api/datasets/ds-xenium/tile?level=0&col=2&row=3&channel=0&z=0&t=0",
            headers=auth,
        )
        assert r_tile.status_code == 200
        assert r_tile.headers["x-tile-width"] == "16"
        assert r_tile.headers["x-tile-height"] == "16"
        assert r_tile.headers["x-tile-channels"] == "1"
        assert r_tile.headers["x-tile-dtype"] == "uint16"
        assert len(r_tile.content) == 16 * 16 * 2

        assert client.get("/api/datasets/ds-xenium/thumbnail?max_dim=128", headers=auth).status_code == 200
        assert client.get("/api/datasets/ds-xenium/associated/label", headers=auth).status_code == 200
        assert client.get("/api/datasets/ds-xenium/associated/missing", headers=auth).status_code == 404
        assert client.get("/api/datasets/ds-xenium/histogram?channel=0&z=0", headers=auth).json()["p998"] == 50000.0

        # Spatial binary routes
        r_tx = client.get(
            "/api/datasets/ds-xenium/spatial/transcripts?xmin=0&ymin=0&xmax=1600&ymax=1600",
            headers=auth,
        )
        assert r_tx.status_code == 200
        assert r_tx.headers["content-type"] == "application/octet-stream"
        assert unpack_transcripts(r_tx.content).total_in_viewport == 500

        r_bd = client.get(
            "/api/datasets/ds-xenium/spatial/boundaries?kind=cell&xmin=0&ymin=0&xmax=1600&ymax=1600",
            headers=auth,
        )
        assert r_bd.status_code == 200
        assert unpack_boundaries(r_bd.content).polygon_count == 4

        r_pick = client.get(
            "/api/datasets/ds-xenium/spatial/pick?x=400&y=400&radius_px=32",
            headers=auth,
        )
        assert r_pick.status_code == 200
        assert r_pick.json()["id"] == "cell_A"

        # --serve-ui COOP/COEP + traversal rejection
        r_ui = client.get("/")
        assert r_ui.status_code == 200
        assert "SlideDrop UI" in r_ui.text
        assert r_ui.headers["cross-origin-opener-policy"] == "same-origin"
        assert r_ui.headers["cross-origin-embedder-policy"] == "require-corp"
        assert r_ui.headers["cross-origin-resource-policy"] == "same-origin"

        r_escape = client.get("/%2e%2e/secret.txt")
        assert r_escape.status_code in (400, 403, 404)
        assert "TOP SECRET" not in r_escape.text

    # Reader pool cleanly closed handles on shutdown
    assert fake_reader.closed is True


def test_ensure_demo_datasets_creates_valid_xenium_and_visium_hd(tmp_path: Path) -> None:
    demo_dir = tmp_path / "demo"
    out = ensure_demo_datasets(demo_dir, num_transcripts=5_000, num_cells=200)
    assert out == demo_dir
    assert (demo_dir / ".slidedrop-demo-v1.json").is_file()

    xenium_dir = demo_dir / "demo_xenium_run"
    morph0 = xenium_dir / "morphology_focus" / "morphology_focus_0000.ome.tif"
    morph1 = xenium_dir / "morphology_focus" / "morphology_focus_0001.ome.tif"
    assert (xenium_dir / "experiment.xenium").is_file()
    assert morph0.is_file()
    assert morph1.is_file()
    with tifffile.TiffFile(morph0) as tf:
        series = tf.series[0]
        assert len(series.levels) == 2
        assert series.dtype == np.uint16
        assert series.levels[0].pages[0].is_tiled is True

    xenium_engine = SpatialDatasetEngine(
        SpatialPaths(
            kind="xenium",
            root=xenium_dir,
            transcripts_parquet=xenium_dir / "transcripts.parquet",
            cell_boundaries_parquet=xenium_dir / "cell_boundaries.parquet",
            nucleus_boundaries_parquet=xenium_dir / "nucleus_boundaries.parquet",
            cells_parquet=xenium_dir / "cells.parquet",
            experiment_xenium=xenium_dir / "experiment.xenium",
        )
    )
    try:
        xs = xenium_engine.summary()
        assert xs.available is True
        assert xs.total_transcripts == 5_000
        assert xs.total_cells == 200
        assert len(xs.genes) == 20
        assert unpack_boundaries(
            xenium_engine.query_boundaries("cell", 0, 0, 2048, 2048)
        ).polygon_count == 200
    finally:
        xenium_engine.close()

    visium_dir = demo_dir / "demo_visium_hd"
    hires_png = visium_dir / "spatial" / "tissue_hires_image.png"
    assert hires_png.is_file()
    sf16_path = visium_dir / "binned_outputs" / "square_016um" / "spatial" / "scalefactors_json.json"
    assert sf16_path.is_file()
    assert json.loads(sf16_path.read_text(encoding="utf-8"))["spot_diameter_fullres"] == pytest.approx(64.0)
    with Image.open(hires_png) as img:
        assert img.size == (512, 512)

    visium_engine = SpatialDatasetEngine(
        SpatialPaths(
            kind="visium-hd",
            root=visium_dir,
            tissue_positions_paths={
                "square_008um": visium_dir
                / "binned_outputs"
                / "square_008um"
                / "spatial"
                / "tissue_positions.parquet",
                "square_016um": visium_dir
                / "binned_outputs"
                / "square_016um"
                / "spatial"
                / "tissue_positions.parquet",
            },
            scalefactors_json=visium_dir / "spatial" / "scalefactors_json.json",
            scale_factor_to_image=0.25,
        )
    )
    try:
        vs = visium_engine.summary()
        assert vs.available is True
        assert vs.active_bin_resolution == "square_008um"
        assert vs.total_spots >= 3_500
    finally:
        visium_engine.close()

    # Idempotent re-call
    marker_mtime = (demo_dir / ".slidedrop-demo-v1.json").stat().st_mtime_ns
    ensure_demo_datasets(demo_dir, num_transcripts=5_000, num_cells=200)
    assert (demo_dir / ".slidedrop-demo-v1.json").stat().st_mtime_ns == marker_mtime


def test_cli_rejects_non_loopback_host(capsys: Any) -> None:
    rc = cli_main(["serve", "--host", "0.0.0.0", "--demo"])
    assert rc != 0
    err = capsys.readouterr().err
    assert "127.0.0.1" in err


def test_cli_open_requires_serve_ui(capsys: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    import webbrowser

    opened: list[str] = []
    monkeypatch.setattr(webbrowser, "open", lambda url: opened.append(url) or True)
    rc = cli_main(["serve", "--demo", "--open"])
    assert rc == 2
    err = capsys.readouterr().err
    assert "--serve-ui" in err
    assert opened == []


def test_server_index_error_returns_400_for_tile_and_histogram(tmp_path: Path) -> None:
    class _BoundsCheckingReader(_FakeSlideReader):
        def read_tile(
            self,
            level: int,
            col: int,
            row: int,
            channel: int = 0,
            z: int = 0,
            t: int = 0,
        ) -> TileData:
            if level > 0:
                raise IndexError(f"Level {level} out of range")
            return super().read_tile(level=level, col=col, row=row, channel=channel, z=z, t=t)

        def sample_histogram(self, channel: int = 0, z: int = 0) -> ChannelHistogramModel:
            if channel > 0:
                raise IndexError(f"Channel {channel} out of range")
            return super().sample_histogram(channel=channel, z=z)

    ds = DiscoveredDataset(
        id="bounds-ds",
        label="Bounds Slide",
        format_label="OME-TIFF",
        kind="single-slide",
        primary_path=tmp_path / "bounds.ome.tif",
        files=[tmp_path / "bounds.ome.tif"],
        reader_key="tifffile",
        reader_available=True,
    )
    token = "bounds-token-123"
    app = create_app(datasets=[ds], token=token, reader_opener=lambda _ds: _BoundsCheckingReader())
    with TestClient(app) as client:
        auth = {"Authorization": f"Bearer {token}"}
        r_tile = client.get("/api/datasets/bounds-ds/tile?level=99&col=0&row=0", headers=auth)
        assert r_tile.status_code == 400
        assert "Level 99" in r_tile.json()["detail"]

        r_hist = client.get("/api/datasets/bounds-ds/histogram?channel=9&z=0", headers=auth)
        assert r_hist.status_code == 400
        assert "Channel 9" in r_hist.json()["detail"]


def test_legacy_headerless_visium_csv_and_anisotropic_mpp_fallback(tmp_path: Path) -> None:
    # Legacy headerless tissue_positions_list.csv (row=y, col=x)
    visium_dir = tmp_path / "legacy_visium"
    (visium_dir / "spatial").mkdir(parents=True)
    sf = visium_dir / "spatial" / "scalefactors_json.json"
    sf.write_text(json.dumps({"spot_diameter_fullres": 20.0}), encoding="utf-8")
    csv_path = visium_dir / "spatial" / "tissue_positions_list.csv"
    csv_path.write_text(
        "\n".join(
            [
                "AAACAAGTATCTCCCA-1,1,10,20,100.0,200.0",
                "AAACACCAATAACTGC-1,0,11,21,120.0,220.0",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    ve = SpatialDatasetEngine(
        SpatialPaths(
            kind="visium",
            root=visium_dir,
            tissue_positions_paths={"default": csv_path},
            scalefactors_json=sf,
            scale_factor_to_image=0.5,
        )
    )
    try:
        vs = ve.summary()
        assert vs.available is True
        assert vs.total_spots == 2
        spots = unpack_spots(ve.query_spots(0, 0, 500, 500, in_tissue_only=True))
        assert spots.returned_count == 1
        assert spots.is_square_bin is False
        assert spots.x[0] == pytest.approx(100.0)  # pxl_col 200 * 0.5
        assert spots.y[0] == pytest.approx(50.0)   # pxl_row 100 * 0.5
        assert spots.spot_radius_px == pytest.approx(5.0)  # 20 * 0.5 / 2
    finally:
        ve.close()

    # experiment.xenium present WITHOUT pixel_size -> falls back to anisotropic slide MPP in server
    x_dir = tmp_path / "aniso_xenium"
    spatial = _make_xenium_fixture(x_dir, num_transcripts=100, write_experiment=False)
    exp = x_dir / "experiment.xenium"
    exp.write_text(json.dumps({"run_name": "Missing pixel_size"}), encoding="utf-8")
    spatial.experiment_xenium = exp

    ds = DiscoveredDataset(
        id="aniso",
        label="Anisotropic",
        format_label="OME-TIFF",
        kind="xenium-run",
        primary_path=x_dir / "morph.ome.tif",
        files=[x_dir / "morph.ome.tif"],
        reader_key="tiff",
        reader_available=True,
        spatial=spatial,
    )
    unavail_ds = DiscoveredDataset(
        id="no-reader",
        label="Missing reader",
        format_label="iSyntax",
        kind="single-slide",
        primary_path=x_dir / "x.isyntax",
        files=[x_dir / "x.isyntax"],
        reader_key="isyntax",
        reader_available=False,
        install_hint="pip install pyisyntax",
    )
    token = "aniso-token-987654"
    app = create_app(
        datasets=[ds, unavail_ds],
        token=token,
        reader_opener=lambda _ds: _FakeSlideReader(mpp_x=0.25, mpp_y=0.5),
    )
    with TestClient(app) as client:
        auth = {"Authorization": f"Bearer {token}"}
        r_sum = client.get("/api/datasets/aniso/spatial/summary", headers=auth)
        assert r_sum.status_code == 200
        body = r_sum.json()
        assert body["available"] is True
        assert body["mppX"] == pytest.approx(0.25)
        assert body["mppY"] == pytest.approx(0.5)

        # Empty genes= means no gene filter; verify min_qv=20 actually excludes low-QV rows
        r_tx_all = client.get(
            "/api/datasets/aniso/spatial/transcripts?xmin=0&ymin=0&xmax=1600&ymax=800&genes=",
            headers=auth,
        )
        assert r_tx_all.status_code == 200
        tx_all = unpack_transcripts(r_tx_all.content)
        assert tx_all.total_in_viewport == 100

        r_tx_ws = client.get(
            "/api/datasets/aniso/spatial/transcripts?xmin=0&ymin=0&xmax=1600&ymax=800&genes=,%20",
            headers=auth,
        )
        assert r_tx_ws.status_code == 200
        assert unpack_transcripts(r_tx_ws.content).total_in_viewport == 100

        r_tx_qv = client.get(
            "/api/datasets/aniso/spatial/transcripts?xmin=0&ymin=0&xmax=1600&ymax=800&min_qv=20",
            headers=auth,
        )
        assert r_tx_qv.status_code == 200
        tx_qv = unpack_transcripts(r_tx_qv.content)
        assert 0 < tx_qv.total_in_viewport < tx_all.total_in_viewport

        r_tx_bad = client.get(
            "/api/datasets/aniso/spatial/transcripts?xmin=0&ymin=0&xmax=1600&ymax=800&genes=notanint",
            headers=auth,
        )
        assert r_tx_bad.status_code == 400
        assert "genes" in r_tx_bad.json()["detail"]

        # Comma-separated genes filter and min_qv
        epcam_id = next(g["id"] for g in body["genes"] if g["name"] == "EPCAM")
        cd3e_id = next(g["id"] for g in body["genes"] if g["name"] == "CD3E")
        r_tx = client.get(
            f"/api/datasets/aniso/spatial/transcripts?xmin=0&ymin=0&xmax=1600&ymax=800&genes={epcam_id},{cd3e_id}&min_qv=20",
            headers=auth,
        )
        assert r_tx.status_code == 200
        tx = unpack_transcripts(r_tx.content)
        assert tx.returned_count > 0
        assert tx.total_in_viewport < tx_qv.total_in_viewport
        assert set(tx.gene_idx.tolist()).issubset({epcam_id, cd3e_id})

        # Truncated boundary flag when max_cells < matching cells
        r_bd = client.get(
            "/api/datasets/aniso/spatial/boundaries?kind=cell&xmin=0&ymin=0&xmax=1600&ymax=800&max_cells=2",
            headers=auth,
        )
        assert r_bd.status_code == 200
        bd = unpack_boundaries(r_bd.content)
        assert bd.truncated is True
        assert bd.polygon_count <= 2

        # Missing reader returns 503 with install hint; unknown /api route returns 404
        r_503 = client.get("/api/datasets/no-reader/metadata", headers=auth)
        assert r_503.status_code == 503
        assert "pyisyntax" in r_503.json()["detail"]

        r_404 = client.get("/api/nonexistent", headers=auth)
        assert r_404.status_code == 404


def test_server_spatial_spots_route_and_eviction_close_error_safety(tmp_path: Path) -> None:
    visium_spatial = _make_visium_hd_fixture(tmp_path / "srv_visium_hd")
    visium_ds = DiscoveredDataset(
        id="vhd",
        label="Visium HD",
        format_label="PNG",
        kind="visium-hd",
        primary_path=tmp_path / "srv_visium_hd" / "spatial" / "tissue_hires_image.png",
        files=[tmp_path / "srv_visium_hd" / "spatial" / "tissue_hires_image.png"],
        reader_key="pillow",
        reader_available=True,
        spatial=visium_spatial,
    )

    extra_datasets: list[DiscoveredDataset] = [visium_ds]
    for i in range(10):
        extra_datasets.append(
            DiscoveredDataset(
                id=f"s{i}",
                label=f"Slide {i}",
                format_label="OME-TIFF",
                kind="single-slide",
                primary_path=tmp_path / f"s{i}.ome.tif",
                files=[tmp_path / f"s{i}.ome.tif"],
                reader_key="tiff",
                reader_available=True,
            )
        )

    class _FlakyCloseReader(_FakeSlideReader):
        def __init__(self, ds_id: str, fail_close: bool) -> None:
            super().__init__()
            self.ds_id = ds_id
            self.fail_close = fail_close
            self.close_calls = 0

        def close(self) -> None:
            self.close_calls += 1
            self.closed = True
            if self.fail_close:
                raise RuntimeError(f"close failed for {self.ds_id}")

    opened: dict[str, _FlakyCloseReader] = {}

    def _open(ds: DiscoveredDataset) -> _FlakyCloseReader:
        # First evicted readers (s0, s1) fail on close()
        reader = _FlakyCloseReader(ds.id, fail_close=(ds.id in {"s0", "s1"}))
        opened[ds.id] = reader
        return reader

    token = "spots-evict-token"
    app = create_app(datasets=extra_datasets, token=token, reader_opener=_open)
    with TestClient(app) as client:
        auth = {"Authorization": f"Bearer {token}"}

        r_spots = client.get(
            "/api/datasets/vhd/spatial/spots?xmin=0&ymin=0&xmax=500&ymax=500&in_tissue_only=false&max_spots=6400",
            headers=auth,
        )
        assert r_spots.status_code == 200
        assert r_spots.headers["content-type"] == "application/octet-stream"
        decoded_all = unpack_spots(r_spots.content)
        assert decoded_all.is_square_bin is True
        assert decoded_all.subsampled is False
        assert decoded_all.total_in_viewport == 6_400
        assert decoded_all.spot_radius_px == pytest.approx(4.0)

        r_spots_in = client.get(
            "/api/datasets/vhd/spatial/spots?xmin=0&ymin=0&xmax=500&ymax=500&in_tissue_only=true&bin_resolution=square_008um",
            headers=auth,
        )
        assert r_spots_in.status_code == 200
        decoded_in = unpack_spots(r_spots_in.content)
        assert decoded_in.total_in_viewport == 4_800

        # Open 10 slides (LRU max_size=8): s0 and s1 are evicted and raise inside close()
        for i in range(10):
            r = client.get(f"/api/datasets/s{i}/metadata", headers=auth)
            assert r.status_code == 200

        assert opened["s0"].close_calls == 1
        assert opened["s1"].close_calls == 1

    # Shutdown still closes every remaining open reader cleanly despite earlier close() errors
    for i in range(2, 10):
        assert opened[f"s{i}"].close_calls == 1

