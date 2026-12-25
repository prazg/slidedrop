from __future__ import annotations

import os
import struct
from pathlib import Path

import numpy as np
import pytest

from slidedrop_bridge.binary import (
    MAGIC_SDBD,
    MAGIC_SDSP,
    MAGIC_SDTR,
    SDBD_FLAG_TRUNCATED,
    SDSP_FLAG_SQUARE_BIN,
    SDSP_FLAG_SUBSAMPLED,
    SDTR_FLAG_SUBSAMPLED,
    pack_boundaries,
    pack_spots,
    pack_transcripts,
    unpack_boundaries,
    unpack_spots,
    unpack_transcripts,
)
from slidedrop_bridge.models import (
    AssociatedImageModel,
    BridgeDatasetInfo,
    BridgeHealth,
    BridgeReaderCapability,
    BridgeSlideReader,
    ChannelHistogramModel,
    ChannelMetadataModel,
    DiscoveredDataset,
    PyramidLevelModel,
    SlideMetadataModel,
    SpatialGeneInfo,
    SpatialPaths,
    SpatialPickResult,
    SpatialSummary,
    TileData,
    TopGeneCount,
)
from slidedrop_bridge.security import (
    PathAllowlist,
    generate_session_token,
    is_allowed_origin,
    verify_bearer_token,
)


def test_generate_and_verify_bearer_token() -> None:
    token = generate_session_token()
    assert len(token) >= 32
    assert token != generate_session_token()

    assert verify_bearer_token({"Authorization": f"Bearer {token}"}, token) is True
    assert verify_bearer_token({"authorization": f"bearer {token}"}, token) is True
    assert verify_bearer_token({"X-SlideDrop-Token": token}, token) is True
    assert verify_bearer_token({"x-slidedrop-token": token}, token) is True

    assert verify_bearer_token({}, token) is False
    assert verify_bearer_token({"Authorization": "Bearer wrong"}, token) is False
    assert verify_bearer_token({"Authorization": token}, token) is False
    assert verify_bearer_token({"Authorization": f"Basic {token}"}, token) is False
    assert verify_bearer_token({"X-SlideDrop-Token": "wrong"}, token) is False
    assert verify_bearer_token({"X-SlideDrop-Token": ""}, token) is False
    assert (
        verify_bearer_token(
            {"Authorization": "Bearer wrong", "X-SlideDrop-Token": token},
            token,
        )
        is False
    )
    assert verify_bearer_token({"Authorization": "Bearer "}, "") is False
    assert verify_bearer_token({"Authorization": "Bearer \u00e9"}, token) is False


@pytest.mark.parametrize(
    "origin",
    [
        "http://127.0.0.1",
        "http://127.0.0.1:4173",
        "http://127.0.0.1:8765",
        "http://localhost",
        "http://localhost:5173",
        "https://demo.github.io",
        "https://my-lab-1.github.io",
        "https://a.github.io",
    ],
)
def test_allowed_origins_accept_valid(origin: str) -> None:
    assert is_allowed_origin(origin) is True


@pytest.mark.parametrize(
    "origin",
    [
        None,
        "",
        "*",
        "https://evil.example",
        "https://evilgithub.io",
        "https://sub.demo.github.io",
        "https://-bad.github.io",
        "http://demo.github.io",
        "https://demo.github.io/path",
        "http://127.0.0.1.evil.com",
        "http://localhost.evil.com:8080",
        "https://127.0.0.1:8765",
        "http://127.0.0.1:99999",
        "http://127.0.0.1:8765\n",
    ],
)
def test_allowed_origins_reject_invalid(origin: str | None) -> None:
    assert is_allowed_origin(origin) is False


def test_allowed_origins_extra_exact_match_only() -> None:
    extra = ["https://viewer.internal.org"]
    assert is_allowed_origin("https://viewer.internal.org", extra) is True
    assert is_allowed_origin("https://viewer.internal.org/sub", extra) is False
    assert is_allowed_origin("*", ["*"]) is False


