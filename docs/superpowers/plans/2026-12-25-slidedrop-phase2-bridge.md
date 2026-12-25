# SlideDrop Phase 2 (Local Python Bridge & Spatial Overlays) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build SlideDrop Phase 2: an optional `127.0.0.1` Python companion bridge (`bridge/`, FastAPI + DuckDB + pluggable `.czi`/`.isyntax`/`.vsi`/OpenSlide/TIFF readers) that plugs straight into SlideDrop's `SlideSource` interface, paired with a synchronized 60 FPS WebGL2 spatial transcriptomics overlay (Xenium transcripts, cell/nucleus boundaries, Visium/Visium HD spots, click-to-inspect).

**Architecture:** The Python bridge binds strictly to `127.0.0.1`, enforces a per-session 256-bit bearer token, strict CORS/PNA origin allowlist, and canonical `Path.resolve()` allowlist, serves raw binary multi-bit tiles + DuckDB Parquet-pushed binary spatial buffers (`SDTR`/`SDBD`/`SDSP`), and optionally serves built `dist/` via `--serve-ui`. On the frontend, `LocalBridgeSlideSource` implements the existing `SlideSource` contract (`engine: 'local-bridge'`), while `WebGLSpatialOverlay` renders transcripts, boundaries, and Visium/HD spots onto a synchronized transparent WebGL2 canvas driven by `CameraState`.

**Tech Stack:** Python 3.10–3.13 (`uv`, `fastapi`, `uvicorn`, `duckdb`, `tifffile`, `pillow`, `numpy`, `pytest`, `httpx`; optional extras `slideio`, `pylibCZIrw`, `pyisyntax`, `openslide-python`, `openslide-bin`) + TypeScript 5, React 18, WebGL2, Vite 8, Vitest, Playwright Chromium.

**Spec:** `docs/superpowers/specs/2026-12-25-slidedrop-phase2-bridge-design.md`

---

## Global Constraints

