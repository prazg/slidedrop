from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
import tifffile
from PIL import Image

from slidedrop_bridge.discovery import discover_local_datasets
from slidedrop_bridge.models import BridgeReaderCapability, DiscoveredDataset
from slidedrop_bridge.readers.base import (
    ReaderUnavailableError,
    compute_channel_histogram,
    encode_raw_tile,
    encode_rgba_png,
    make_pyramid_levels,
)
from slidedrop_bridge.readers.czi_reader import CziReader, list_czi_scenes
from slidedrop_bridge.readers.isyntax_reader import IsyntaxReader
from slidedrop_bridge.readers.openslide_reader import OpenSlideNativeReader
from slidedrop_bridge.readers.raster_reader import RasterNativeReader
from slidedrop_bridge.readers.registry import open_slide_reader, probe_reader_capabilities
from slidedrop_bridge.readers.tiff_reader import TiffNativeReader, XeniumFocusTiffReader
from slidedrop_bridge.readers.vsi_reader import VsiReader, list_vsi_scenes
from slidedrop_bridge.security import PathAllowlist


def _write_pyramidal_ome_tiff(path: Path, data: np.ndarray, ome_xml: str) -> None:
    """Write a 2-level SubIFD pyramidal uint16 multi-channel OME-TIFF."""
    c, h, w = data.shape
    level1 = data[:, ::2, ::2]
    with tifffile.TiffWriter(path, bigtiff=False) as tw:
        tw.write(
            data,
            photometric="minisblack",
            tile=(128, 128),
            subifds=1,
            description=ome_xml,
            metadata=None,
        )
        tw.write(
            level1,
            photometric="minisblack",
            tile=(128, 128),
            subfiletype=1,
            metadata=None,
        )


def _write_focus_ome_tiff(
    path: Path,
    plane: np.ndarray,
    channel_name: str,
    color_int: int,
    mpp: float | None = None,
) -> None:
    h, w = plane.shape
    phys = (
        f' PhysicalSizeX="{mpp}" PhysicalSizeXUnit="µm"'
        f' PhysicalSizeY="{mpp}" PhysicalSizeYUnit="µm"'
        if mpp is not None
        else ""
    )
    ome_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06">'
        '<Image ID="Image:0" Name="focus">'
        f'<Pixels ID="Pixels:0" DimensionOrder="XYZCT" Type="uint16"'
        f' SizeX="{w}" SizeY="{h}" SizeZ="1" SizeC="1" SizeT="1"{phys}>'
        f'<Channel ID="Channel:0:0" Name="{channel_name}" Color="{color_int}"/>'
        "<TiffData/></Pixels></Image></OME>"
    )
    with tifffile.TiffWriter(path) as tw:
        tw.write(
            plane,
            photometric="minisblack",
            tile=(128, 128),
            subifds=1,
            description=ome_xml,
            metadata=None,
        )
        tw.write(
            plane[::2, ::2],
            photometric="minisblack",
            tile=(128, 128),
            subfiletype=1,
            metadata=None,
        )


def test_base_helpers_raw_tile_histogram_levels_and_png() -> None:
    arr16 = np.array([[0, 100], [5000, 65535]], dtype=np.uint16)
    tile = encode_raw_tile(arr16)
    assert tile.width == 2
    assert tile.height == 2
    assert tile.channels == 1
    assert tile.dtype == "uint16"
    assert tile.media_type == "application/octet-stream"
    decoded = np.frombuffer(tile.payload, dtype="<u2").reshape(2, 2)
    np.testing.assert_array_equal(decoded, arr16)

    arr_f = np.array([0.0, 1.0, float("nan"), float("inf"), 10.0], dtype=np.float32)
    hist = compute_channel_histogram(arr_f)
    assert len(hist.bins) == 256
    assert sum(hist.bins) == 3
    assert hist.min == pytest.approx(0.0)
    assert hist.max == pytest.approx(10.0)
    assert hist.p01 >= 0.0
    assert hist.p998 <= 10.0

    # Constant array histogram does not crash
    const_hist = compute_channel_histogram(np.full((4, 4), 42, dtype=np.uint16))
    assert len(const_hist.bins) == 256
    assert sum(const_hist.bins) == 16
    assert const_hist.min == 42.0
    assert const_hist.max == 42.0

    rgba = np.zeros((8, 12, 4), dtype=np.uint8)
    rgba[..., 0] = 200
    rgba[..., 3] = 255
    png_bytes = encode_rgba_png(rgba)
    assert png_bytes.startswith(b"\x89PNG")

    levels = make_pyramid_levels([(1024, 512), (512, 256), (256, 128)], tile_size=256)
    assert len(levels) == 3
    assert levels[0].cols == 4 and levels[0].rows == 2 and levels[0].downsample == 1.0
    assert levels[2].cols == 1 and levels[2].rows == 1 and levels[2].downsample == pytest.approx(4.0)