def test_path_allowlist_directory_and_traversal(tmp_path: Path) -> None:
    allowed_dir = tmp_path / "slides"
    outside_dir = tmp_path / "secret"
    allowed_dir.mkdir()
    outside_dir.mkdir()

    good_file = allowed_dir / "nested" / "sample.ome.tif"
    good_file.parent.mkdir()
    good_file.write_bytes(b"ok")

    secret_file = outside_dir / "credentials.txt"
    secret_file.write_bytes(b"nope")

    allowlist = PathAllowlist([allowed_dir])
    assert allowlist.is_allowed(good_file) is True
    assert allowlist.assert_allowed(good_file) == good_file.resolve()

    traversal = allowed_dir / ".." / "secret" / "credentials.txt"
    assert allowlist.is_allowed(traversal) is False
    with pytest.raises(PermissionError):
        allowlist.assert_allowed(traversal)

    assert allowlist.is_allowed(str(good_file) + "\x00.tif") is False


def test_path_allowlist_rejects_symlink_escape(tmp_path: Path) -> None:
    allowed_dir = tmp_path / "slides"
    outside_dir = tmp_path / "secret"
    allowed_dir.mkdir()
    outside_dir.mkdir()

    secret_file = outside_dir / "escape.tif"
    secret_file.write_bytes(b"secret")

    link_path = allowed_dir / "link.tif"
    try:
        os.symlink(secret_file, link_path)
    except OSError as exc:
        pytest.skip(f"Symlinks unavailable on this host: {exc}")

    allowlist = PathAllowlist([allowed_dir])
    assert allowlist.is_allowed(link_path) is False
    with pytest.raises(PermissionError):
        allowlist.assert_allowed(link_path)


def test_path_allowlist_single_vsi_companion_only(tmp_path: Path) -> None:
    vsi_file = tmp_path / "brain.vsi"
    vsi_file.write_bytes(b"vsi")

    companion_dir = tmp_path / "_brain_"
    companion_dir.mkdir()
    companion_ets = companion_dir / "frame_t_0.ets"
    companion_ets.write_bytes(b"ets")

    evil_companion = tmp_path / "_brain_other"
    evil_companion.mkdir()
    evil_ets = evil_companion / "frame.ets"
    evil_ets.write_bytes(b"no")

    unrelated = tmp_path / "other.tif"
    unrelated.write_bytes(b"no")

    allowlist = PathAllowlist([vsi_file])
    assert allowlist.is_allowed(vsi_file) is True
    assert allowlist.is_allowed(companion_ets) is True
    assert allowlist.is_allowed(evil_ets) is False
    assert allowlist.is_allowed(unrelated) is False
    with pytest.raises(PermissionError):
        allowlist.assert_allowed(unrelated)


def test_path_allowlist_single_mrxs_and_vms_companions(tmp_path: Path) -> None:
    mrxs_file = tmp_path / "biopsy.mrxs"
    mrxs_file.write_bytes(b"mrxs")
    mrxs_dir = tmp_path / "biopsy"
    mrxs_dir.mkdir()
    mrxs_dat = mrxs_dir / "Slidedat.ini"
    mrxs_dat.write_bytes(b"ini")

    vms_file = tmp_path / "hamamatsu.vms"
    vms_file.write_bytes(b"vms")
    vms_opt = tmp_path / "hamamatsu.opt"
    vms_opt.write_bytes(b"opt")
    vms_map = tmp_path / "hamamatsu_macro.jpg"
    vms_map.write_bytes(b"jpg")
    vms_dash = tmp_path / "hamamatsu-001.jpeg"
    vms_dash.write_bytes(b"jpg")
    vms_bad_prefix = tmp_path / "hamamatsu2.jpg"
    vms_bad_prefix.write_bytes(b"no")
    vms_bad_ext = tmp_path / "hamamatsu_notes.tif"
    vms_bad_ext.write_bytes(b"no")

    allowlist = PathAllowlist([mrxs_file, vms_file])
    assert allowlist.is_allowed(mrxs_file) is True
    assert allowlist.is_allowed(mrxs_dat) is True
    assert allowlist.is_allowed(vms_file) is True
    assert allowlist.is_allowed(vms_opt) is True
    assert allowlist.is_allowed(vms_map) is True
    assert allowlist.is_allowed(vms_dash) is True
    assert allowlist.is_allowed(vms_bad_prefix) is False
    assert allowlist.is_allowed(vms_bad_ext) is False