- **Branch:** `feat/slidedrop-v2-bridge` forked from `feat/slidedrop-v1` (`ee6f6c6`). Do NOT break any of the 138 existing v1 Vitest tests or 7 v1 browser-only Playwright E2E tests.
- **Zero external network traffic:** Strict loopback-only CSP in `index.html`:
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' http://127.0.0.1:* http://localhost:*; img-src 'self' blob: data:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline';`
- **Service Worker API bypass (`public/coi-sw.js`):** Bump `CACHE_NAME` to `'slidedrop-v2'`. Bypass Service Worker caching completely whenever `url.pathname.startsWith('/api/')` OR `request.headers.has('Authorization')` OR `request.headers.has('X-SlideDrop-Token')`.
- **Loopback security:** Bridge binds strictly to `127.0.0.1` (refuses `0.0.0.0`/LAN), requires per-session bearer token on every `/api/*` endpoint (except `OPTIONS`), enforces canonical `Path.resolve().is_relative_to()` allowlist (auto-permitting only exact canonical companion paths for single `.vsi`/`.mrxs`/`.vms` files), never allows wildcard CORS `*`, exposes `X-Tile-Width, X-Tile-Height, X-Tile-Channels, X-Tile-Dtype`, and sends `Access-Control-Allow-Private-Network: true`.
- **Token hygiene:** `#bridge=1&token=<token>` fragment is scrubbed immediately via `history.replaceState` and persisted ONLY in tab-scoped `sessionStorage` (never `localStorage`, never URL query strings).
- **Binary spatial wire formats (little-endian):**
  - `SDTR` (16B header: magic `'SDTR'`, `version=1 u16`, `flags u16` [bit0=`subsampled`], `returnedCount u32`, `totalInViewport u32`; payload: `Float32Array x[N]`, `Float32Array y[N]`, `Uint16Array geneIdx[N]`).
  - `SDBD` (16B header: magic `'SDBD'`, `version=1 u16`, `flags u16` [bit0=`truncated`], `polygonCount u32`, `vertexCount u32`; payload: `Uint32Array offsets[P+1]`, `Float32Array xy[V*2]`).
  - `SDSP` (20B header: magic `'SDSP'`, `version=1 u16`, `flags u16` [bit0=`subsampled`, bit1=`isSquareBin`], `returnedCount u32`, `totalInViewport u32`, `spotRadiusPx f32`; payload: `Float32Array x[N]`, `Float32Array y[N]`, `Uint8Array inTissue[N]`).
- **On-disk DuckDB limits & zero `h5py`:** Default caps `max_points = 250000`, `max_cells = 15000`, `max_spots = 150000`; deterministic hash-modulo LOD subsampling; `/spatial/pick` computes top genes directly from `transcripts.parquet` (`WHERE cell_id = ?`).
- **Licensing:** `bridge/` is MIT; `--serve-ui` serves `--ui-dir` or repo `../dist` (never bundles LGPL OpenSlide-WASM binaries inside the Python wheel).
- **Windows CLI rules:** Run `.\node_modules\.bin\tsc.cmd`, `.\node_modules\.bin\vitest.cmd run --pool=forks`, `.\node_modules\.bin\vite.cmd build`, `.\node_modules\.bin\playwright.cmd test`, and `uv run --project bridge pytest` directly (NEVER `npx`).

## Review Focus

1. **Unauthenticated & cross-origin loopback probe + SW API bypass:** Every `/api/*` endpoint must reject missing/invalid bearer tokens with `401`, reject disallowed origins (`https://evil.example`) without ACAO, and `public/coi-sw.js` must NOT cache `/api/*` or `Authorization`/`X-SlideDrop-Token` requests even under `--serve-ui`. *(Pinned in Tasks P0 & P2)*
2. **Symlink escape & single-file companion allowlist:** `PathAllowlist` must reject `../` traversal and symlinks pointing outside an allowed root; when given a single `.vsi` file on CLI, it permits ONLY that `.vsi` and its exact `_<stem>_/` sibling directory and rejects unrelated sibling files in the same parent directory. *(Pinned in Tasks P0 & P1)*
3. **Zoomed-out 100k+ transcript & Visium HD LOD capping:** Querying the full slide bbox with `max_points = 5000` or `max_spots = 5000` must cap `returnedCount <= 5000`, set `flags & 1` (`subsampled`), report accurate `totalInViewport`, and spatially distribute sampled points across the whole tissue (not corner-biased `LIMIT`). *(Pinned in Task P2)*
4. **Xenium multi-image safe pairing & uncalibrated guard:** A Xenium run with `morphology_focus/`, `morphology.ome.tif`, and sibling `post_he.svs` must pair spatial overlays ONLY to `morphology_focus` and `morphology.ome.tif` (NEVER `post_he.svs`); an uncalibrated Xenium run without `pixel_size` or `mpp` must report `available: false` with a warning. *(Pinned in Tasks P1 & P2)*
5. **Rapid pan/zoom & slide switch mid-spatial-fetch:** Switching slides must abort pending spatial `AbortSignal`s, ignore late-resolving binary buffers for the previous slide, and delete every allocated WebGL2 VBO (`gl.deleteBuffer`) in `WebGLSpatialOverlay` so `bufferCount === 0` on `dispose()` / `setDataset(null)`. *(Pinned in Tasks P3 & P4)*

---

## File Structure Map

```text
slidedrop/
├── index.html                                  # Updated loopback-only CSP
├── public/coi-sw.js                            # Bumped slidedrop-v2 + /api/* & auth bypass
├── bridge/
│   ├── pyproject.toml                          # MIT, requires-python >=3.10,<3.14, core + optional extras
│   ├── README.md
│   ├── src/slidedrop_bridge/
│   │   ├── __init__.py
│   │   ├── models.py                           # Pydantic schemas matching SlideMetadata & spatial JSON
│   │   ├── security.py                         # Token auth, CORS/PNA validator, PathAllowlist (+ companion rules)
│   │   ├── binary.py                           # SDTR / SDBD / SDSP binary pack/unpack encoders
│   │   ├── discovery.py                        # Local disk scanner: CZI/iSyntax/VSI/OpenSlide/TIFF/Xenium/Visium/HD
│   │   ├── readers/
│   │   │   ├── __init__.py / base.py / registry.py
│   │   │   ├── tiff_reader.py                  # tifffile + XeniumFocusTiffReader + QPTIFF + OME-XML
│   │   │   ├── czi_reader.py                   # pylibCZIrw + slideio fallback (multi-scene)
│   │   │   ├── isyntax_reader.py               # pyisyntax
│   │   │   ├── vsi_reader.py                   # slideio VSI (multi-scene + _stem_ companion)
│   │   │   ├── openslide_reader.py             # openslide-python + openslide-bin
│   │   │   └── raster_reader.py                # Pillow
│   │   ├── spatial/
│   │   │   ├── __init__.py / engine.py         # DuckDB Xenium & Visium/HD viewport queries, LOD, /pick
│   │   ├── demo.py                             # Deterministic local --demo OME-TIFF + Parquet Xenium & Visium generator
│   │   ├── server.py                           # FastAPI app, endpoints, --serve-ui static mount with COOP/COEP
│   │   └── cli.py                              # `slidedrop-bridge serve` CLI (127.0.0.1-only, --demo, --serve-ui, --open)
│   └── tests/
│       ├── test_security_and_binary.py
│       ├── test_readers_and_discovery.py
│       └── test_spatial_and_server.py
├── src/
│   ├── core/types.ts                           # Add 'local-bridge' EngineKind + SpatialSummary / BridgeDatasetInfo
│   ├── bridge/
│   │   ├── binaryProtocol.ts                   # SDTR / SDBD / SDSP zero-copy DataView decoders
│   │   └── bridgeClient.ts                     # Loopback HTTP client (token auth, AbortSignal, health, tiles, spatial)
│   ├── adapters/bridge/
│   │   └── LocalBridgeSlideSource.ts           # Implements SlideSource ('local-bridge')
│   ├── renderer/
│   │   ├── spatialOverlay.ts                   # Synchronized 60 FPS WebGL2 transcripts/boundaries/spots renderer
│   │   └── snapshot.ts                         # Optional overlayCanvas compositing into PNG export
│   ├── state/
│   │   ├── bridgeStore.ts                      # Bridge connection, sessionStorage persistence, debounced spatial fetch
│   │   └── viewerStore.ts                      # Accept external SlideSource / bridge dataset selection
│   └── ui/
│       ├── BridgeModal.tsx                     # Connect/disconnect, reader capability pills, CLI snippet
│       ├── SpatialTab.tsx                      # Layer toggles, gene search/colors, QV, bin resolution, LOD count
│       ├── InspectPopover.tsx                  # Click-to-inspect cell/spot card
│       └── (updates to App.tsx, TopBar.tsx, DatasetDrawer.tsx, ViewportCanvas.tsx, InspectorPanel.tsx, DropLanding.tsx)
├── tests/
│   ├── bridge/ (binaryProtocol.test.ts, bridgeClient.test.ts)
│   ├── renderer/ (spatialOverlay.test.ts)
│   └── ui/ (spatialUi.test.tsx)
└── e2e/
    ├── viewer.spec.ts                          # Existing v1 7 tests (updated CSP constant for loopback)
    └── bridge.spec.ts                          # Live Python bridge + Chromium full-stack E2E
```

---

## Execution Parallelism Map

- **Stage 1 (Sequential Foundation):** Task P0 — locks CSP, `coi-sw.js` API bypass, `src/core/types.ts` extensions, and `bridge/` foundation (`pyproject.toml`, `uv sync`, `models.py`, `security.py`, `binary.py`).
- **Stage 2 (4 Parallel Specialist Subagents in Isolated Worktrees):**
  - Task P1: Python Slide Readers & Discovery (`bridge/src/slidedrop_bridge/{discovery.py,readers/*}`)
  - Task P2: Python DuckDB Spatial Engine, Demo Generator, FastAPI Server & CLI (`bridge/src/slidedrop_bridge/{spatial/*,demo.py,server.py,cli.py}`)
  - Task P3: Frontend Bridge Binary Protocol, Client & `LocalBridgeSlideSource` (`src/bridge/*`, `src/adapters/bridge/*`)
  - Task P4: WebGL2 Spatial Overlay Renderer & Snapshot Compositing (`src/renderer/spatialOverlay.ts`, `src/renderer/snapshot.ts`)
- **Stage 3 (Frontend UI Integration):** Task P5 — `bridgeStore.ts`, `BridgeModal.tsx`, `SpatialTab.tsx`, `InspectPopover.tsx`, and wiring into existing UI + Vitest/RTL suite.
- **Stage 4 (Full-Stack Verification, CI & Docs):** Task P6 — `e2e/bridge.spec.ts` against real running Python bridge (`--demo --serve-ui`), updating `e2e/viewer.spec.ts` exact loopback CSP, `.github/workflows/deploy.yml` Python pytest job, and `README.md`.

---

### Task P0: Phase 2 Foundation — Loopback CSP, SW API Bypass, Core Types & Python Bridge Core

**Files:**
- Modify: `index.html`, `public/coi-sw.js`, `src/core/types.ts`, `tests/core/coiBootstrap.test.ts`, `e2e/viewer.spec.ts`
- Create: `bridge/pyproject.toml`, `bridge/src/slidedrop_bridge/__init__.py`, `bridge/src/slidedrop_bridge/models.py`, `bridge/src/slidedrop_bridge/security.py`, `bridge/src/slidedrop_bridge/binary.py`, `bridge/tests/test_security_and_binary.py`

**Interfaces:**
- Produces (TypeScript `src/core/types.ts`):
  - `EngineKind` adds `'local-bridge'`
  - `BridgeReaderCapability`: `{ available: boolean; backend: string | null; installHint?: string }`
  - `BridgeHealth`: `{ status: 'ok'; version: string; pid: number; readers: Record<string, BridgeReaderCapability>; allowedRootsCount: number; datasetCount: number }`
  - `BridgeDatasetInfo`: `{ id: string; label: string; formatLabel: string; kind: string; group?: string; sceneIndex?: number; readerAvailable: boolean; installHint?: string; hasSpatial: boolean; spatialKind?: 'xenium' | 'visium' | 'visium-hd' }`
  - `SpatialGeneInfo`: `{ id: number; name: string; count: number }`
  - `SpatialSummary`: `{ kind: 'xenium' | 'visium' | 'visium-hd'; available: boolean; warning?: string; hasTranscripts: boolean; hasCellBoundaries: boolean; hasNucleusBoundaries: boolean; hasSpots: boolean; totalTranscripts: number; totalCells: number; totalSpots: number; mppX?: number; mppY?: number; binResolutions?: string[]; activeBinResolution?: string; genes: SpatialGeneInfo[] }`
  - `SpatialPickResult`: `{ kind: 'cell' | 'spot' | 'none'; id?: string; x: number; y: number; distancePx?: number; cellAreaUm2?: number; nucleusAreaUm2?: number; transcriptCount?: number; topGenes?: Array<{ name: string; count: number }>; arrayRow?: number; arrayCol?: number; inTissue?: boolean }`
- Produces (Python `bridge/src/slidedrop_bridge/`):
  - `models.py`: Pydantic v2 models (`BridgeHealth`, `BridgeDatasetInfo`, `PyramidLevelModel`, `ChannelMetadataModel`, `AssociatedImageModel`, `SlideMetadataModel`, `ChannelHistogramModel`, `SpatialGeneInfo`, `SpatialSummary`, `SpatialPickResult`) using camelCase aliases matching TypeScript `SlideMetadata` / `SpatialSummary` JSON verbatim.
  - `security.py`: `generate_session_token()`, `verify_bearer_token(headers, expected)`, `is_allowed_origin(origin, extra_origins)`, `PathAllowlist(roots: Sequence[Path])` with `is_allowed(path) -> bool`, `assert_allowed(path) -> Path`, and exact single-file companion auto-allowlist for `.vsi` (`_<stem>_`), `.mrxs` (`<stem>`), `.vms`/`.vmu` (`<stem>*` `.jpg`/`.opt`).
  - `binary.py`: `MAGIC_SDTR = b'SDTR'`, `MAGIC_SDBD = b'SDBD'`, `MAGIC_SDSP = b'SDSP'`, `pack_transcripts(x, y, gene_idx, total_in_viewport, subsampled) -> bytes`, `unpack_transcripts(buf)`, `pack_boundaries(offsets, xy, truncated) -> bytes`, `unpack_boundaries(buf)`, `pack_spots(x, y, in_tissue, total_in_viewport, spot_radius_px, subsampled, is_square_bin) -> bytes`, `unpack_spots(buf)`.

- [ ] **Step 1: Update `index.html`, `public/coi-sw.js`, `src/core/types.ts`, and `e2e/viewer.spec.ts`**
  - Update `index.html` CSP `connect-src` strictly to `'self' http://127.0.0.1:* http://localhost:*` (keep all other directives identical) and update `EXPECTED_CSP` in `e2e/viewer.spec.ts` to match verbatim.
  - In `public/coi-sw.js`, bump `CACHE_NAME = 'slidedrop-v2'`, bypass SW handling immediately when `url.pathname.startsWith('/api/')` OR `request.headers.has('Authorization')` OR `request.headers.has('X-SlideDrop-Token')`.
  - Add failing test in `tests/core/coiBootstrap.test.ts` (Review Focus #1: `/api/*` and bearer-token GETs never enter SW cache and pass straight to `fetch`), verify RED, apply `coi-sw.js` edit, verify GREEN.
- [ ] **Step 2: Scaffold `bridge/pyproject.toml` and sync environment via `uv`**
  - Define `name = "slidedrop-bridge"`, `version = "0.1.0"`, `license = "MIT"`, `requires-python = ">=3.10,<3.14"`, core deps (`fastapi>=0.115`, `uvicorn>=0.32`, `numpy>=1.26`, `pillow>=10.4`, `tifffile>=2024.8`, `duckdb>=1.1`), optional extras (`vsi = ["slideio"]`, `czi = ["pylibCZIrw"]`, `isyntax = ["pyisyntax"]`, `openslide = ["openslide-python", "openslide-bin"]`, `all = [...]`), dev deps (`pytest>=8.3`, `httpx>=0.27`), entrypoint `slidedrop-bridge = "slidedrop_bridge.cli:main"`.
  - Run `uv sync --project bridge --extra dev` (outside sandbox if PyPI network is required).
- [ ] **Step 3: TDD `models.py`, `security.py`, `binary.py` (`bridge/tests/test_security_and_binary.py`)**
  - Write failing pytest tests covering: bearer token valid/missing/wrong, CORS allowlist (`127.0.0.1`, `localhost`, `foo.github.io` allowed; `evil.example` & `evilgithub.io` rejected), **Review Focus #2** (`../` traversal rejected, symlink pointing outside root rejected, single `.vsi` CLI file allows exact `_<stem>_/` companion dir while rejecting sibling `other.tif` in parent dir), and exact round-trip pack/unpack of `SDTR`, `SDBD`, `SDSP` binary buffers (including 0-element empty buffers & flag bits).
  - Verify RED, implement `models.py`, `security.py`, `binary.py`, verify GREEN with `uv run --project bridge pytest`.
- [ ] **Step 4: Run full TypeScript + Vitest + pytest checks and commit Task P0**
  - Run: `.\node_modules\.bin\tsc.cmd --noEmit`, `.\node_modules\.bin\vitest.cmd run --pool=forks`, `uv run --project bridge pytest`.
  - Commit cleanly on `feat/slidedrop-v2-bridge`.

---

### Task P1: Python Native Slide Readers & Local Disk Discovery *(Parallel Track P1)*

**Files:**
- Create: `bridge/src/slidedrop_bridge/readers/__init__.py`, `base.py`, `registry.py`, `tiff_reader.py`, `czi_reader.py`, `isyntax_reader.py`, `vsi_reader.py`, `openslide_reader.py`, `raster_reader.py`
- Create: `bridge/src/slidedrop_bridge/discovery.py`
- Create: `bridge/tests/test_readers_and_discovery.py`

**Interfaces:**
- Consumes: `models.py`, `security.py` (`PathAllowlist`).
- Produces:
  - `readers/base.py`: `TileData(width, height, channels, dtype, media_type, payload)`, `BridgeSlideReader` ABC (`metadata()`, `read_tile(level, col, row, channel=0, z=0, t=0)`, `read_thumbnail(max_dim=512)`, `read_associated(name)`, `sample_histogram(channel=0, z=0)`, `close()`).
  - `readers/registry.py`: `probe_reader_capabilities() -> dict[str, BridgeReaderCapability]`, `open_slide_reader(dataset: DiscoveredDataset) -> BridgeSlideReader` (cleanly dispatches `.czi` → `pylibCZIrw` then `slideio`; `.isyntax` → `pyisyntax`; `.vsi` → `slideio`; `.svs`/`.ndpi`/`.mrxs`/`.scn`/`.bif`/`.vms`/`.vmu`/`.dcm` → `openslide` with TIFF fallback for `.svs`; `.ome.tif`/`.tif`/`.btf`/`.qptiff`/`morphology_focus/` → `tifffile`; `.png`/`.jpg`/`.webp` → `Pillow`).
  - `discovery.py`: `SpatialPaths(kind, root, transcripts_parquet, transcripts_csv_gz, cell_boundaries_parquet, nucleus_boundaries_parquet, cells_parquet, experiment_xenium, tissue_positions_paths, scalefactors_json, scale_factor_to_image)`, `DiscoveredDataset(id, label, format_label, kind, group, primary_path, files, scene_index, reader_key, reader_available, install_hint, spatial)`, `discover_local_datasets(allowlist: PathAllowlist) -> list[DiscoveredDataset]`.
  - **Review Focus #4:** Stacks `morphology_focus_*.ome.tif` into one multi-channel virtual dataset (`XeniumFocusTiffReader`) and pairs Xenium spatial overlays EXCLUSIVELY to `morphology_focus` and `morphology.ome.tif` (NEVER to sibling `post_he.svs` or QC images!).
  - **Visium / Visium HD:** Detects both top-level `spatial/tissue_positions.{parquet,csv}` AND nested `binned_outputs/square_*um/spatial/tissue_positions.parquet`, storing `scale_factor_to_image` (`1.0` for full-res TIFF, `tissue_hires_scalef` for `tissue_hires_image.png`, `tissue_lowres_scalef` for `tissue_lowres_image.png`).
  - **Multi-scene `.czi`/`.vsi`:** Exposes each tissue scene as a distinct `DiscoveredDataset` with `scene_index`, filtering macro/label/overview scenes to `associatedImages`.

- [ ] **Step 1: Write failing tests in `bridge/tests/test_readers_and_discovery.py`**
  - Tests real pyramidal 16-bit OME-TIFF & multi-file Xenium `morphology_focus_0000..0001.ome.tif` written via `tifffile`, real RGB PNG via `Pillow`, **Review Focus #4** (Xenium folder with `morphology_focus/`, `morphology.ome.tif`, and `post_he.svs` pairs spatial ONLY to morphology datasets, never `post_he.svs`), Visium hires scalefactor pairing & Visium HD `binned_outputs/square_008um` + `square_016um` discovery, single-file `.vsi` companion allowlist discovery, multi-scene mocked `.czi`/`.vsi` scene expansion, and missing optional reader (`isyntax`) surfacing `reader_available=False` + exact `install_hint` without crashing.
- [ ] **Step 2: Verify RED, implement `readers/*` and `discovery.py`, verify GREEN**
  - Run: `uv run --project bridge pytest bridge/tests/test_readers_and_discovery.py`
- [ ] **Step 3: Commit Task P1**

---

### Task P2: Python DuckDB Spatial Engine, Demo Generator, FastAPI Server & CLI *(Parallel Track P2)*

**Files:**
- Create: `bridge/src/slidedrop_bridge/spatial/__init__.py`, `bridge/src/slidedrop_bridge/spatial/engine.py`
- Create: `bridge/src/slidedrop_bridge/demo.py`
- Create: `bridge/src/slidedrop_bridge/server.py`
- Create: `bridge/src/slidedrop_bridge/cli.py`
- Create: `bridge/tests/test_spatial_and_server.py`

**Interfaces:**
- Consumes: `models.py`, `security.py`, `binary.py` (and `discovery.py` / `readers/registry.py` via clean duck-typed dataset provider interface so Task P2 compiles and passes unit tests independently in its worktree before Stage 2 merge!).
- Produces:
  - `spatial/engine.py`: `SpatialDatasetEngine`:
    - `summary(mpp_x, mpp_y) -> SpatialSummary` (caches gene catalog in memory; checks `experiment.xenium` `pixel_size` → slide `mppX/mppY` → if neither exists, returns `available=False` with uncalibrated warning **Review Focus #4**; warns cleanly if only `transcripts.csv.gz` exists).
    - `query_transcripts(xmin, ymin, xmax, ymax, gene_ids, min_qv, max_points=250000) -> bytes` (`SDTR` binary; uses DuckDB Parquet pushdown + deterministic hash-modulo LOD `hash(transcript_id) % stride = 0` when `total > max_points` **Review Focus #3**).
    - `query_boundaries(kind, xmin, ymin, xmax, ymax, max_cells=15000) -> bytes` (`SDBD` binary; selects cell IDs intersecting viewport bbox, caps to `max_cells` with deterministic hash stride, returns ordered polygon vertex arrays).
    - `query_spots(xmin, ymin, xmax, ymax, in_tissue_only=True, bin_resolution=None, max_spots=150000) -> bytes` (`SDSP` binary; scales by `scale_factor_to_image`, sets `isSquareBin` for Visium HD, deterministic hash LOD when `total > max_spots` **Review Focus #3**).
    - `pick(x, y, radius_px, bin_resolution=None) -> SpatialPickResult` (Xenium: nearest cell from `cells.parquet` + top 10 genes queried directly from `transcripts.parquet` `WHERE cell_id = ?` — zero `h5py`!; Visium/HD: nearest spot `barcode`/`array_row`/`array_col`/`in_tissue`).
  - `demo.py`: `ensure_demo_datasets(base_dir: Path) -> Path` — generates deterministic local synthetic Xenium run (`morphology_focus/morphology_focus_0000..0001.ome.tif`, `experiment.xenium`, `transcripts.parquet` with 100,000 rows across 20 genes, `cell_boundaries.parquet` + `nucleus_boundaries.parquet` + `cells.parquet` with 2,500 cells) AND synthetic Visium HD / Visium run (`tissue_hires_image.png`, `spatial/tissue_positions.parquet`, `spatial/scalefactors_json.json`, `binned_outputs/square_008um/spatial/tissue_positions.parquet`).
  - `server.py`: `create_app(datasets, token, allowed_origins=None, ui_dir=None, reader_opener=None, capabilities=None) -> FastAPI` with:
    - Auth middleware (`401` on missing/invalid token for `/api/*`)
    - Strict CORS + PNA (`Access-Control-Allow-Private-Network: true`, `Access-Control-Expose-Headers: X-Tile-Width, X-Tile-Height, X-Tile-Channels, X-Tile-Dtype`)
    - All `/api/health`, `/api/datasets`, `/api/datasets/{id}/{metadata,tile,thumbnail,associated/{name},histogram}`, `/api/datasets/{id}/spatial/{summary,transcripts,boundaries,spots,pick}` routes
    - Optional `--serve-ui` static file serving of `ui_dir` with `Cross-Origin-Opener-Policy: same-origin` & `Cross-Origin-Embedder-Policy: require-corp` headers!
  - `cli.py`: `slidedrop-bridge serve [paths...] [--port 8765] [--token ...] [--demo] [--serve-ui] [--ui-dir ...] [--open] [--allow-origin ...]` strictly bound to `127.0.0.1` (refusing any non-loopback host!).

- [ ] **Step 1: Write failing tests in `bridge/tests/test_spatial_and_server.py`**
  - Generate real synthetic Xenium Parquet (20k–100k transcripts + 500 cells) and Visium / Visium HD Parquet via DuckDB `COPY ... TO`.
  - **Review Focus #1:** TestClient confirms `GET /api/health` and `/api/datasets` return `401` without token / wrong token, `200` with valid Bearer or `X-SlideDrop-Token`, allowed origin `https://demo.github.io` receives ACAO + `Access-Control-Allow-Private-Network: true`, disallowed origin `https://evil.example` receives NO ACAO.
  - **Review Focus #3:** Full-slide query with `max_points=2000` returns `returnedCount <= 2000`, `subsampled=True`, accurate `totalInViewport`, and points spread across all 4 quadrants of the slide (proving hash-modulo spatial uniformity!). Same LOD verification for `max_spots` on Visium HD (`isSquareBin=True`).
  - **Review Focus #4:** Uncalibrated Xenium dataset (no `pixel_size`, no `mpp`) returns `summary.available == False` with clear warning.
  - Test `/spatial/boundaries` (`cell` and `nucleus`), `/spatial/pick` (returns nearest `cell_id` + accurate top expressed genes from `transcripts.parquet` without `h5py`), `--serve-ui` COOP/COEP headers, and CLI rejecting `--host 0.0.0.0`.
- [ ] **Step 2: Verify RED, implement `spatial/engine.py`, `demo.py`, `server.py`, `cli.py`, verify GREEN**
  - Run: `uv run --project bridge pytest bridge/tests/test_spatial_and_server.py`
- [ ] **Step 3: Commit Task P2**

---

### Task P3: Frontend Bridge Binary Protocol, Loopback Client & `LocalBridgeSlideSource` *(Parallel Track P3)*

**Files:**
- Create: `src/bridge/binaryProtocol.ts`
- Create: `src/bridge/bridgeClient.ts`
- Create: `src/adapters/bridge/LocalBridgeSlideSource.ts`
- Create: `tests/bridge/binaryProtocol.test.ts`, `tests/bridge/bridgeClient.test.ts`

**Interfaces:**
- Consumes: `SlideSource`, `SlideMetadata`, `TileRequest`, `DecodedTile`, `ChannelHistogram`, `BridgeHealth`, `BridgeDatasetInfo`, `SpatialSummary`, `SpatialPickResult` from `src/core/types.ts`; `SlideLoadError` from `src/core/errors.ts`.
- Produces:
  - `src/bridge/binaryProtocol.ts`:
    - `DecodedTranscripts`: `{ returnedCount: number; totalInViewport: number; subsampled: boolean; x: Float32Array; y: Float32Array; geneIdx: Uint16Array }`
    - `DecodedBoundaries`: `{ polygonCount: number; vertexCount: number; truncated: boolean; offsets: Uint32Array; xy: Float32Array }`
    - `DecodedSpots`: `{ returnedCount: number; totalInViewport: number; subsampled: boolean; isSquareBin: boolean; spotRadiusPx: number; x: Float32Array; y: Float32Array; inTissue: Uint8Array }`
    - `decodeTranscriptsBinary(buf: ArrayBuffer): DecodedTranscripts`
    - `decodeBoundariesBinary(buf: ArrayBuffer): DecodedBoundaries`
    - `decodeSpotsBinary(buf: ArrayBuffer): DecodedSpots`
  - `src/bridge/bridgeClient.ts`:
    - `BridgeConfig`: `{ baseUrl: string; token: string }`
    - `validateLoopbackUrl(url: string): string` (enforces strictly `http://127.0.0.1:<port>` or `http://localhost:<port>` — refuses remote URLs!)
    - `parseBridgeHashFragment(hash: string): { baseUrl?: string; token: string } | null`
    - `BridgeClient`: `getHealth(signal?)`, `listDatasets(signal?)`, `getMetadata(datasetId, signal?)`, `getTile(datasetId, req, signal?)`, `getThumbnail(datasetId, maxDim?, signal?)`, `getAssociatedImage(datasetId, name, signal?)`, `sampleChannelHistogram(datasetId, channel, z?, signal?)`, `getSpatialSummary(datasetId, signal?)`, `getSpatialTranscripts(datasetId, params, signal?)`, `getSpatialBoundaries(datasetId, params, signal?)`, `getSpatialSpots(datasetId, params, signal?)`, `pickSpatial(datasetId, params, signal?)`.
  - `src/adapters/bridge/LocalBridgeSlideSource.ts`:
    - `LocalBridgeSlideSource implements SlideSource` (`engine: 'local-bridge'`, static `open(client, datasetId): Promise<LocalBridgeSlideSource>`).

- [ ] **Step 1: Write failing tests in `tests/bridge/binaryProtocol.test.ts` and `tests/bridge/bridgeClient.test.ts`**
  - Verify exact little-endian decoding of `SDTR`, `SDBD`, `SDSP` buffers (including empty buffers, bad magic error, truncated payload error, alignment safety).
  - Verify `validateLoopbackUrl` accepts `http://127.0.0.1:8765` and `http://localhost:8765` and REJECTS `https://evil.example` / `http://192.168.1.5:8765`.
  - Verify `BridgeClient` attaches `Authorization: Bearer <token>`, forwards `AbortSignal` (**Review Focus #5**), decodes raw `uint16` `application/octet-stream` tile headers (`X-Tile-Width/Height/Channels/Dtype`) into exact `Uint16Array` `DecodedTile`, and maps `401` to typed `SlideLoadError`.
  - Verify `LocalBridgeSlideSource` implements full `SlideSource` lifecycle (`getTile`, `sampleChannelHistogram`, `close()` aborting subsequent calls).
- [ ] **Step 2: Verify RED, implement `src/bridge/*` and `src/adapters/bridge/LocalBridgeSlideSource.ts`, verify GREEN**
  - Run: `.\node_modules\.bin\tsc.cmd --noEmit; .\node_modules\.bin\vitest.cmd run --pool=forks tests/bridge/binaryProtocol.test.ts tests/bridge/bridgeClient.test.ts`
- [ ] **Step 3: Commit Task P3**

---

### Task P4: Synchronized 60 FPS WebGL2 Spatial Overlay Renderer & Snapshot Compositing *(Parallel Track P4)*

**Files:**
- Create: `src/renderer/spatialOverlay.ts`
- Modify: `src/renderer/snapshot.ts` (add optional `overlayCanvas?: HTMLCanvasElement | null` parameter to `SnapshotOptions` so PNG snapshots composite active transcripts/boundaries/spots over the tissue canvas!)
- Create: `tests/renderer/spatialOverlay.test.ts`

**Interfaces:**
- Consumes: `CameraState` from `src/renderer/camera.ts`; binary decoded shapes (`SpatialTranscriptsBuffer`, `SpatialBoundariesBuffer`, `SpatialSpotsBuffer` — defined cleanly in `src/renderer/spatialOverlay.ts` matching `DecodedTranscripts`/`DecodedBoundaries`/`DecodedSpots` structurally so Task P4 has zero import dependency on Task P3 during parallel execution!).
- Produces:
  - `src/renderer/spatialOverlay.ts`:
    - `SPATIAL_GENE_PALETTE: ReadonlyArray<[number, number, number]>` (32 high-contrast RGB colors for dark & brightfield backgrounds)
    - `SpatialOverlayRenderOptions`: `{ showTranscripts: boolean; showCellBoundaries: boolean; showNucleusBoundaries: boolean; showSpots: boolean; pointSizePx: number; transcriptOpacity: number; boundaryOpacity: number; spotOpacity: number; geneColorMap: Map<number, [number, number, number]>; cellBoundaryColor?: [number, number, number]; nucleusBoundaryColor?: [number, number, number]; spotColor?: [number, number, number] }`
    - `WebGLSpatialOverlay`:
      - `constructor(canvas: HTMLCanvasElement, options?: { gl?: WebGL2RenderingContext })` (`alpha: true`, `premultipliedAlpha: true`, `preserveDrawingBuffer: true`)
      - `resize(cssWidth: number, cssHeight: number, dpr?: number): void`
      - `setCamera(cam: CameraState): void`
      - `setTranscripts(data: { x: Float32Array; y: Float32Array; geneIdx: Uint16Array; returnedCount: number } | null): void`
      - `setCellBoundaries(data: { offsets: Uint32Array; xy: Float32Array; polygonCount: number } | null): void`
      - `setNucleusBoundaries(data: { offsets: Uint32Array; xy: Float32Array; polygonCount: number } | null): void`
      - `setSpots(data: { x: Float32Array; y: Float32Array; inTissue: Uint8Array; spotRadiusPx: number; isSquareBin: boolean; returnedCount: number } | null): void`
      - `setOptions(opts: SpatialOverlayRenderOptions): void`
      - `clearData(): void` (deletes all geometry VBOs immediately!)
      - `render(): void`
      - `getStats(): { bufferCount: number; transcriptCount: number; cellSegmentCount: number; nucleusSegmentCount: number; spotCount: number }`
      - `dispose(): void` (deletes ALL VBOs, VAOs, programs; `bufferCount === 0`!)

- [ ] **Step 1: Write failing tests in `tests/renderer/spatialOverlay.test.ts`**
  - Mock `WebGL2RenderingContext` tracking `createBuffer`/`deleteBuffer`/`drawArrays` (`gl.POINTS`, `gl.LINES`).
  - Test uploading transcripts (`setTranscripts`), cell & nucleus polygons (`setCellBoundaries`, `setNucleusBoundaries` converting polygon rings into closed `gl.LINES` vertex pairs), and Visium circular & square spots (`setSpots`), verifying exact `drawArrays` modes and vertex counts.
  - **Review Focus #5:** Verify `clearData()` and `dispose()` call `gl.deleteBuffer` for EVERY allocated VBO so `getStats().bufferCount === 0` with zero GPU leaks across repeated updates and slide switches!
  - Verify `snapshot.ts` accepts optional `overlayCanvas` cleanly.
- [ ] **Step 2: Verify RED, implement `spatialOverlay.ts` and update `snapshot.ts`, verify GREEN**
  - Run: `.\node_modules\.bin\tsc.cmd --noEmit; .\node_modules\.bin\vitest.cmd run --pool=forks tests/renderer/spatialOverlay.test.ts tests/renderer/camera.test.ts`
- [ ] **Step 3: Commit Task P4**

---

### Task P5: Bridge Store, Bridge Modal, Spatial Tab, Inspect Popover & Full UI Wiring *(Stage 3 Integration)*

**Files:**
- Create: `src/state/bridgeStore.ts`, `src/ui/BridgeModal.tsx`, `src/ui/SpatialTab.tsx`, `src/ui/InspectPopover.tsx`
- Modify: `src/state/viewerStore.ts`, `src/ui/TopBar.tsx`, `src/ui/DropLanding.tsx`, `src/ui/DatasetDrawer.tsx`, `src/ui/ViewportCanvas.tsx`, `src/ui/InspectorPanel.tsx`, `src/ui/ShortcutModal.tsx`, `src/App.tsx`
- Create: `tests/ui/spatialUi.test.tsx`

**Interfaces:**
- Consumes: `BridgeClient`, `parseBridgeHashFragment`, `LocalBridgeSlideSource`, `WebGLSpatialOverlay`, `SPATIAL_GENE_PALETTE`, `SpatialSummary`, `SpatialPickResult`.
- Produces: Complete Phase 2 UI integrated seamlessly with v1 browser-only mode:
  - `bridgeStore.ts`:
    - Auto-reads `#bridge=1&token=<token>` on boot, persists `{ baseUrl, token }` in `sessionStorage` (`'slidedrop:bridge-session'`), immediately calls `history.replaceState` to scrub the hash!
    - Debounced (`120 ms`) viewport spatial query manager: projects current `CameraState` viewport corners (with arbitrary rotation!) into level-0 `(xmin, ymin, xmax, ymax)`, aborts prior in-flight requests via `AbortController` on pan/zoom/filter/slide switch (**Review Focus #5**), and pushes decoded `SDTR`/`SDBD`/`SDSP` buffers into `WebGLSpatialOverlay`.
  - `BridgeModal.tsx`: Loopback URL + Token connect form, live reader capability badges (`CZI`, `iSyntax`, `VSI`, `OpenSlide`, `TIFF`, `DuckDB`), disconnect button, Safari `--serve-ui --open` tip, copyable CLI snippet.
  - `DatasetDrawer.tsx`: Adds **"Local Bridge (127.0.0.1)"** section listing discovered bridge datasets (showing reader install hint if `readerAvailable === false`, spatial badge if `hasSpatial === true`) alongside local browser drops, and upgrades unsupported `.czi`/`.isyntax`/`.vsi` cards with a **"Connect Local Bridge"** button!
  - `SpatialTab.tsx` (`data-testid="tab-spatial"`): Layer toggles (`Transcripts`, `Cell Boundaries`, `Nucleus Boundaries`, `Visium Spots`), Visium HD bin-resolution dropdown when multiple resolutions exist, Gene Search (`data-testid="gene-search"`) + multi-gene color toggles (`Top 5` / `Clear`), QV slider (`data-testid="qv-slider"`), Point Size / Opacity / Boundary Opacity sliders, live viewport & LOD subsampling counter (`data-testid="spatial-counts"`), uncalibrated warning banner if `summary.available === false`.
  - `InspectPopover.tsx` + Inspect tool (`P`, `data-testid="tool-inspect"`): clicking tissue queries `/spatial/pick` and displays a crisp dismissible popover card (`data-testid="inspect-popover"`) showing `cell_id`/area/top genes or Visium `barcode`/`array_row,col`.

- [ ] **Step 1: Write failing tests in `tests/ui/spatialUi.test.tsx`**
  - Test URL fragment parsing + immediate `history.replaceState` hash scrub + `sessionStorage` persistence (never `localStorage`).
  - Test `SpatialTab` gene search filtering, toggling genes, QV slider updates, uncalibrated warning display, and Visium HD bin resolution switcher.
  - Test `BridgeModal` capability badges & rejecting non-loopback URLs.
  - Test stale spatial response discard on slide switch (**Review Focus #5**).
- [ ] **Step 2: Verify RED, implement `bridgeStore.ts`, `BridgeModal.tsx`, `SpatialTab.tsx`, `InspectPopover.tsx`, and wire into `App.tsx` / existing UI components, verify GREEN**
  - Run: `.\node_modules\.bin\tsc.cmd --noEmit; .\node_modules\.bin\vitest.cmd run --pool=forks; .\node_modules\.bin\vite.cmd build`
- [ ] **Step 3: Commit Task P5**

---

### Task P6: Full-Stack Live Python Bridge + Chromium E2E, CI Updates & Documentation *(Stage 4)*

**Files:**
- Create: `e2e/bridge.spec.ts`
- Modify: `.github/workflows/deploy.yml` (add `python-bridge-tests` job running `uv run --project bridge pytest`), `README.md`, `bridge/README.md`

**Interfaces:**
- Consumes: Real built `dist/` + real Python `uv run --project bridge slidedrop-bridge serve --demo --serve-ui --port 8766 --token <e2e-token>`.
- Produces: Live full-stack E2E verification + updated GitHub Actions CI + complete Phase 2 docs.

- [ ] **Step 1: Write `e2e/bridge.spec.ts` launching the real Python bridge (`--demo --serve-ui`) and testing 5 live end-to-end flows:**
  1. Navigate to `http://127.0.0.1:8766/#bridge=1&token=<token>` → verify URL hash is immediately scrubbed (`window.location.hash === ''`), bridge pill shows connected, ZERO non-loopback requests fire, and `public/coi-sw.js` does NOT cache `/api/*` responses in Cache Storage!
  2. Open synthetic Xenium bridge dataset → verify bridge OME-TIFF tiles render on WebGL2 canvas (`viewport-canvas`), `tab-spatial` appears, gene list loads (`20` genes), enabling transcripts + selecting top genes renders non-blank pixels on the spatial overlay canvas (`spatial-overlay-canvas`), adjusting QV slider updates displayed count!
  3. Toggle Cell & Nucleus Boundaries → verify overlay canvas updates cleanly; activate Inspect tool (`P`), click inside tissue, verify `inspect-popover` appears with a `cell_id` and top expressed genes!
  4. Switch to synthetic Visium HD bridge dataset → verify spots render and switching bin resolution updates overlay cleanly!
  5. Export PNG snapshot (`snapshot-btn`) with spatial overlays visible → verify downloaded `.png` is non-empty!
  - Capture screenshots (`04-bridge-xenium-spatial.png`, `05-bridge-inspect-cell.png`) to `.superpowers/sdd/slidedrop-phase2/e2e-screenshots/` for visual inspection!
- [ ] **Step 2: Update `.github/workflows/deploy.yml`, `README.md`, and `bridge/README.md`**
- [ ] **Step 3: Run the ENTIRE verification suite:**
  - `uv run --project bridge pytest` (ALL Python tests!)
  - `.\node_modules\.bin\tsc.cmd --noEmit` (0 errors)
  - `.\node_modules\.bin\vitest.cmd run --pool=forks` (ALL v1 + v2 TS tests!)
  - `.\node_modules\.bin\vite.cmd build` (all 12 dist assets verified!)
  - `.\node_modules\.bin\playwright.cmd test` (ALL 7 v1 browser-only E2E + ALL 5 v2 live Python bridge E2E tests PASS!)
- [ ] **Step 4: Commit Task P6**