def test_tiff_pyramidal_16bit_ome_xml_exact_bytes_and_histogram(tmp_path: Path) -> None:
    ome_path = tmp_path / "sample.ome.tif"
    h, w = 320, 300
    yy, xx = np.mgrid[0:h, 0:w]
    ch0 = ((yy * 100 + xx * 3) % 60000).astype(np.uint16)
    ch1 = ((xx * 150 + yy * 7) % 50000).astype(np.uint16)
    stack = np.stack([ch0, ch1], axis=0)

    # OME signed int32 RGBA: red = 0xFF0000FF = -16776961, green = 0x00FF00FF = 16711935
    ome_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06">'
        '<Image ID="Image:0" Name="demo">'
        f'<Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint16"'
        f' SizeX="{w}" SizeY="{h}" SizeZ="1" SizeC="2" SizeT="1"'
        ' PhysicalSizeX="250" PhysicalSizeXUnit="nm"'
        ' PhysicalSizeY="0.25" PhysicalSizeYUnit="&#181;m">'
        '<Channel ID="Channel:0:0" Name="DAPI" Color="65535" EmissionWavelength="461"/>'
        '<Channel ID="Channel:0:1" Name="PanCK" Color="16711935" EmissionWavelength="525"/>'
        "<TiffData/></Pixels></Image></OME>"
    )
    _write_pyramidal_ome_tiff(ome_path, stack, ome_xml)

    reader = TiffNativeReader(ome_path)
    try:
        meta = reader.metadata()
        assert meta.render_mode == "fluorescence"
        assert meta.dtype == "uint16"
        assert meta.width == w
        assert meta.height == h
        assert len(meta.levels) == 2
        assert meta.levels[1].width == w // 2
        assert meta.levels[1].height == h // 2
        assert meta.mpp_x == pytest.approx(0.25)
        assert meta.mpp_y == pytest.approx(0.25)
        assert meta.calibration_source == "ome-xml"
        assert [c.name for c in meta.channels] == ["DAPI", "PanCK"]
        assert meta.channels[0].default_color == (0, 0, 255)
        assert meta.channels[1].default_color == (0, 255, 0)
        assert meta.channels[0].wavelength_nm == pytest.approx(461.0)
        assert meta.raw_ome_xml is not None and "DAPI" in meta.raw_ome_xml

        # Read top-left tile and edge tile at level 0 for both channels
        tw, th = meta.levels[0].tile_width, meta.levels[0].tile_height
        tile0 = reader.read_tile(level=0, col=0, row=0, channel=0)
        assert tile0.media_type == "application/octet-stream"
        assert tile0.channels == 1
        assert tile0.dtype == "uint16"
        dec0 = np.frombuffer(tile0.payload, dtype="<u2").reshape(tile0.height, tile0.width)
        np.testing.assert_array_equal(dec0, ch0[0:th, 0:tw])

        last_col = meta.levels[0].cols - 1
        last_row = meta.levels[0].rows - 1
        tile1_edge = reader.read_tile(level=0, col=last_col, row=last_row, channel=1)
        x0, y0 = last_col * tw, last_row * th
        dec1_edge = np.frombuffer(tile1_edge.payload, dtype="<u2").reshape(
            tile1_edge.height, tile1_edge.width
        )
        np.testing.assert_array_equal(dec1_edge, ch1[y0:h, x0:w])

        # Read pyramid level 1 tile
        tile_l1 = reader.read_tile(level=1, col=0, row=0, channel=1)
        dec_l1 = np.frombuffer(tile_l1.payload, dtype="<u2").reshape(tile_l1.height, tile_l1.width)
        expected_l1 = ch1[::2, ::2][0 : tile_l1.height, 0 : tile_l1.width]
        np.testing.assert_array_equal(dec_l1, expected_l1)

        hist = reader.sample_histogram(channel=0)
        assert len(hist.bins) == 256
        assert sum(hist.bins) > 0
        assert hist.max >= hist.p998 >= hist.p01 >= hist.min

        thumb = reader.read_thumbnail(max_dim=128)
        assert thumb is not None and thumb.media_type == "image/png"
        assert thumb.payload.startswith(b"\x89PNG")
    finally:
        reader.close()


def test_tiff_brightfield_legacy_pyramid_aperio_svs_and_qptiff(tmp_path: Path) -> None:
    # Legacy trailing reduced-res pyramid RGB SVS-style TIFF with Aperio MPP
    svs_path = tmp_path / "he_slide.svs"
    rgb = np.zeros((256, 256, 3), dtype=np.uint8)
    rgb[..., 0] = 220
    rgb[..., 1] = 120
    rgb[..., 2] = 180
    label_img = np.full((64, 96, 3), 240, dtype=np.uint8)

    with tifffile.TiffWriter(svs_path) as tw:
        tw.write(
            rgb,
            photometric="rgb",
            tile=(128, 128),
            description="Aperio Image Library v12.0\n256x256 |MPP = 0.504|AppMag = 20",
            metadata=None,
        )
        tw.write(rgb[::2, ::2], photometric="rgb", tile=(128, 128), metadata=None)
        tw.write(
            label_img,
            photometric="rgb",
            description="Aperio Image Library v12.0\nlabel 96x64",
            metadata=None,
        )

    reader = TiffNativeReader(svs_path)
    try:
        meta = reader.metadata()
        assert meta.render_mode == "brightfield"
        assert meta.dtype == "uint8"
        assert len(meta.levels) == 2
        assert meta.mpp_x == pytest.approx(0.504)
        assert meta.mpp_y == pytest.approx(0.504)
        assert meta.calibration_source == "aperio-svs"
        assert any(a.name == "label" for a in meta.associated_images)

        tile = reader.read_tile(level=0, col=0, row=0)
        assert tile.media_type == "image/png"
        assert tile.payload.startswith(b"\x89PNG")

        assoc = reader.read_associated("label")
        assert assoc is not None and assoc.media_type == "image/png"
        assert assoc.width == 96 and assoc.height == 64
    finally:
        reader.close()

    # PerkinElmer QPTIFF metadata parsing
    qptiff_path = tmp_path / "panel.qptiff"
    ch = np.full((128, 128), 1000, dtype=np.uint16)
    qpi_xml = (
        "<PerkinElmer-QPI-ImageDescription>"
        "<ImageType>FullResolution</ImageType>"
        "<Biomarker>CD8</Biomarker>"
        "<Color>255,0,0</Color>"
        "<PixelSize><X>0.49</X><Y>0.49</Y></PixelSize>"
        "</PerkinElmer-QPI-ImageDescription>"
    )
    with tifffile.TiffWriter(qptiff_path) as tw:
        tw.write(ch, photometric="minisblack", description=qpi_xml, metadata=None)
        tw.write(
            np.full((64, 64), 500, dtype=np.uint16),
            photometric="minisblack",
            description="<PerkinElmer-QPI-ImageDescription><ImageType>Thumbnail</ImageType></PerkinElmer-QPI-ImageDescription>",
            metadata=None,
        )
    qp_reader = TiffNativeReader(qptiff_path)
    try:
        qmeta = qp_reader.metadata()
        assert qmeta.channels[0].name == "CD8"
        assert qmeta.channels[0].default_color == (255, 0, 0)
        assert qmeta.mpp_x == pytest.approx(0.49)
        assert qmeta.mpp_y == pytest.approx(0.49)
        assert any(a.name.lower() == "thumbnail" for a in qmeta.associated_images)
    finally:
        qp_reader.close()