def test_path_allowlist_single_vsi_rejects_symlinked_companion_dir(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    outside_file = outside / "leak.ets"
    outside_file.write_bytes(b"leak")

    slides = tmp_path / "slides"
    slides.mkdir()
    vsi_file = slides / "case.vsi"
    vsi_file.write_bytes(b"vsi")

    sym_comp = slides / "_case_"
    try:
        os.symlink(outside, sym_comp, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"Directory symlinks unavailable on this host: {exc}")

    allowlist = PathAllowlist([vsi_file])
    assert allowlist.is_allowed(vsi_file) is True
    assert allowlist.is_allowed(outside_file) is False


def test_path_allowlist_rejects_windows_junction_escape(tmp_path: Path) -> None:
    if os.name != "nt":
        pytest.skip("Windows NTFS junction test")
    import _winapi

    allowed_dir = tmp_path / "slides"
    outside_dir = tmp_path / "secret"
    allowed_dir.mkdir()
    outside_dir.mkdir()
    secret_file = outside_dir / "leak.ets"
    secret_file.write_bytes(b"secret")

    # Directory root junction escape
    dir_junction = allowed_dir / "escape_dir"
    try:
        _winapi.CreateJunction(str(outside_dir), str(dir_junction))
    except OSError as exc:
        pytest.skip(f"Windows junctions unavailable in this environment: {exc}")
    dir_allowlist = PathAllowlist([allowed_dir])
    assert dir_allowlist.is_allowed(dir_junction / "leak.ets") is False
    with pytest.raises(PermissionError):
        dir_allowlist.assert_allowed(dir_junction / "leak.ets")

    # Single .vsi companion directory junction escape (both outside and sibling redirect)
    vsi_file = allowed_dir / "case.vsi"
    vsi_file.write_bytes(b"vsi")
    comp_junction = allowed_dir / "_case_"
    _winapi.CreateJunction(str(outside_dir), str(comp_junction))
    vsi_allowlist = PathAllowlist([vsi_file])
    assert vsi_allowlist.is_allowed(comp_junction / "leak.ets") is False
    assert vsi_allowlist.is_allowed(secret_file) is False

    sibling_secret = allowed_dir / "other_data"
    sibling_secret.mkdir()
    sibling_file = sibling_secret / "private.ets"
    sibling_file.write_bytes(b"private")
    vsi_file2 = allowed_dir / "case2.vsi"
    vsi_file2.write_bytes(b"vsi2")
    comp_junction2 = allowed_dir / "_case2_"
    _winapi.CreateJunction(str(sibling_secret), str(comp_junction2))
    vsi_allowlist2 = PathAllowlist([vsi_file2])
    assert vsi_allowlist2.is_allowed(comp_junction2 / "private.ets") is False
    assert vsi_allowlist2.is_allowed(sibling_file) is False


def test_path_allowlist_symlink_escape_logic_portable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    allowed_dir = tmp_path / "slides"
    outside_dir = tmp_path / "secret"
    allowed_dir.mkdir()
    outside_dir.mkdir()

    vsi_file = allowed_dir / "case.vsi"
    vsi_file.write_bytes(b"vsi")
    link_file = allowed_dir / "escape.tif"
    link_file.write_bytes(b"stub")
    comp_dir = allowed_dir / "_case_"
    comp_dir.mkdir()
    secret_file = outside_dir / "secret.ets"
    secret_file.write_bytes(b"secret")

    orig_resolve = Path.resolve
    orig_is_symlink = Path.is_symlink

    def fake_resolve(self: Path, strict: bool = False) -> Path:
        if self == link_file:
            return orig_resolve(secret_file, strict=strict)
        if self == comp_dir:
            return orig_resolve(outside_dir, strict=strict)
        return orig_resolve(self, strict=strict)

    # First verify directory root rejects resolved escape even if not reported as symlink
    monkeypatch.setattr(Path, "resolve", fake_resolve)
    dir_allowlist = PathAllowlist([allowed_dir])
    assert dir_allowlist.is_allowed(link_file) is False
    with pytest.raises(PermissionError):
        dir_allowlist.assert_allowed(link_file)

    # Verify single .vsi companion rejects redirected companion dir even if is_symlink() is False
    vsi_allowlist = PathAllowlist([vsi_file])
    assert vsi_allowlist.is_allowed(comp_dir / "secret.ets") is False
    assert vsi_allowlist.is_allowed(secret_file) is False

    # Verify single .vsi companion rejects symlinked companion dir reported by is_symlink()
    monkeypatch.setattr(
        Path, "is_symlink", lambda self: True if self == comp_dir else orig_is_symlink(self)
    )
    vsi_allowlist_sym = PathAllowlist([vsi_file])
    assert vsi_allowlist_sym.is_allowed(comp_dir / "secret.ets") is False


def test_sdtr_roundtrip_and_empty_and_validation() -> None:
    x = np.array([1.25, 2.5, 100.75], dtype="<f4")
    y = np.array([3.5, 4.25, 200.0], dtype="<f4")
    gene_idx = np.array([0, 7, 65535], dtype="<u2")

    buf = pack_transcripts(x, y, gene_idx, total_in_viewport=12345, subsampled=True)
    magic, version, flags, returned, total = struct.unpack_from("<4sHHII", buf, 0)
    assert magic == MAGIC_SDTR
    assert version == 1
    assert flags == SDTR_FLAG_SUBSAMPLED
    assert returned == 3
    assert total == 12345
    assert len(buf) == 16 + 3 * (4 + 4 + 2)

    out = unpack_transcripts(buf)
    assert out.returned_count == 3
    assert out.total_in_viewport == 12345
    assert out.subsampled is True
    np.testing.assert_array_equal(out.x, x)
    np.testing.assert_array_equal(out.y, y)
    np.testing.assert_array_equal(out.gene_idx, gene_idx)

    empty_buf = pack_transcripts(
        np.array([], dtype="<f4"),
        np.array([], dtype="<f4"),
        np.array([], dtype="<u2"),
        total_in_viewport=0,
        subsampled=False,
    )
    assert len(empty_buf) == 16
    empty_out = unpack_transcripts(empty_buf)
    assert empty_out.returned_count == 0
    assert empty_out.total_in_viewport == 0
    assert empty_out.subsampled is False
    assert empty_out.x.shape == (0,)
    assert empty_out.gene_idx.dtype == np.dtype("<u2")

    with pytest.raises(ValueError):
        pack_transcripts(np.array([1.0], dtype=np.float64), y[:1], gene_idx[:1], 1)
    with pytest.raises(ValueError):
        pack_transcripts(x, y[:2], gene_idx, 3)
    with pytest.raises(ValueError):
        pack_transcripts(x, y, gene_idx, total_in_viewport=2)
    with pytest.raises(ValueError):
        unpack_transcripts(b"BAD!" + buf[4:])
    with pytest.raises(ValueError):
        unpack_transcripts(buf[:-1])


def test_sdbd_roundtrip_and_empty_and_validation() -> None:
    offsets = np.array([0, 3, 7], dtype="<u4")
    xy = np.array(
        [0, 0, 10, 0, 5, 10, 20, 20, 30, 20, 30, 30, 20, 30],
        dtype="<f4",
    )

    buf = pack_boundaries(offsets, xy, truncated=True)
    magic, version, flags, poly_count, vert_count = struct.unpack_from("<4sHHII", buf, 0)
    assert magic == MAGIC_SDBD
    assert version == 1
    assert flags == SDBD_FLAG_TRUNCATED
    assert poly_count == 2
    assert vert_count == 7
    assert len(buf) == 16 + 3 * 4 + 14 * 4

    out = unpack_boundaries(buf)
    assert out.polygon_count == 2
    assert out.vertex_count == 7
    assert out.truncated is True
    np.testing.assert_array_equal(out.offsets, offsets)
    np.testing.assert_array_equal(out.xy, xy)

    empty_buf = pack_boundaries(
        np.array([0], dtype="<u4"),
        np.array([], dtype="<f4"),
        truncated=False,
    )
    assert len(empty_buf) == 20
    empty_out = unpack_boundaries(empty_buf)
    assert empty_out.polygon_count == 0
    assert empty_out.vertex_count == 0
    assert empty_out.truncated is False
    np.testing.assert_array_equal(empty_out.offsets, np.array([0], dtype="<u4"))
    assert empty_out.xy.shape == (0,)

    with pytest.raises(ValueError):
        pack_boundaries(np.array([1, 3], dtype="<u4"), np.zeros(6, dtype="<f4"))
    with pytest.raises(ValueError):
        pack_boundaries(np.array([0, 5, 3], dtype="<u4"), np.zeros(6, dtype="<f4"))
    with pytest.raises(ValueError):
        pack_boundaries(offsets, xy.reshape(7, 2))
    with pytest.raises(ValueError):
        pack_boundaries(offsets, xy[:-1])
    with pytest.raises(ValueError):
        unpack_boundaries(b"NOPE" + buf[4:])
    with pytest.raises(ValueError):
        unpack_boundaries(buf + b"\x00")


def test_sdsp_roundtrip_and_empty_and_validation() -> None:
    x = np.array([10.0, 20.5], dtype="<f4")
    y = np.array([30.25, 40.75], dtype="<f4")
    in_tissue = np.array([1, 0], dtype=np.uint8)

    buf = pack_spots(
        x,
        y,
        in_tissue,
        total_in_viewport=5000,
        spot_radius_px=12.5,
        subsampled=True,
        is_square_bin=True,
    )
    magic, version, flags, returned, total, radius = struct.unpack_from(
        "<4sHHIIf", buf, 0
    )
    assert magic == MAGIC_SDSP
    assert version == 1
    assert flags == (SDSP_FLAG_SUBSAMPLED | SDSP_FLAG_SQUARE_BIN)
    assert returned == 2
    assert total == 5000
    assert radius == pytest.approx(12.5)
    assert len(buf) == 20 + 2 * (4 + 4 + 1)

    out = unpack_spots(buf)
    assert out.returned_count == 2
    assert out.total_in_viewport == 5000
    assert out.subsampled is True
    assert out.is_square_bin is True
    assert out.spot_radius_px == pytest.approx(12.5)
    np.testing.assert_array_equal(out.x, x)
    np.testing.assert_array_equal(out.y, y)
    np.testing.assert_array_equal(out.in_tissue, in_tissue)

    empty_buf = pack_spots(
        np.array([], dtype="<f4"),
        np.array([], dtype="<f4"),
        np.array([], dtype=np.uint8),
        total_in_viewport=0,
        spot_radius_px=0.0,
    )
    assert len(empty_buf) == 20
    empty_out = unpack_spots(empty_buf)
    assert empty_out.returned_count == 0
    assert empty_out.subsampled is False
    assert empty_out.is_square_bin is False
    assert empty_out.in_tissue.dtype == np.uint8

    with pytest.raises(ValueError):
        pack_spots(x, y, np.array([1, 0], dtype=np.int32), 2, 5.0)
    with pytest.raises(ValueError):
        pack_spots(x, y, in_tissue, 2, -1.0)
    with pytest.raises(ValueError):
        pack_spots(x, y, in_tissue, 1, 5.0)
    with pytest.raises(ValueError):
        unpack_spots(buf[:12])


def test_models_serialize_camelcase_matching_ts_contracts() -> None:
    health = BridgeHealth(
        version="0.1.0",
        pid=42,
        readers={
            "tiff": BridgeReaderCapability(available=True, backend="tifffile"),
            "isyntax": BridgeReaderCapability(
                available=False, backend=None, install_hint="pip install pyisyntax"
            ),
        },
        allowed_roots_count=2,
        dataset_count=3,
    )
    h_json = health.model_dump(by_alias=True, exclude_none=True)
    assert h_json == {
        "status": "ok",
        "version": "0.1.0",
        "pid": 42,
        "readers": {
            "tiff": {"available": True, "backend": "tifffile"},
            "isyntax": {
                "available": False,
                "installHint": "pip install pyisyntax",
            },
        },
        "allowedRootsCount": 2,
        "datasetCount": 3,
    }
    h_with_none = health.model_dump(by_alias=True)
    assert h_with_none["readers"]["isyntax"]["backend"] is None

    ds = BridgeDatasetInfo(
        id="ds1",
        label="Sample 1",
        format_label="OME-TIFF",
        kind="xenium-run",
        group="Xenium",
        scene_index=0,
        reader_available=True,
        has_spatial=True,
        spatial_kind="xenium",
    )
    assert ds.model_dump(by_alias=True, exclude_none=True) == {
        "id": "ds1",
        "label": "Sample 1",
        "formatLabel": "OME-TIFF",
        "kind": "xenium-run",
        "group": "Xenium",
        "sceneIndex": 0,
        "readerAvailable": True,
        "hasSpatial": True,
        "spatialKind": "xenium",
    }

    meta = SlideMetadataModel(
        name="slide.ome.tif",
        format_label="OME-TIFF",
        width=1024,
        height=512,
        levels=[
            PyramidLevelModel(
                level=0,
                width=1024,
                height=512,
                tile_width=256,
                tile_height=256,
                downsample=1.0,
                cols=4,
                rows=2,
            )
        ],
        render_mode="fluorescence",
        dtype="uint16",
        channels=[
            ChannelMetadataModel(
                index=0,
                name="DAPI",
                default_color=(0, 128, 255),
                default_range=(10.0, 4000.0),
                wavelength_nm=461.0,
            )
        ],
        size_z=2,
        size_t=1,
        mpp_x=0.25,
        mpp_y=0.25,
        calibration_source="ome-xml",
        associated_images=[AssociatedImageModel(name="label", width=128, height=64)],
        properties={"scanner": "test"},
    )
    m_json = meta.model_dump(by_alias=True, exclude_none=True)
    assert m_json["formatLabel"] == "OME-TIFF"
    assert m_json["renderMode"] == "fluorescence"
    assert m_json["sizeZ"] == 2
    assert m_json["sizeT"] == 1
    assert m_json["mppX"] == 0.25
    assert m_json["levels"][0]["tileWidth"] == 256
    assert m_json["channels"][0]["defaultColor"] == (0, 128, 255)
    assert m_json["channels"][0]["wavelengthNm"] == 461.0
    assert m_json["associatedImages"][0]["name"] == "label"

    hist = ChannelHistogramModel(bins=[1, 2, 3], min=0.0, max=65535.0, p01=5.0, p998=50000.0)
    assert hist.model_dump(by_alias=True)["p998"] == 50000.0

    summary = SpatialSummary(
        kind="visium-hd",
        available=True,
        has_spots=True,
        total_spots=1000,
        bin_resolutions=["square_008um", "square_016um"],
        active_bin_resolution="square_008um",
        genes=[SpatialGeneInfo(id=0, name="EPCAM", count=250)],
    )
    s_json = summary.model_dump(by_alias=True, exclude_none=True)
    assert s_json["hasSpots"] is True
    assert s_json["totalSpots"] == 1000
    assert s_json["binResolutions"] == ["square_008um", "square_016um"]
    assert s_json["activeBinResolution"] == "square_008um"

    pick = SpatialPickResult(
        kind="cell",
        id="cell-1",
        x=10.0,
        y=20.0,
        distance_px=1.5,
        cell_area_um2=120.5,
        nucleus_area_um2=40.0,
        transcript_count=18,
        top_genes=[TopGeneCount(name="EPCAM", count=6)],
        in_tissue=True,
    )
    p_json = pick.model_dump(by_alias=True, exclude_none=True)
    assert p_json["distancePx"] == 1.5
    assert p_json["cellAreaUm2"] == 120.5
    assert p_json["topGenes"] == [{"name": "EPCAM", "count": 6}]
    assert p_json["inTissue"] is True

    # Verify dataclasses & Protocol exist cleanly
    td = TileData(
        width=64, height=64, channels=3, dtype="uint8", media_type="image/png", payload=b""
    )
    sp = SpatialPaths(kind="xenium", root=Path("."))
    dd = DiscoveredDataset(
        id="d1",
        label="L",
        format_label="OME-TIFF",
        kind="xenium-run",
        primary_path=Path("a.ome.tif"),
        files=[Path("a.ome.tif")],
        reader_key="tiff",
        reader_available=True,
        spatial=sp,
    )
    assert td.width == 64
    assert dd.spatial is sp
    assert hasattr(BridgeSlideReader, "read_tile")
