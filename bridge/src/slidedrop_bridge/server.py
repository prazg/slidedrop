from __future__ import annotations

import json
import logging
import math
import os
import threading
from collections import OrderedDict
from collections.abc import Callable, Iterator, Sequence
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import unquote

from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse

from slidedrop_bridge import __version__
from slidedrop_bridge.models import (
    BridgeDatasetInfo,
    BridgeHealth,
    BridgeReaderCapability,
    BridgeSlideReader,
    ChannelHistogramModel,
    DiscoveredDataset,
    SlideMetadataModel,
    SpatialPickResult,
    SpatialSummary,
    TileData,
)
from slidedrop_bridge.security import is_allowed_origin, verify_bearer_token
from slidedrop_bridge.spatial.engine import (
    DEFAULT_MAX_CELLS,
    DEFAULT_MAX_POINTS,
    DEFAULT_MAX_SPOTS,
    SpatialDatasetEngine,
)

_MAX_OPEN_READERS = 8
_logger = logging.getLogger(__name__)


def _safe_close(resource: object) -> None:
    try:
        resource.close()  # type: ignore[attr-defined]
    except Exception:
        _logger.warning("Failed to close resource %r cleanly", resource, exc_info=True)

_UI_ISOLATION_HEADERS = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
}

_EXPOSE_TILE_HEADERS = "X-Tile-Width, X-Tile-Height, X-Tile-Channels, X-Tile-Dtype"


class _ReaderEntry:
    def __init__(self, reader: BridgeSlideReader) -> None:
        self.reader = reader
        self.refs = 0
        self.evicted = False


class _ReaderPool:
    """Thread-safe LRU pool caching up to max_size open slide readers."""

    def __init__(
        self,
        opener: Callable[[DiscoveredDataset], BridgeSlideReader] | None,
        max_size: int = _MAX_OPEN_READERS,
    ) -> None:
        self._opener = opener
        self._max_size = max_size
        self._lock = threading.Lock()
        self._entries: OrderedDict[str, _ReaderEntry] = OrderedDict()

    @contextmanager
    def borrow(self, dataset: DiscoveredDataset) -> Iterator[BridgeSlideReader]:
        if self._opener is None:
            raise HTTPException(status_code=503, detail="No slide reader opener configured.")
        if not dataset.reader_available:
            hint = f" ({dataset.install_hint})" if dataset.install_hint else ""
            raise HTTPException(
                status_code=503,
                detail=f"Reader '{dataset.reader_key}' is not installed{hint}.",
            )

        evicted_to_close: list[BridgeSlideReader] = []
        with self._lock:
            entry = self._entries.get(dataset.id)
            if entry is not None:
                self._entries.move_to_end(dataset.id)
                entry.refs += 1
            else:
                opened = self._opener(dataset)
                entry = _ReaderEntry(opened)
                entry.refs = 1
                self._entries[dataset.id] = entry
                while len(self._entries) > self._max_size:
                    _old_id, old_entry = self._entries.popitem(last=False)
                    old_entry.evicted = True
                    if old_entry.refs == 0:
                        evicted_to_close.append(old_entry.reader)

        try:
            for old_reader in evicted_to_close:
                _safe_close(old_reader)
            yield entry.reader
        finally:
            close_now = False
            with self._lock:
                entry.refs -= 1
                if entry.evicted and entry.refs == 0:
                    close_now = True
            if close_now:
                _safe_close(entry.reader)

    def close_all(self) -> None:
        to_close: list[BridgeSlideReader] = []
        with self._lock:
            while self._entries:
                _id, entry = self._entries.popitem(last=False)
                entry.evicted = True
                if entry.refs == 0:
                    to_close.append(entry.reader)
        for reader in to_close:
            _safe_close(reader)


def _tile_response(tile: TileData) -> Response:
    return Response(
        content=tile.payload,
        media_type=tile.media_type,
        headers={
            "X-Tile-Width": str(tile.width),
            "X-Tile-Height": str(tile.height),
            "X-Tile-Channels": str(tile.channels),
            "X-Tile-Dtype": tile.dtype,
        },
    )


def _dataset_to_info(ds: DiscoveredDataset) -> BridgeDatasetInfo:
    return BridgeDatasetInfo(
        id=ds.id,
        label=ds.label,
        format_label=ds.format_label,
        kind=ds.kind,
        group=ds.group,
        scene_index=ds.scene_index,
        reader_available=ds.reader_available,
        install_hint=ds.install_hint,
        has_spatial=ds.spatial is not None,
        spatial_kind=ds.spatial.kind if ds.spatial is not None else None,
    )