def test_xenium_focus_reader_virtual_multichannel_and_pixel_size_fallback(tmp_path: Path) -> None:
    focus_dir = tmp_path / "morphology_focus"
    focus_dir.mkdir()
    p0 = focus_dir / "morphology_focus_0000.ome.tif"
    p1 = focus_dir / "morphology_focus_0001.ome.tif"

    img0 = np.arange(256 * 256, dtype=np.uint16).reshape(256, 256)
    img1 = (np.arange(256 * 256, dtype=np.uint16).reshape(256, 256) * 2) % 65535
    _write_focus_ome_tiff(p0, img0, "DAPI", 65535, mpp=None)
    _write_focus_ome_tiff(p1, img1, "Boundary", 16711935, mpp=None)

    # Deliberately pass unsorted order to verify numeric sorting
    reader = XeniumFocusTiffReader(
        [p1, p0],
        extra_metadata={"mppX": "0.2125", "mppY": "0.2125", "calibrationSource": "experiment.xenium"},
    )
    try:
        meta = reader.metadata()
        assert meta.render_mode == "fluorescence"
        assert meta.dtype == "uint16"
        assert [c.name for c in meta.channels] == ["DAPI", "Boundary"]
        assert meta.mpp_x == pytest.approx(0.2125)
        assert meta.mpp_y == pytest.approx(0.2125)
        assert meta.calibration_source == "experiment.xenium"

        t0 = reader.read_tile(level=0, col=0, row=0, channel=0)
        t1 = reader.read_tile(level=0, col=0, row=0, channel=1)
        np.testing.assert_array_equal(
            np.frombuffer(t0.payload, dtype="<u2").reshape(t0.height, t0.width),
            img0[0 : t0.height, 0 : t0.width],
        )
        np.testing.assert_array_equal(
            np.frombuffer(t1.payload, dtype="<u2").reshape(t1.height, t1.width),
            img1[0 : t1.height, 0 : t1.width],
        )
        hist1 = reader.sample_histogram(channel=1)
        assert len(hist1.bins) == 256
        assert sum(hist1.bins) > 0
    finally:
        reader.close()


def test_raster_native_reader_rgb_png_and_pyramid(tmp_path: Path) -> None:
    img_path = tmp_path / "tissue_hires_image.png"
    arr = np.zeros((1024, 1200, 3), dtype=np.uint8)
    arr[..., 0] = 50
    arr[..., 1] = 150
    arr[..., 2] = 220
    Image.fromarray(arr, mode="RGB").save(img_path)

    reader = RasterNativeReader(
        img_path,
        extra_metadata={"mppX": "1.25", "mppY": "1.25", "calibrationSource": "scalefactors_json"},
    )
    try:
        meta = reader.metadata()
        assert meta.render_mode == "brightfield"
        assert meta.dtype == "uint8"
        assert meta.width == 1200 and meta.height == 1024
        assert len(meta.levels) >= 2
        assert meta.mpp_x == pytest.approx(1.25)
        assert meta.calibration_source == "scalefactors_json"

        tile = reader.read_tile(level=0, col=0, row=0)
        assert tile.media_type == "image/png"
        assert tile.payload.startswith(b"\x89PNG")
        assert tile.width == 256 and tile.height == 256

        thumb = reader.read_thumbnail(max_dim=256)
        assert thumb is not None and thumb.media_type == "image/png"
        assert max(thumb.width, thumb.height) <= 256
    finally:
        reader.close()


def test_discovery_xenium_review_focus_4_no_spatial_leak_to_sibling_he(tmp_path: Path) -> None:
    xenium_dir = tmp_path / "xenium_run_01"
    xenium_dir.mkdir()
    (xenium_dir / "experiment.xenium").write_text(
        json.dumps({"pixel_size": 0.2125, "run_name": "BreastRun", "panel_name": "HumanBreast"}),
        encoding="utf-8",
    )
    (xenium_dir / "transcripts.parquet").write_bytes(b"PAR1")
    (xenium_dir / "cell_boundaries.parquet").write_bytes(b"PAR1")
    (xenium_dir / "nucleus_boundaries.parquet").write_bytes(b"PAR1")
    (xenium_dir / "cells.parquet").write_bytes(b"PAR1")

    focus_dir = xenium_dir / "morphology_focus"
    focus_dir.mkdir()
    _write_focus_ome_tiff(
        focus_dir / "morphology_focus_0000.ome.tif", np.zeros((64, 64), dtype=np.uint16), "DAPI", 65535
    )
    _write_focus_ome_tiff(
        focus_dir / "morphology_focus_0001.ome.tif", np.ones((64, 64), dtype=np.uint16), "Membrane", 16711935
    )
    _write_focus_ome_tiff(
        xenium_dir / "morphology.ome.tif", np.zeros((64, 64), dtype=np.uint16), "DAPI", 65535
    )

    # Sibling unaligned H&E slide MUST NOT receive Xenium spatial overlays!
    he_path = xenium_dir / "post_he.svs"
    with tifffile.TiffWriter(he_path) as tw:
        tw.write(np.zeros((64, 64, 3), dtype=np.uint8), photometric="rgb", metadata=None)

    allowlist = PathAllowlist([xenium_dir])
    caps = probe_reader_capabilities()
    datasets = discover_local_datasets(allowlist, capabilities=caps)

    by_kind = {d.kind: d for d in datasets}
    assert "xenium-morphology-focus" in by_kind
    assert "xenium-run" in by_kind

    focus_ds = by_kind["xenium-morphology-focus"]
    assert focus_ds.spatial is not None
    assert focus_ds.spatial.kind == "xenium"
    assert focus_ds.spatial.transcripts_parquet == (xenium_dir / "transcripts.parquet").resolve()
    assert len(focus_ds.files) == 2
    assert focus_ds.extra_metadata["mppX"] == "0.2125"
    assert focus_ds.group == "BreastRun"

    morph_ds = by_kind["xenium-run"]
    assert morph_ds.spatial is not None
    assert morph_ds.spatial.kind == "xenium"

    he_matches = [d for d in datasets if d.primary_path.name == "post_he.svs"]
    assert len(he_matches) == 1
    assert he_matches[0].spatial is None
    # Ensure IDs are opaque (no path separators or filenames leaked)
    for ds in datasets:
        assert "/" not in ds.id and "\\" not in ds.id and "post_he" not in ds.id
        assert len(ds.id) == 12


