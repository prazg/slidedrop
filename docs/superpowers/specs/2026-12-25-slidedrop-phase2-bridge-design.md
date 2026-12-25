# SlideDrop Phase 2 — Local Python Bridge & Spatial Transcriptomics Overlays

**Status:** Approved Design Specification  
**Date:** 2026-12-25  
**Base Milestone:** SlideDrop v1 (`feat/slidedrop-v1`, commit `ee6f6c6`)  
**Target Branch:** `feat/slidedrop-v2-bridge`  
**License:** MIT for SlideDrop frontend and `bridge/` Python package (`slidedrop-bridge`). Optional native Python reader extras (`slideio`, `pylibCZIrw`, `pyisyntax`, `openslide-python`/`openslide-bin`) remain user-installed external packages under their upstream licenses.

---

## 1. Intent & Why

SlideDrop v1 delivers a zero-install, 100% client-side browser viewer for OME-TIFF, Xenium morphology stacks, Akoya `.qptiff`, OME-Zarr, Aperio `.svs`, Hamamatsu `.ndpi`/`.vms`, MIRAX `.mrxs`, Leica `.scn`, Ventana `.bif`, DICOM WSI, and standard images. Phase 2 unlocks the two capabilities that exceed pure browser WebAssembly:

1. **Proprietary clinical & microscopy formats without open WASM decoders:** Zeiss `.czi`, Philips `.isyntax`, and Olympus/Evident `.vsi` (plus native multi-core C speed on giant TIFF/OpenSlide slides).
2. **Heavy spatial transcriptomics overlays:** 10x Genomics Xenium runs (`transcripts.parquet`, `cell_boundaries.parquet`, `nucleus_boundaries.parquet`, `cells.parquet`) and Visium / Visium HD runs (`tissue_positions.parquet` / `binned_outputs/square_*um/`). Querying strictly on-disk via **DuckDB Parquet pushdown** on `127.0.0.1` and streaming compact binary buffers (`SDTR`/`SDBD`/`SDSP`) to a synchronized WebGL2 overlay delivers 60 FPS exploration with zero cloud upload and zero disk duplication.

---

## 2. Selected Approach & Core Requirements

- **Modular FastAPI + DuckDB Loopback Bridge (`bridge/`, MIT, `requires-python = ">=3.10,<3.14"`):**
  - Strictly binds to `127.0.0.1` with a 256-bit random session bearer token (`Authorization: Bearer` / `X-SlideDrop-Token`), strict CLI path allowlist (`Path.resolve().is_relative_to(root)`, plus exact canonical companion siblings for single `.vsi`/`.mrxs`/`.vms` files), strict CORS origin allowlist (`http://127.0.0.1:*`, `http://localhost:*`, `https://*.github.io`, never `*`), and Private Network Access (`Access-Control-Allow-Private-Network: true`).
  - Core install uses fast prebuilt wheels only (`fastapi`, `uvicorn`, `numpy`, `pillow`, `tifffile`, `duckdb`, zero JVM / `h5py`). Optional extras: `[vsi]` (`slideio`), `[czi]` (`pylibCZIrw`), `[isyntax]` (`pyisyntax`), `[openslide]` (`openslide-python`, `openslide-bin`), `[all]`.
  - `--serve-ui` / `--open` serves built `dist/` (`--ui-dir` or repo `../dist`) on `http://127.0.0.1:<port>/#bridge=1&token=<token>` with COOP/COEP headers; frontend stores `{ url, token }` in tab-scoped `sessionStorage` and scrubs the URL hash immediately.
  - Built-in `--demo` generator creates deterministic local pyramidal OME-TIFF + real DuckDB-queried Xenium Parquet (`100k` transcripts, `2.5k` cell/nucleus boundaries) + Visium Parquet datasets for zero-download testing and E2E verification.
- **Browser Integration (`src/` & `public/`):**
  - Loopback-only CSP in `index.html`: `connect-src 'self' http://127.0.0.1:* http://localhost:*`.
  - Service Worker (`public/coi-sw.js`) bumps cache to `slidedrop-v2` and explicitly bypasses `/api/*` and any request carrying `Authorization` or `X-SlideDrop-Token`.
  - `LocalBridgeSlideSource` implements `SlideSource` (`engine: 'local-bridge'`), plugging seamlessly into `TileCache`, `WebGLTileRenderer`, and all v1 pathology controls.
  - `WebGLSpatialOverlay` renders `SDTR` transcript SDF point sprites (up to 32 active genes), `SDBD` cell/nucleus boundary outlines, and `SDSP` Visium circular spots / Visium HD square bins synchronized to `CameraState` and composited into `exportViewportSnapshot()`.
  - `BridgeModal`, `SpatialTab` (layer toggles, gene search/color toggles, QV filter, Visium HD bin resolution selector, point size/opacity, LOD count), and `InspectPopover` (`P` click-to-inspect cell/spot card).
