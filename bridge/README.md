# SlideDrop Companion Bridge (`slidedrop-bridge`)

Optional loopback-only (`127.0.0.1`) FastAPI + DuckDB companion server for SlideDrop Phase 2. It unlocks proprietary whole-slide imaging formats (`.czi`, `.isyntax`, `.vsi`), native OpenSlide / TIFF decoding, and high-performance DuckDB-backed spatial transcriptomics overlays (10x Xenium & Visium / Visium HD) while preserving strict local-only privacy.

## Installation

Requires Python 3.10–3.13 and [`uv`](https://docs.astral.sh/uv/).

```bash
# Core bridge (tifffile, Pillow, NumPy, DuckDB, FastAPI, Uvicorn)
uv sync --project bridge

# Development / test dependencies (pytest, httpx)
uv sync --project bridge --extra dev
```

### Optional Vendor Reader Extras

Install only the proprietary reader SDKs you need:

| Extra | Format(s) | Package(s) |
| --- | --- | --- |
| `[vsi]` | Olympus / Evident `.vsi` | `slideio` |
| `[czi]` | Zeiss `.czi` (multi-scene supported) | `pylibCZIrw` |
| `[isyntax]` | Philips `.isyntax` | `pyisyntax` |
| `[openslide]` | `.ndpi`, `.mrxs`, `.scn`, `.bif`, `.vms`, `.vmu`, `.dcm`, `.svs` | `openslide-python`, `openslide-bin` |
| `[all]` | All optional readers above | All of the above |

```bash
# Example: enable CZI and OpenSlide support
uv sync --project bridge --extra czi --extra openslide

# Example: install every optional reader backend
uv sync --project bridge --extra all
```

If an optional reader is missing, the bridge still starts and discovers those files cleanly, reporting the reader capability status and exact install hint in the UI modal.

## Usage

### Serve Local Slide Folders or Files

First build the SlideDrop frontend (`npm run build`), then launch the bridge:

```bash
uv run --project bridge slidedrop-bridge serve /path/to/slides --serve-ui --open
```

Common flags:

- `paths...` — One or more slide files or directories to allowlist and discover.
- `--port <port>` — Loopback TCP port (default: `8765`).
- `--host 127.0.0.1` — Strictly restricted to `127.0.0.1`; any non-loopback host is rejected at startup.
- `--token <token>` — Explicit bearer session token (default: freshly generated 256-bit random URL-safe token).
- `--demo` — Generate and serve deterministic local demo datasets (`demo_xenium_run` with 100k transcripts / 2,500 cells and `demo_visium_hd` with `square_008um` & `square_016um` bins).
- `--demo-dir <dir>` — Override cache directory for generated demo datasets (default: `~/.cache/slidedrop-bridge/demo`).
- `--serve-ui` — Serve the built `dist/` bundle from the same `127.0.0.1` origin with COOP/COEP/CORP isolation headers (recommended for Safari and offline-capable same-origin sessions).
- `--ui-dir <dir>` — Path to the built SlideDrop `dist/` directory (auto-detected if present at repo root).
- `--open` — Open `http://127.0.0.1:<port>/#bridge=1&token=<token>` in the default browser (requires `--serve-ui`).
- `--allow-origin <origin>` — Additional exact `Origin` allowed by CORS (repeatable; wildcards rejected).

### Instant Demo Mode

```bash
# Build UI once
npm run build

# Start bridge with generated Xenium + Visium HD demo datasets and open browser
uv run --project bridge slidedrop-bridge serve --demo --serve-ui --open
```

## Security Architecture

1. **Loopback-only binding (`127.0.0.1`):** The CLI refuses any `--host` value other than `127.0.0.1`. No network interface outside local loopback is exposed.
2. **256-bit bearer token authentication:** Every `/api/*` request requires `Authorization: Bearer <token>` or `X-SlideDrop-Token`, verified using constant-time comparison (`secrets.compare_digest`). When launched with `--open`, the browser scrubs `#bridge=1&token=...` from `window.location.hash` immediately and keeps credentials only in tab-scoped `sessionStorage` (`slidedrop:bridge-session`), never `localStorage`.
3. **Strict CLI path allowlist:** `PathAllowlist` resolves symlinks via `Path.resolve()` and rejects escaping symlinks, symlinked single-file companions, traversal segments, and unapproved sibling files. Passing a single file on the CLI never lists neighboring files in its parent directory.
4. **Loopback-only CSP & CORS validation:** SlideDrop's `index.html` limits `connect-src` to `'self' http://127.0.0.1:* http://localhost:*`. The bridge accepts `Origin` headers only from loopback origins, `*.github.io`, or exact `--allow-origin` entries, and emits `Access-Control-Allow-Private-Network: true` for preflights.
5. **Zero `/api/*` Service Worker caching:** Every `/api/*` response sends `Cache-Control: no-store`, and `public/coi-sw.js` bypasses `/api/*` paths as well as requests carrying `Authorization` or `X-SlideDrop-Token` headers.

## Running Tests

```bash
uv run --directory bridge pytest -v
```