def test_discovery_visium_hires_and_visium_hd_nested_bins(tmp_path: Path) -> None:
    # Standard Visium
    visium = tmp_path / "visium_std"
    (visium / "spatial").mkdir(parents=True)
    (visium / "spatial" / "scalefactors_json.json").write_text(
        json.dumps({"tissue_hires_scalef": 0.15, "tissue_lowres_scalef": 0.05, "spot_diameter_fullres": 110.0}),
        encoding="utf-8",
    )
    (visium / "spatial" / "tissue_positions.csv").write_text("barcode,in_tissue\n", encoding="utf-8")
    Image.fromarray(np.zeros((100, 100, 3), dtype=np.uint8)).save(
        visium / "spatial" / "tissue_hires_image.png"
    )
    Image.fromarray(np.zeros((50, 50, 3), dtype=np.uint8)).save(
        visium / "spatial" / "tissue_lowres_image.png"
    )

    # Visium HD with square_008um and square_016um
    vhd = tmp_path / "visium_hd"
    (vhd / "spatial").mkdir(parents=True)
    for res in ("square_008um", "square_016um"):
        bdir = vhd / "binned_outputs" / res / "spatial"
        bdir.mkdir(parents=True)
        (bdir / "tissue_positions.parquet").write_bytes(b"PAR1")
        (bdir / "scalefactors_json.json").write_text(
            json.dumps(
                {
                    "tissue_hires_scalef": 0.25,
                    "tissue_lowres_scalef": 0.05,
                    "spot_diameter_fullres": 16.0 if res == "square_008um" else 32.0,
                    "microns_per_pixel": 0.5,
                }
            ),
            encoding="utf-8",
        )
    Image.fromarray(np.zeros((100, 100, 3), dtype=np.uint8)).save(
        vhd / "spatial" / "tissue_hires_image.png"
    )
    fullres = vhd / "tissue_fullres.btf"
    with tifffile.TiffWriter(fullres, bigtiff=True) as tw:
        tw.write(np.zeros((64, 64, 3), dtype=np.uint8), photometric="rgb", metadata=None)

    allowlist = PathAllowlist([visium, vhd])
    datasets = discover_local_datasets(allowlist, capabilities=probe_reader_capabilities())

    std_hires = [d for d in datasets if d.primary_path == (visium / "spatial" / "tissue_hires_image.png").resolve()]
    assert len(std_hires) == 1
    assert std_hires[0].spatial is not None
    assert std_hires[0].spatial.kind == "visium"
    assert std_hires[0].spatial.scale_factor_to_image == pytest.approx(0.15)
    assert "default" in std_hires[0].spatial.tissue_positions_paths
    assert float(std_hires[0].extra_metadata["mppX"]) == pytest.approx((55.0 / 110.0) / 0.15)

    vhd_full = [d for d in datasets if d.primary_path == fullres.resolve()]
    vhd_hires = [d for d in datasets if d.primary_path == (vhd / "spatial" / "tissue_hires_image.png").resolve()]
    assert len(vhd_full) == 1 and len(vhd_hires) == 1
    assert vhd_full[0].spatial is not None
    assert vhd_full[0].spatial.kind == "visium-hd"
    assert vhd_full[0].spatial.scale_factor_to_image == pytest.approx(1.0)
    assert set(vhd_full[0].spatial.tissue_positions_paths.keys()) == {"square_008um", "square_016um"}
    assert float(vhd_full[0].extra_metadata["mppX"]) == pytest.approx(0.5)
    assert vhd_hires[0].spatial is not None
    assert vhd_hires[0].spatial.scale_factor_to_image == pytest.approx(0.25)
    assert float(vhd_hires[0].extra_metadata["mppX"]) == pytest.approx(2.0)

    # Visium HD where top-level scalefactors_json.json lacks microns_per_pixel and has a
    # different spot_diameter_fullres than binned_outputs/square_008um/spatial/scalefactors_json.json
    vhd_mismatch = tmp_path / "visium_hd_mismatch"
    (vhd_mismatch / "spatial").mkdir(parents=True)
    (vhd_mismatch / "spatial" / "scalefactors_json.json").write_text(
        json.dumps(
            {
                "tissue_hires_scalef": 0.2,
                "tissue_lowres_scalef": 0.05,
                "spot_diameter_fullres": 64.0,  # differs from 8um bin's 16.0!
            }
        ),
        encoding="utf-8",
    )
    b8 = vhd_mismatch / "binned_outputs" / "square_008um" / "spatial"
    b8.mkdir(parents=True)
    (b8 / "tissue_positions.parquet").write_bytes(b"PAR1")
    (b8 / "scalefactors_json.json").write_text(
        json.dumps(
            {
                "tissue_hires_scalef": 0.2,
                "tissue_lowres_scalef": 0.05,
                "spot_diameter_fullres": 16.0,  # 8.0 / 16.0 = 0.5 um/px
            }
        ),
        encoding="utf-8",
    )
    mm_full = vhd_mismatch / "tissue_fullres.tif"
    with tifffile.TiffWriter(mm_full) as tw:
        tw.write(np.zeros((64, 64, 3), dtype=np.uint8), photometric="rgb", metadata=None)

    mm_datasets = discover_local_datasets(
        PathAllowlist([vhd_mismatch]), capabilities=probe_reader_capabilities()
    )
    assert len(mm_datasets) == 1
    assert float(mm_datasets[0].extra_metadata["mppX"]) == pytest.approx(0.5)
    assert mm_datasets[0].extra_metadata["calibrationSource"] == "visium-hd-bin-size"


def test_discovery_review_focus_2_single_vsi_allowlist_isolation(tmp_path: Path) -> None:
    vsi_file = tmp_path / "slide.vsi"
    vsi_file.write_bytes(b"vsi")
    comp = tmp_path / "_slide_"
    comp.mkdir()
    (comp / "frame_t_0.ets").write_bytes(b"ets")
    secret = tmp_path / "secret.tif"
    with tifffile.TiffWriter(secret) as tw:
        tw.write(np.zeros((32, 32), dtype=np.uint8), metadata=None)

    allowlist = PathAllowlist([vsi_file])
    caps = probe_reader_capabilities()
    caps["vsi"] = BridgeReaderCapability(available=False, backend=None, install_hint="pip install slideio")
    datasets = discover_local_datasets(allowlist, capabilities=caps)

    assert len(datasets) == 1
    assert datasets[0].primary_path == vsi_file.resolve()
    assert allowlist.is_allowed(comp / "frame_t_0.ets") is True
    assert all(d.primary_path.name != "secret.tif" for d in datasets)


def test_discovery_skips_symlink_escape(tmp_path: Path) -> None:
    allowed_dir = tmp_path / "allowed"
    outside_dir = tmp_path / "outside"
    allowed_dir.mkdir()
    outside_dir.mkdir()
    secret = outside_dir / "escape.tif"
    with tifffile.TiffWriter(secret) as tw:
        tw.write(np.zeros((16, 16), dtype=np.uint8), metadata=None)
    link_path = allowed_dir / "escape.tif"
    try:
        os.symlink(secret, link_path)
    except OSError as exc:
        pytest.skip(f"Symlinks unavailable on this host: {exc}")

    allowlist = PathAllowlist([allowed_dir])
    datasets = discover_local_datasets(allowlist, capabilities=probe_reader_capabilities())
    assert datasets == []


def test_discovery_skips_symlink_escape_portable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    allowed_dir = tmp_path / "allowed"
    outside_dir = tmp_path / "outside"
    allowed_dir.mkdir()
    outside_dir.mkdir()
    secret = outside_dir / "escape.tif"
    with tifffile.TiffWriter(secret) as tw:
        tw.write(np.zeros((16, 16), dtype=np.uint8), metadata=None)
    stub = allowed_dir / "escape.tif"
    stub.write_bytes(b"stub")

    orig_resolve = Path.resolve

    def fake_resolve(self: Path, strict: bool = False) -> Path:
        if self == stub:
            return orig_resolve(secret, strict=strict)
        return orig_resolve(self, strict=strict)

    monkeypatch.setattr(Path, "resolve", fake_resolve)
    allowlist = PathAllowlist([allowed_dir])
    datasets = discover_local_datasets(allowlist, capabilities=probe_reader_capabilities())
    assert datasets == []