def _parse_gene_ids(raw_values: Sequence[str]) -> list[int] | None:
    if not raw_values:
        return None
    parsed: list[int] = []
    for raw in raw_values:
        for part in raw.split(","):
            token = part.strip()
            if not token:
                continue
            try:
                value = int(token)
            except ValueError as exc:
                raise HTTPException(
                    status_code=400, detail=f"Invalid genes entry: {token!r}"
                ) from exc
            if value < 0:
                raise HTTPException(
                    status_code=400, detail=f"genes entries must be non-negative: {value}"
                )
            parsed.append(value)
    return parsed if parsed else None


def _is_unsafe_ui_path(raw_path: str, decoded_path: str) -> bool:
    for candidate in (raw_path, unquote(raw_path), decoded_path):
        if "\x00" in candidate or "\\" in candidate:
            return True
        if ":" in candidate.lstrip("/").split("/", 1)[0]:
            return True
        segments = candidate.split("/")
        if any(seg == ".." for seg in segments):
            return True
    return False


def _has_xenium_pixel_size(path: Path | None) -> bool:
    if path is None or not path.is_file():
        return False
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, ValueError):
        return False
    if not isinstance(data, dict):
        return False
    raw = data.get("pixel_size")
    return (
        isinstance(raw, (int, float))
        and not isinstance(raw, bool)
        and math.isfinite(float(raw))
        and float(raw) > 0.0
    )


def _apply_cors_headers(response: Response, origin: str | None) -> None:
    if origin is None:
        return
    response.headers["Access-Control-Allow-Origin"] = origin
    existing_vary = response.headers.get("Vary")
    if not existing_vary:
        response.headers["Vary"] = "Origin"
    elif "origin" not in {v.strip().lower() for v in existing_vary.split(",")}:
        response.headers["Vary"] = f"{existing_vary}, Origin"
    response.headers["Access-Control-Expose-Headers"] = _EXPOSE_TILE_HEADERS
    response.headers["Cross-Origin-Resource-Policy"] = "cross-origin"


