from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal, Protocol, runtime_checkable

from pydantic import BaseModel, ConfigDict, Field


class _BridgeModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True)


class BridgeReaderCapability(_BridgeModel):
    available: bool
    backend: str | None = None
    install_hint: str | None = Field(default=None, alias="installHint")


class BridgeHealth(_BridgeModel):
    status: Literal["ok"] = "ok"
    version: str
    pid: int
    readers: dict[str, BridgeReaderCapability]
    allowed_roots_count: int = Field(alias="allowedRootsCount")
    dataset_count: int = Field(alias="datasetCount")


class BridgeDatasetInfo(_BridgeModel):
    id: str
    label: str
    format_label: str = Field(alias="formatLabel")
    kind: str
    group: str | None = None
    scene_index: int | None = Field(default=None, alias="sceneIndex")
    reader_available: bool = Field(alias="readerAvailable")
    install_hint: str | None = Field(default=None, alias="installHint")
    has_spatial: bool = Field(default=False, alias="hasSpatial")
    spatial_kind: Literal["xenium", "visium", "visium-hd"] | None = Field(
        default=None, alias="spatialKind"
    )


class PyramidLevelModel(_BridgeModel):
    level: int
    width: int
    height: int
    tile_width: int = Field(alias="tileWidth")
    tile_height: int = Field(alias="tileHeight")
    downsample: float
    cols: int
    rows: int


class ChannelMetadataModel(_BridgeModel):
    index: int
    name: str
    default_color: tuple[int, int, int] = Field(alias="defaultColor")
    default_range: tuple[float, float] | None = Field(default=None, alias="defaultRange")
    wavelength_nm: float | None = Field(default=None, alias="wavelengthNm")


class AssociatedImageModel(_BridgeModel):
    name: str
    width: int | None = None
    height: int | None = None


class SlideMetadataModel(_BridgeModel):
    name: str
    format_label: str = Field(alias="formatLabel")
    width: int
    height: int
    levels: list[PyramidLevelModel]
    render_mode: Literal["brightfield", "fluorescence"] = Field(alias="renderMode")
    dtype: Literal["uint8", "uint16", "float32"]
    channels: list[ChannelMetadataModel]
    size_z: int = Field(default=1, alias="sizeZ")
    size_t: int = Field(default=1, alias="sizeT")
    mpp_x: float | None = Field(default=None, alias="mppX")
    mpp_y: float | None = Field(default=None, alias="mppY")
    calibration_source: str | None = Field(default=None, alias="calibrationSource")
    associated_images: list[AssociatedImageModel] = Field(
        default_factory=list, alias="associatedImages"
    )
    properties: dict[str, str] = Field(default_factory=dict)
    raw_ome_xml: str | None = Field(default=None, alias="rawOmeXml")


class ChannelHistogramModel(_BridgeModel):
    bins: list[int]
    min: float
    max: float
    p01: float
    p998: float


class SpatialGeneInfo(_BridgeModel):
    id: int
    name: str
    count: int


class SpatialSummary(_BridgeModel):
    kind: Literal["xenium", "visium", "visium-hd"]
    available: bool
    warning: str | None = None
    has_transcripts: bool = Field(default=False, alias="hasTranscripts")
    has_cell_boundaries: bool = Field(default=False, alias="hasCellBoundaries")
    has_nucleus_boundaries: bool = Field(default=False, alias="hasNucleusBoundaries")
    has_spots: bool = Field(default=False, alias="hasSpots")
    total_transcripts: int = Field(default=0, alias="totalTranscripts")
    total_cells: int = Field(default=0, alias="totalCells")
    total_spots: int = Field(default=0, alias="totalSpots")
    mpp_x: float | None = Field(default=None, alias="mppX")
    mpp_y: float | None = Field(default=None, alias="mppY")
    bin_resolutions: list[str] | None = Field(default=None, alias="binResolutions")
    active_bin_resolution: str | None = Field(default=None, alias="activeBinResolution")
    genes: list[SpatialGeneInfo] = Field(default_factory=list)


class TopGeneCount(_BridgeModel):
    name: str
    count: int


class SpatialPickResult(_BridgeModel):
    kind: Literal["cell", "spot", "none"]
    id: str | None = None
    x: float
    y: float
    distance_px: float | None = Field(default=None, alias="distancePx")
    cell_area_um2: float | None = Field(default=None, alias="cellAreaUm2")
    nucleus_area_um2: float | None = Field(default=None, alias="nucleusAreaUm2")
    transcript_count: int | None = Field(default=None, alias="transcriptCount")
    top_genes: list[TopGeneCount] | None = Field(default=None, alias="topGenes")
    array_row: int | None = Field(default=None, alias="arrayRow")
    array_col: int | None = Field(default=None, alias="arrayCol")
    in_tissue: bool | None = Field(default=None, alias="inTissue")


@dataclass
class TileData:
    width: int
    height: int
    channels: int
    dtype: Literal["uint8", "uint16", "float32"]
    media_type: str
    payload: bytes


@dataclass
class SpatialPaths:
    kind: Literal["xenium", "visium", "visium-hd"]
    root: Path
    transcripts_parquet: Path | None = None
    transcripts_csv_gz: Path | None = None
    cell_boundaries_parquet: Path | None = None
    nucleus_boundaries_parquet: Path | None = None
    cells_parquet: Path | None = None
    experiment_xenium: Path | None = None
    tissue_positions_paths: dict[str, Path] = field(default_factory=dict)
    scalefactors_json: Path | None = None
    scale_factor_to_image: float = 1.0


@dataclass
class DiscoveredDataset:
    id: str
    label: str
    format_label: str
    kind: str
    primary_path: Path
    files: list[Path]
    reader_key: str
    reader_available: bool
    group: str | None = None
    scene_index: int | None = None
    install_hint: str | None = None
    spatial: SpatialPaths | None = None
    extra_metadata: dict[str, str] = field(default_factory=dict)


@runtime_checkable
class BridgeSlideReader(Protocol):
    def metadata(self) -> SlideMetadataModel: ...

    def read_tile(
        self,
        level: int,
        col: int,
        row: int,
        channel: int = 0,
        z: int = 0,
        t: int = 0,
    ) -> TileData: ...

    def read_thumbnail(self, max_dim: int = 512) -> TileData | None: ...

    def read_associated(self, name: str) -> TileData | None: ...

    def sample_histogram(self, channel: int = 0, z: int = 0) -> ChannelHistogramModel: ...

    def close(self) -> None: ...