def test_discovery_missing_optional_reader_and_multiscene(tmp_path: Path) -> None:
    isyn = tmp_path / "case.isyntax"
    isyn.write_bytes(b"stub")
    czi = tmp_path / "multi.czi"
    czi.write_bytes(b"stub")
    vsi = tmp_path / "multi.vsi"
    vsi.write_bytes(b"stub")

    caps = probe_reader_capabilities()
    caps["isyntax"] = BridgeReaderCapability(
        available=False, backend=None, install_hint="pip install pyisyntax"
    )
    caps["czi"] = BridgeReaderCapability(available=True, backend="mock")
    caps["vsi"] = BridgeReaderCapability(available=True, backend="mock")

    def fake_lister(path: Path, ext: str) -> list[tuple[int, str]]:
        if ext in {".czi", ".vsi"}:
            return [(0, "Tissue A"), (1, "Tissue B")]
        return []

    allowlist = PathAllowlist([tmp_path])
    datasets = discover_local_datasets(allowlist, capabilities=caps, scene_lister=fake_lister)

    isyn_ds = [d for d in datasets if d.primary_path.name == "case.isyntax"]
    assert len(isyn_ds) == 1
    assert isyn_ds[0].reader_available is False
    assert isyn_ds[0].install_hint == "pip install pyisyntax"

    with pytest.raises(ReaderUnavailableError) as exc_info:
        open_slide_reader(isyn_ds[0], allowlist=allowlist)
    assert exc_info.value.reader_key == "isyntax"
    assert "pyisyntax" in exc_info.value.install_hint

    czi_ds = sorted([d for d in datasets if d.primary_path.name == "multi.czi"], key=lambda x: x.scene_index or 0)
    assert len(czi_ds) == 2
    assert [d.scene_index for d in czi_ds] == [0, 1]
    assert czi_ds[0].id != czi_ds[1].id
    assert "Tissue A" in czi_ds[0].label and "Tissue B" in czi_ds[1].label

    vsi_ds = sorted([d for d in datasets if d.primary_path.name == "multi.vsi"], key=lambda x: x.scene_index or 0)
    assert len(vsi_ds) == 2
    assert [d.scene_index for d in vsi_ds] == [0, 1]
    assert vsi_ds[0].id != vsi_ds[1].id


def test_mocked_czi_reader_and_scene_filtering(tmp_path: Path) -> None:
    czi_path = tmp_path / "scan.czi"
    czi_path.write_bytes(b"czi")

    class FakeRect:
        def __init__(self, x: int, y: int, w: int, h: int) -> None:
            self.x, self.y, self.w, self.h = x, y, w, h

    class FakeCziDoc:
        def __init__(self) -> None:
            self.scenes_bounding_rectangle = {
                0: FakeRect(0, 0, 512, 256),
                1: FakeRect(600, 0, 512, 256),
                2: FakeRect(0, 300, 128, 64),
            }
            self.total_bounding_box = {"X": (0, 1112), "Y": (0, 364), "C": (0, 2)}
            self.metadata = (
                "<ImageDocument><Metadata>"
                "<Scaling><Items>"
                '<Distance Id="X"><Value>2.5e-7</Value></Distance>'
                '<Distance Id="Y"><Value>2.5e-7</Value></Distance>'
                "</Items></Scaling>"
                "<Information><Image><Scenes>"
                '<Scene Index="0" Name="Tumor Core"/>'
                '<Scene Index="1" Name="Margin"/>'
                '<Scene Index="2" Name="Label Overview"/>'
                "</Scenes></Image></Information>"
                "<DisplaySetting><Channels>"
                '<Channel Name="DAPI" Color="#FF0000FF"/>'
                '<Channel Name="GFP" Color="#FF00FF00"/>'
                "</Channels></DisplaySetting>"
                "</Metadata></ImageDocument>"
            )

        def get_channel_pixel_type(self, ch: int) -> str:
            return "Gray16"

        def read(self, roi=None, scene=0, plane=None, zoom=1.0, pixel_type=None):
            x, y, w, h = roi
            rw = max(1, int(round(w * zoom)))
            rh = max(1, int(round(h * zoom)))
            ch = (plane or {}).get("C", 0)
            return np.full((rh, rw, 1), 1000 + ch * 500 + scene * 10, dtype=np.uint16)

        def get_attachment_names(self) -> list[str]:
            return ["Label"]

        def read_attachment(self, name: str) -> np.ndarray:
            return np.full((32, 48, 3), 200, dtype=np.uint8)

        def __enter__(self) -> FakeCziDoc:
            return self

        def __exit__(self, *args) -> None:
            return None

    fake_backend = SimpleNamespace(open_czi=lambda p: FakeCziDoc())
    scenes = list_czi_scenes(czi_path, backend=fake_backend)
    assert scenes == [(0, "Tumor Core"), (1, "Margin")]

    reader = CziReader(czi_path, scene_index=1, backend=fake_backend)
    try:
        meta = reader.metadata()
        assert meta.render_mode == "fluorescence"
        assert meta.dtype == "uint16"
        assert meta.mpp_x == pytest.approx(0.25)
        assert meta.mpp_y == pytest.approx(0.25)
        assert [c.name for c in meta.channels] == ["DAPI", "GFP"]
        assert any(a.name == "Label" for a in meta.associated_images)

        tile = reader.read_tile(level=0, col=0, row=0, channel=1)
        assert tile.media_type == "application/octet-stream"
        dec = np.frombuffer(tile.payload, dtype="<u2").reshape(tile.height, tile.width)
        assert int(dec[0, 0]) == 1510

        assoc = reader.read_associated("Label")
        assert assoc is not None and assoc.media_type == "image/png"
    finally:
        reader.close()

    # Brightfield BGR -> RGB conversion check
    class FakeBrightCziDoc(FakeCziDoc):
        def __init__(self) -> None:
            super().__init__()
            self.total_bounding_box = {"X": (0, 256), "Y": (0, 256), "C": (0, 1)}

        def get_channel_pixel_type(self, ch: int) -> str:
            return "Bgr24"

        def read(self, roi=None, scene=0, plane=None, zoom=1.0, pixel_type=None):
            # Pure blue in BGR -> (B=255, G=0, R=0)
            arr = np.zeros((256, 256, 3), dtype=np.uint8)
            arr[..., 0] = 255
            return arr

    bf_reader = CziReader(czi_path, scene_index=0, backend=SimpleNamespace(open_czi=lambda p: FakeBrightCziDoc()))
    try:
        bf_meta = bf_reader.metadata()
        assert bf_meta.render_mode == "brightfield"
        bf_tile = bf_reader.read_tile(level=0, col=0, row=0)
        assert bf_tile.media_type == "image/png"
        import io

        im = np.asarray(Image.open(io.BytesIO(bf_tile.payload)))
        assert tuple(im[0, 0, :3]) == (0, 0, 255)  # RGB blue
    finally:
        bf_reader.close()

    # Raw JPEG bytes attachment decoded via Pillow -> real dimensions & valid PNG bytes
    import io

    jpeg_buf = io.BytesIO()
    Image.new("RGB", (48, 32), (10, 200, 30)).save(jpeg_buf, format="JPEG")
    jpeg_bytes = jpeg_buf.getvalue()

    class FakeJpegCziDoc(FakeCziDoc):
        def read_attachment(self, name: str) -> bytes:
            return jpeg_bytes

    jpeg_czi = CziReader(czi_path, scene_index=0, backend=SimpleNamespace(open_czi=lambda p: FakeJpegCziDoc()))
    try:
        j_assoc = jpeg_czi.read_associated("Label")
        assert j_assoc is not None
        assert j_assoc.media_type == "image/png"
        assert j_assoc.width == 48 and j_assoc.height == 32
        assert j_assoc.payload.startswith(b"\x89PNG")
    finally:
        jpeg_czi.close()

    class FakeBadBytesCziDoc(FakeCziDoc):
        def read_attachment(self, name: str) -> bytes:
            return b"not-an-image"

    bad_czi = CziReader(czi_path, scene_index=0, backend=SimpleNamespace(open_czi=lambda p: FakeBadBytesCziDoc()))
    try:
        assert bad_czi.read_associated("Label") is None
    finally:
        bad_czi.close()