def create_app(
    *,
    datasets: Sequence[DiscoveredDataset],
    token: str,
    allowed_origins: Sequence[str] = (),
    ui_dir: Path | None = None,
    reader_opener: Callable[[DiscoveredDataset], BridgeSlideReader] | None = None,
    capabilities: dict[str, BridgeReaderCapability] | None = None,
    allowed_roots_count: int = 1,
) -> FastAPI:
    dataset_list = list(datasets)
    dataset_map = {ds.id: ds for ds in dataset_list}
    extra_origins = tuple(allowed_origins)
    caps = dict(capabilities) if capabilities is not None else {}

    reader_pool = _ReaderPool(reader_opener, max_size=_MAX_OPEN_READERS)
    engine_lock = threading.Lock()
    engines: dict[str, SpatialDatasetEngine] = {}

    def get_dataset(dataset_id: str) -> DiscoveredDataset:
        ds = dataset_map.get(dataset_id)
        if ds is None:
            raise HTTPException(status_code=404, detail=f"Unknown dataset: {dataset_id}")
        return ds

    def get_engine(ds: DiscoveredDataset) -> SpatialDatasetEngine:
        if ds.spatial is None:
            raise HTTPException(status_code=404, detail=f"Dataset '{ds.id}' has no spatial data.")
        with engine_lock:
            existing = engines.get(ds.id)
            if existing is not None:
                return existing

        slide_mpp_x: float | None = None
        slide_mpp_y: float | None = None
        if (
            ds.spatial.kind == "xenium"
            and not _has_xenium_pixel_size(ds.spatial.experiment_xenium)
            and ds.reader_available
            and reader_opener is not None
        ):
            try:
                with reader_pool.borrow(ds) as reader:
                    meta = reader.metadata()
                    slide_mpp_x = meta.mpp_x
                    slide_mpp_y = meta.mpp_y
            except Exception:
                slide_mpp_x = None
                slide_mpp_y = None

        created = SpatialDatasetEngine(
            ds.spatial,
            slide_mpp_x=slide_mpp_x,
            slide_mpp_y=slide_mpp_y,
        )
        with engine_lock:
            existing = engines.get(ds.id)
            if existing is not None:
                created.close()
                return existing
            engines[ds.id] = created
            return created

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        try:
            yield
        finally:
            with engine_lock:
                to_close = list(engines.values())
                engines.clear()
            for eng in to_close:
                _safe_close(eng)
            reader_pool.close_all()

    app = FastAPI(title="SlideDrop Bridge", version=__version__, lifespan=lifespan)

    @app.middleware("http")
    async def auth_cors_pna_middleware(request: Request, call_next):
        origin = request.headers.get("origin")
        origin_allowed = is_allowed_origin(origin, extra_origins)
        path = request.url.path
        is_api = path == "/api" or path.startswith("/api/")

        if request.method == "OPTIONS":
            if origin_allowed and origin is not None:
                headers = {
                    "Access-Control-Allow-Origin": origin,
                    "Vary": "Origin",
                    "Access-Control-Allow-Methods": "GET, OPTIONS",
                    "Access-Control-Allow-Headers": "Authorization, X-SlideDrop-Token, Content-Type",
                    "Access-Control-Allow-Private-Network": "true",
                    "Access-Control-Max-Age": "600",
                }
                if is_api:
                    headers["Cache-Control"] = "no-store"
                return Response(status_code=204, headers=headers)
            headers = {"Cache-Control": "no-store"} if is_api else {}
            return Response(status_code=403, headers=headers)

        if is_api and not verify_bearer_token(request.headers, token):
            resp = JSONResponse(
                status_code=401,
                content={"detail": "Unauthorized"},
                headers={"Cache-Control": "no-store"},
            )
            if origin_allowed:
                _apply_cors_headers(resp, origin)
            return resp

        response = await call_next(request)
        if is_api:
            response.headers["Cache-Control"] = "no-store"
        if origin_allowed:
            _apply_cors_headers(response, origin)
        return response

    @app.get("/api/health", response_model=BridgeHealth)
    def health() -> BridgeHealth:
        return BridgeHealth(
            version=__version__,
            pid=os.getpid(),
            readers=caps,
            allowed_roots_count=allowed_roots_count,
            dataset_count=len(dataset_list),
        )

    @app.get("/api/datasets", response_model=list[BridgeDatasetInfo])
    def list_datasets() -> list[BridgeDatasetInfo]:
        return [_dataset_to_info(ds) for ds in dataset_list]

    @app.get("/api/datasets/{dataset_id}/metadata", response_model=SlideMetadataModel)
    def dataset_metadata(dataset_id: str) -> SlideMetadataModel:
        ds = get_dataset(dataset_id)
        with reader_pool.borrow(ds) as reader:
            return reader.metadata()

    @app.get("/api/datasets/{dataset_id}/tile")
    def dataset_tile(
        dataset_id: str,
        level: int = Query(0, ge=0),
        col: int = Query(0, ge=0),
        row: int = Query(0, ge=0),
        channel: int = Query(0, ge=0),
        z: int = Query(0, ge=0),
        t: int = Query(0, ge=0),
    ) -> Response:
        ds = get_dataset(dataset_id)
        with reader_pool.borrow(ds) as reader:
            try:
                tile = reader.read_tile(level=level, col=col, row=row, channel=channel, z=z, t=t)
            except IndexError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        return _tile_response(tile)

    @app.get("/api/datasets/{dataset_id}/thumbnail")
    def dataset_thumbnail(
        dataset_id: str,
        max_dim: int = Query(512, ge=16, le=4096),
    ) -> Response:
        ds = get_dataset(dataset_id)
        with reader_pool.borrow(ds) as reader:
            tile = reader.read_thumbnail(max_dim=max_dim)
        if tile is None:
            raise HTTPException(status_code=404, detail="Thumbnail unavailable.")
        return _tile_response(tile)

    @app.get("/api/datasets/{dataset_id}/associated/{name}")
    def dataset_associated(dataset_id: str, name: str) -> Response:
        if not name or "/" in name or "\\" in name or "\x00" in name or name in {".", ".."}:
            raise HTTPException(status_code=400, detail="Invalid associated image name.")
        ds = get_dataset(dataset_id)
        with reader_pool.borrow(ds) as reader:
            tile = reader.read_associated(name)
        if tile is None:
            raise HTTPException(status_code=404, detail=f"Associated image '{name}' not found.")
        return _tile_response(tile)

    @app.get("/api/datasets/{dataset_id}/histogram", response_model=ChannelHistogramModel)
    def dataset_histogram(
        dataset_id: str,
        channel: int = Query(0, ge=0),
        z: int = Query(0, ge=0),
    ) -> ChannelHistogramModel:
        ds = get_dataset(dataset_id)
        with reader_pool.borrow(ds) as reader:
            try:
                return reader.sample_histogram(channel=channel, z=z)
            except IndexError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/datasets/{dataset_id}/spatial/summary", response_model=SpatialSummary)
    def spatial_summary(dataset_id: str) -> SpatialSummary:
        ds = get_dataset(dataset_id)
        engine = get_engine(ds)
        return engine.summary()

    @app.get("/api/datasets/{dataset_id}/spatial/transcripts")
    def spatial_transcripts(
        request: Request,
        dataset_id: str,
        xmin: float = Query(...),
        ymin: float = Query(...),
        xmax: float = Query(...),
        ymax: float = Query(...),
        min_qv: float = Query(0.0),
        max_points: int = Query(DEFAULT_MAX_POINTS, ge=0),
    ) -> Response:
        ds = get_dataset(dataset_id)
        engine = get_engine(ds)
        gene_ids = _parse_gene_ids(request.query_params.getlist("genes"))
        payload = engine.query_transcripts(
            xmin=xmin,
            ymin=ymin,
            xmax=xmax,
            ymax=ymax,
            gene_ids=gene_ids,
            min_qv=min_qv,
            max_points=max_points,
        )
        return Response(content=payload, media_type="application/octet-stream")

    @app.get("/api/datasets/{dataset_id}/spatial/boundaries")
    def spatial_boundaries(
        dataset_id: str,
        xmin: float = Query(...),
        ymin: float = Query(...),
        xmax: float = Query(...),
        ymax: float = Query(...),
        kind: Literal["cell", "nucleus"] = Query("cell"),
        max_cells: int = Query(DEFAULT_MAX_CELLS, ge=0),
    ) -> Response:
        ds = get_dataset(dataset_id)
        engine = get_engine(ds)
        payload = engine.query_boundaries(
            kind=kind,
            xmin=xmin,
            ymin=ymin,
            xmax=xmax,
            ymax=ymax,
            max_cells=max_cells,
        )
        return Response(content=payload, media_type="application/octet-stream")

    @app.get("/api/datasets/{dataset_id}/spatial/spots")
    def spatial_spots(
        dataset_id: str,
        xmin: float = Query(...),
        ymin: float = Query(...),
        xmax: float = Query(...),
        ymax: float = Query(...),
        in_tissue_only: bool = Query(True),
        bin_resolution: str | None = Query(None),
        max_spots: int = Query(DEFAULT_MAX_SPOTS, ge=0),
    ) -> Response:
        ds = get_dataset(dataset_id)
        engine = get_engine(ds)
        payload = engine.query_spots(
            xmin=xmin,
            ymin=ymin,
            xmax=xmax,
            ymax=ymax,
            in_tissue_only=in_tissue_only,
            bin_resolution=bin_resolution,
            max_spots=max_spots,
        )
        return Response(content=payload, media_type="application/octet-stream")

    @app.get("/api/datasets/{dataset_id}/spatial/pick", response_model=SpatialPickResult)
    def spatial_pick(
        dataset_id: str,
        x: float = Query(...),
        y: float = Query(...),
        radius_px: float = Query(32.0, ge=0.0),
        bin_resolution: str | None = Query(None),
    ) -> SpatialPickResult:
        ds = get_dataset(dataset_id)
        engine = get_engine(ds)
        return engine.pick(x=x, y=y, radius_px=radius_px, bin_resolution=bin_resolution)

    if ui_dir is not None and ui_dir.is_dir():
        ui_root = ui_dir.resolve(strict=True)
        index_html = ui_root / "index.html"

        @app.get("/{full_path:path}")
        def serve_ui(request: Request, full_path: str) -> Response:
            if full_path == "api" or full_path.startswith("api/"):
                raise HTTPException(status_code=404, detail="Not found")

            raw_bytes = request.scope.get("raw_path", b"")
            raw_path = raw_bytes.decode("latin-1", errors="replace") if isinstance(raw_bytes, (bytes, bytearray)) else str(raw_bytes)
            if _is_unsafe_ui_path(raw_path, full_path):
                raise HTTPException(status_code=403, detail="Forbidden path")

            rel = full_path.lstrip("/")
            if rel:
                candidate = (ui_root / rel).resolve(strict=False)
                if not candidate.is_relative_to(ui_root):
                    raise HTTPException(status_code=403, detail="Forbidden path")
                if candidate.is_file():
                    return FileResponse(candidate, headers=_UI_ISOLATION_HEADERS)

            if index_html.is_file():
                return FileResponse(index_html, headers=_UI_ISOLATION_HEADERS)
            raise HTTPException(status_code=404, detail="UI index.html not found.")

    return app