def test_mocked_vsi_reader_and_scene_filtering(tmp_path: Path) -> None:
    vsi_path = tmp_path / "brain.vsi"
    vsi_path.write_bytes(b"vsi")

    class FakeScene:
        def __init__(self, name: str, w: int, h: int, channels: int, dtype: np.dtype) -> None:
            self.name = name
            self.rect = (0, 0, w, h)
            self.num_channels = channels
            self._dtype = dtype

        def get_resolution(self) -> tuple[float, float]:
            return (3.45e-7, 3.45e-7)

        def get_channel_name(self, idx: int) -> str:
            return f"Ch{idx}"

        def get_channel_data_type(self, idx: int) -> np.dtype:
            return self._dtype

        def read_block(self, rect=None, size=None, channel_indices=None):
            sw, sh = size
            if channel_indices:
                return np.full((sh, sw), 300 + channel_indices[0] * 100, dtype=self._dtype)
            arr = np.zeros((sh, sw, 3), dtype=np.uint8)
            arr[..., 0] = 180
            return arr

    class FakeSlide:
        def __init__(self) -> None:
            self._scenes = [
                FakeScene("Tissue 1", 1024, 512, 2, np.dtype(np.uint16)),
                FakeScene("Tissue 2", 512, 512, 3, np.dtype(np.uint8)),
                FakeScene("macro", 200, 100, 3, np.dtype(np.uint8)),
                FakeScene("label", 100, 100, 3, np.dtype(np.uint8)),
            ]
            self.num_scenes = len(self._scenes)

        def get_scene(self, idx: int) -> FakeScene:
            return self._scenes[idx]

        def close(self) -> None:
            return None

    fake_slideio = SimpleNamespace(open_slide=lambda p, driver: FakeSlide())
    scenes = list_vsi_scenes(vsi_path, backend=fake_slideio)
    assert scenes == [(0, "Tissue 1"), (1, "Tissue 2")]

    fl_reader = VsiReader(vsi_path, scene_index=0, backend=fake_slideio)
    try:
        meta = fl_reader.metadata()
        assert meta.render_mode == "fluorescence"
        assert meta.dtype == "uint16"
        assert meta.mpp_x == pytest.approx(0.345)
        assert {a.name for a in meta.associated_images} == {"macro", "label"}
        t = fl_reader.read_tile(level=0, col=0, row=0, channel=1)
        assert t.media_type == "application/octet-stream"
        assert int(np.frombuffer(t.payload, dtype="<u2")[0]) == 400
        assoc = fl_reader.read_associated("macro")
        assert assoc is not None and assoc.media_type == "image/png"
    finally:
        fl_reader.close()

    bf_reader = VsiReader(vsi_path, scene_index=1, backend=fake_slideio)
    try:
        assert bf_reader.metadata().render_mode == "brightfield"
        t = bf_reader.read_tile(level=0, col=0, row=0)
        assert t.media_type == "image/png"
    finally:
        bf_reader.close()


def test_mocked_isyntax_reader(tmp_path: Path) -> None:
    isyn_path = tmp_path / "philips.isyntax"
    isyn_path.write_bytes(b"isyn")
    closed = False

    class FakeISyntax:
        def __init__(self) -> None:
            self.dimensions = (1024, 512)
            self.level_count = 2
            self.level_dimensions = [(1024, 512), (512, 256)]
            self.level_downsamples = [1.0, 2.0]
            self.mpp_x = 0.25
            self.mpp_y = 0.25
            self.tile_width = 256
            self.tile_height = 256

        def read_region(self, x: int, y: int, width: int, height: int, level: int) -> np.ndarray:
            arr = np.zeros((height, width, 4), dtype=np.uint8)
            arr[..., 0] = (x + level * 50) % 255
            arr[..., 3] = 255
            return arr

        def read_macro_image(self) -> np.ndarray:
            return np.full((32, 64, 3), 128, dtype=np.uint8)

        def read_label_image(self) -> np.ndarray:
            return np.full((32, 32, 3), 240, dtype=np.uint8)

        def close(self) -> None:
            nonlocal closed
            closed = True

    fake_backend = SimpleNamespace(ISyntax=SimpleNamespace(open=lambda p: FakeISyntax()))
    reader = IsyntaxReader(isyn_path, backend=fake_backend)
    meta = reader.metadata()
    assert meta.render_mode == "brightfield"
    assert meta.width == 1024 and meta.height == 512
    assert meta.mpp_x == pytest.approx(0.25)
    assert len(meta.levels) == 2
    assert {a.name for a in meta.associated_images} == {"macro", "label"}

    tile = reader.read_tile(level=1, col=1, row=0)
    assert tile.media_type == "image/png"
    assert tile.width == 256 and tile.height == 256

    macro = reader.read_associated("macro")
    assert macro is not None and macro.media_type == "image/png"
    reader.close()
    assert closed is True

    # Raw JPEG bytes returned by pyisyntax read_macro_image / read_label_image
    import io

    jpeg_buf = io.BytesIO()
    Image.new("RGB", (64, 36), (120, 60, 240)).save(jpeg_buf, format="JPEG")
    jpeg_bytes = jpeg_buf.getvalue()

    class FakeJpegISyntax(FakeISyntax):
        def read_macro_image(self) -> bytes:
            return jpeg_bytes

        def read_label_image(self) -> bytes:
            return b"corrupt-bytes"

    jpeg_reader = IsyntaxReader(
        isyn_path, backend=SimpleNamespace(ISyntax=SimpleNamespace(open=lambda p: FakeJpegISyntax()))
    )
    try:
        j_macro = jpeg_reader.read_associated("macro")
        assert j_macro is not None
        assert j_macro.media_type == "image/png"
        assert j_macro.width == 64 and j_macro.height == 36
        assert j_macro.payload.startswith(b"\x89PNG")
        assert jpeg_reader.read_associated("label") is None
    finally:
        jpeg_reader.close()


def test_mocked_openslide_reader_level0_coord_conversion(tmp_path: Path) -> None:
    ndpi_path = tmp_path / "scan.ndpi"
    ndpi_path.write_bytes(b"ndpi")
    calls: list[tuple[tuple[int, int], int, tuple[int, int]]] = []

    class FakeOpenSlide:
        def __init__(self, path: str) -> None:
            self.dimensions = (2048, 1024)
            self.level_dimensions = ((2048, 1024), (512, 256))
            self.level_downsamples = (1.0, 4.0)
            self.properties = {
                "openslide.mpp-x": "0.46",
                "openslide.mpp-y": "0.46",
                "openslide.vendor": "hamamatsu",
            }
            self.associated_images = {
                "macro": Image.new("RGB", (80, 40), (200, 200, 200)),
                "label": Image.new("RGB", (40, 40), (255, 255, 255)),
            }

        def read_region(self, location: tuple[int, int], level: int, size: tuple[int, int]) -> Image.Image:
            calls.append((location, level, size))
            return Image.new("RGBA", size, (10, 20, 30, 255))

        def get_thumbnail(self, size: tuple[int, int]) -> Image.Image:
            return Image.new("RGB", (128, 64), (10, 20, 30))

        def close(self) -> None:
            return None

    fake_backend = SimpleNamespace(OpenSlide=FakeOpenSlide)
    reader = OpenSlideNativeReader(ndpi_path, backend=fake_backend)
    try:
        meta = reader.metadata()
        assert meta.render_mode == "brightfield"
        assert meta.mpp_x == pytest.approx(0.46)
        assert meta.mpp_y == pytest.approx(0.46)
        assert meta.calibration_source == "openslide"
        assert {a.name for a in meta.associated_images} == {"macro", "label"}

        tile = reader.read_tile(level=1, col=1, row=0)
        assert tile.media_type == "image/png"
        assert calls[-1] == ((1024, 0), 1, (256, 256))

        assoc = reader.read_associated("label")
        assert assoc is not None and assoc.media_type == "image/png"
        thumb = reader.read_thumbnail(max_dim=128)
        assert thumb is not None and thumb.media_type == "image/png"
    finally:
        reader.close()


def test_registry_capabilities_and_allowlist_enforcement(tmp_path: Path) -> None:
    caps = probe_reader_capabilities()
    expected_keys = {"czi", "isyntax", "vsi", "openslide", "tifffile", "raster", "duckdb"}
    assert set(caps.keys()) == expected_keys
    assert caps["tifffile"].available is True
    assert caps["raster"].available is True
    for cap in caps.values():
        # backend key must always be explicitly present in model_dump
        assert "backend" in cap.model_dump(by_alias=True)

    outside = tmp_path / "outside.png"
    allowed_dir = tmp_path / "allowed"
    allowed_dir.mkdir()
    Image.new("RGB", (32, 32), (1, 2, 3)).save(outside)

    ds = DiscoveredDataset(
        id="deadbeef0123",
        label="outside.png",
        format_label="PNG",
        kind="raster",
        primary_path=outside,
        files=[outside],
        reader_key="raster",
        reader_available=True,
    )
    allowlist = PathAllowlist([allowed_dir])
    with pytest.raises(PermissionError):
        open_slide_reader(ds, allowlist=allowlist)


def _split_jpeg_tables(jpeg_bytes: bytes) -> tuple[bytes, bytes]:
    """Split a baseline JPEG stream into (JPEGTables tag 347, abbreviated tile stream).

    DQT (0xFFDB) and DHT (0xFFC4) segments move exclusively into JPEGTables so
    decoding the tile fails unless jpegtables=kf.jpegtables is supplied.
    """
    assert jpeg_bytes[:2] == b"\xff\xd8"
    pos = 2
    tables = bytearray(b"\xff\xd8")
    abbrev = bytearray(b"\xff\xd8")
    n = len(jpeg_bytes)
    while pos < n:
        if jpeg_bytes[pos] != 0xFF:
            raise AssertionError(f"Expected JPEG marker at offset {pos}")
        marker = jpeg_bytes[pos : pos + 2]
        if marker == b"\xff\xda":  # SOS: copy remainder verbatim
            abbrev.extend(jpeg_bytes[pos:])
            break
        if marker == b"\xff\xd9":  # EOI
            abbrev.extend(marker)
            break
        seg_len = int.from_bytes(jpeg_bytes[pos + 2 : pos + 4], "big")
        seg = jpeg_bytes[pos : pos + 2 + seg_len]
        if marker in (b"\xff\xdb", b"\xff\xc4"):
            tables.extend(seg)
        else:
            abbrev.extend(seg)
        pos += 2 + seg_len
    tables.extend(b"\xff\xd9")
    return bytes(tables), bytes(abbrev)


def _write_tiled_jpeg_with_jpegtables(path: Path, rgb: np.ndarray, tile_size: int = 256) -> None:
    """Write a minimal tiled JPEG RGB TIFF carrying abbreviated tiles and JPEGTables (tag 347)."""
    import imagecodecs
    import struct

    h, w, spp = rgb.shape
    assert h % tile_size == 0 and w % tile_size == 0 and spp == 3
    jpegtables: bytes | None = None
    tiles: list[bytes] = []
    for r in range(0, h, tile_size):
        for c in range(0, w, tile_size):
            raw = imagecodecs.jpeg8_encode(rgb[r : r + tile_size, c : c + tile_size], level=90)
            tbl, abbrev = _split_jpeg_tables(raw)
            if jpegtables is None:
                jpegtables = tbl
            tiles.append(abbrev)
    assert jpegtables is not None

    # Build a classic little-endian TIFF with 14 sorted IFD entries including tag 347 (JPEGTables)
    out = bytearray(b"II\x2a\x00\x08\x00\x00\x00")
    num_entries = 14
    ifd_offset = len(out)
    data_offset = ifd_offset + 2 + num_entries * 12 + 4
    ext = bytearray()

    def _alloc(blob: bytes) -> int:
        nonlocal data_offset
        if len(ext) % 2:
            ext.append(0)
        off = data_offset + len(ext)
        ext.extend(blob)
        return off

    bps_off = _alloc(struct.pack("<HHH", 8, 8, 8))
    ycbcr_off = _alloc(struct.pack("<HH", 2, 2))
    tables_off = _alloc(jpegtables)
    tile_bytecounts = [len(t) for t in tiles]
    tile_offsets = [_alloc(t) for t in tiles]
    offsets_off = _alloc(struct.pack(f"<{len(tiles)}I", *tile_offsets))
    counts_off = _alloc(struct.pack(f"<{len(tiles)}I", *tile_bytecounts))

    # IFD tags MUST be sorted by numeric tag ID
    entries = [
        (256, 4, 1, w),                                  # ImageWidth
        (257, 4, 1, h),                                  # ImageLength
        (258, 3, 3, bps_off),                            # BitsPerSample
        (259, 3, 1, 7),                                  # Compression = JPEG (7)
        (262, 3, 1, 6),                                  # Photometric = YCbCr (6)
        (277, 3, 1, spp),                                # SamplesPerPixel
        (284, 3, 1, 1),                                  # PlanarConfiguration = contig
        (322, 4, 1, tile_size),                          # TileWidth
        (323, 4, 1, tile_size),                          # TileLength
        (324, 4, len(tiles), offsets_off),               # TileOffsets
        (325, 4, len(tiles), counts_off),                # TileByteCounts
        (347, 7, len(jpegtables), tables_off),           # JPEGTables
        (530, 3, 2, ycbcr_off),                          # YCbCrSubSampling
        (531, 3, 1, 1),                                  # YCbCrPositioning
    ]
    assert len(entries) == num_entries
    out.extend(struct.pack("<H", num_entries))
    for tag, typ, cnt, val in entries:
        out.extend(struct.pack("<HHII", tag, typ, cnt, val))
    out.extend(struct.pack("<I", 0))  # next IFD = 0
    out.extend(ext)
    path.write_bytes(out)


def test_tiff_tiled_jpeg_and_lzw_decode_fast_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import io

    # 1. Tiled JPEG RGB TIFF with shared JPEGTables (tag 347) and abbreviated tile streams
    jpeg_path = tmp_path / "tiled_jpeg.tif"
    rgb = np.zeros((512, 512, 3), dtype=np.uint8)
    yy, xx = np.mgrid[0:512, 0:512]
    rgb[..., 0] = (xx % 256).astype(np.uint8)
    rgb[..., 1] = (yy % 256).astype(np.uint8)
    rgb[..., 2] = 160
    _write_tiled_jpeg_with_jpegtables(jpeg_path, rgb, tile_size=256)
    with tifffile.TiffFile(jpeg_path) as tf:
        assert tf.pages[0].jpegtables is not None

    jpg_reader = TiffNativeReader(jpeg_path)
    try:
        def _fail_cached(*_args: object, **_kwargs: object) -> np.ndarray:
            raise AssertionError("_get_cached_page should not be called on tiled JPEG fast path")

        monkeypatch.setattr(jpg_reader, "_get_cached_page", _fail_cached)
        tile = jpg_reader.read_tile(level=0, col=1, row=1)
        assert tile.media_type == "image/png"
        arr = np.asarray(Image.open(io.BytesIO(tile.payload)))
        assert arr.shape[:2] == (256, 256)
        assert int(arr[..., 2].mean()) == pytest.approx(160.0, abs=8.0)
    finally:
        jpg_reader.close()

    # 2. Tiled LZW uint16 TIFF decoded directly via imagecodecs fast path
    lzw_path = tmp_path / "tiled_lzw.ome.tif"
    plane = ((yy * 64 + xx * 16) % 65535).astype(np.uint16)
    tifffile.imwrite(
        lzw_path,
        plane,
        photometric="minisblack",
        tile=(256, 256),
        compression="lzw",
    )
    lzw_reader = TiffNativeReader(lzw_path)
    try:
        def _fail_lzw_cached(*_args: object, **_kwargs: object) -> np.ndarray:
            raise AssertionError("_get_cached_page should not be called on tiled LZW fast path")

        monkeypatch.setattr(lzw_reader, "_get_cached_page", _fail_lzw_cached)
        tile = lzw_reader.read_tile(level=0, col=1, row=0)
        assert tile.media_type == "application/octet-stream"
        dec = np.frombuffer(tile.payload, dtype="<u2").reshape(tile.height, tile.width)
        np.testing.assert_array_equal(dec, plane[0:256, 256:512])
    finally:
        lzw_reader.close()


def test_discovery_visium_hd_space_ranger_3_without_top_level_spatial(tmp_path: Path) -> None:
    vhd = tmp_path / "sr3_visium_hd"
    b8 = vhd / "binned_outputs" / "square_008um" / "spatial"
    b16 = vhd / "binned_outputs" / "square_016um" / "spatial"
    b8.mkdir(parents=True)
    b16.mkdir(parents=True)

    # No top-level spatial/ directory at all
    assert not (vhd / "spatial").exists()
    Image.fromarray(np.full((128, 128, 3), 180, dtype=np.uint8)).save(b8 / "tissue_hires_image.png")
    (b8 / "scalefactors_json.json").write_text(
        json.dumps(
            {
                "tissue_hires_scalef": 0.25,
                "tissue_lowres_scalef": 0.05,
                "spot_diameter_fullres": 16.0,
                "microns_per_pixel": 0.5,
            }
        ),
        encoding="utf-8",
    )
    (b8 / "tissue_positions.parquet").write_bytes(b"PAR1")
    (b16 / "tissue_positions.parquet").write_bytes(b"PAR1")

    datasets = discover_local_datasets(
        PathAllowlist([vhd]), capabilities=probe_reader_capabilities()
    )
    assert len(datasets) == 1
    ds = datasets[0]
    assert ds.primary_path == (b8 / "tissue_hires_image.png").resolve()
    assert ds.spatial is not None
    assert ds.spatial.kind == "visium-hd"
    assert ds.spatial.scale_factor_to_image == pytest.approx(0.25)
    assert set(ds.spatial.tissue_positions_paths.keys()) == {"square_008um", "square_016um"}
    assert float(ds.extra_metadata["mppX"]) == pytest.approx(2.0)
