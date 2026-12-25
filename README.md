# SlideDrop

**100% client-side, zero-upload local pathology & spatial bioimaging drop-in viewer.**

Open gigapixel whole-slide images (`.svs`, `.ndpi`, `.mrxs`, `.scn`, `.bif`, `.dcm`), 10x Xenium & Visium run folders, Akoya `.qptiff` high-plex panels, pyramidal OME-TIFFs, and OME-Zarr (NGFF v0.4 / v0.5) pyramids directly in your browser using WebGL2 and WebAssembly — with zero backend, zero uploads, and full offline PWA support.

## Verifiable Local-Only Privacy Architecture

SlideDrop runs exclusively inside your browser sandbox:

- **Direct disk streaming:** Files are read lazily on demand using `File.slice()` and Emscripten `WORKERFS` inside dedicated Web Workers. Multi-gigabyte slides are never uploaded or loaded wholesale into RAM.
- **Strict Content Security Policy (CSP):** `index.html` enforces `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' http://127.0.0.1:* http://localhost:*; img-src 'self' blob: data:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline';`. Any outbound network request to a remote third-party domain is blocked by the browser itself; only optional loopback connections to your own `127.0.0.1` / `localhost` companion bridge are permitted.
- **Zero external dependencies at runtime:** No external CDNs, remote fonts, analytics, crash reporters, or cloud tile servers.
- **Verify it yourself:**
  1. Open DevTools → **Network** tab, drop a slide or run a demo, and confirm **0 bytes uploaded** and zero external origins requested.
  2. Disable Wi-Fi / toggle **Offline** in DevTools after first load — SlideDrop continues running via its Service Worker (`coi-sw.js`) and cached static shell.

## Supported Formats Matrix

### Spatial / Bioimaging

| Format | Extensions / Structure | Engine & Notes |
| --- | --- | --- |
| **10x Xenium** | `morphology.ome.tif`, multi-file `morphology_focus/` folder auto-stitching, full Xenium run folders | `OmeTiffAdapter` (lazy pyramidal WebGL2, 16-bit fluorescence, Z-stack scrubber) |
| **10x Visium / Visium HD** | Run folders containing `scalefactors_json.json` + H&E / CytAssist images | `OmeTiffAdapter` / raster auto-discovery |
| **Akoya / PerkinElmer QPTIFF** | `.qptiff` (30–100+ high-plex channels) | `OmeTiffAdapter` (lazy per-channel loading; high-plex initial channel cap) |
| **OME-TIFF / BigTIFF** | `.ome.tif`, `.ome.tiff`, `.tif`, `.tiff`, `.btf` | `OmeTiffAdapter` via `geotiff` + OpenJPEG WASM worker pool (JPEG-2000 compressions `33003`, `33005`, `34712`, plus LZW, Deflate, JPEG, Zstd via pure-JS `fzstd`, WebP, PackBits) |
| **OME-Zarr / NGFF** | `.zarr` directories (v0.4, v0.5, `bioformats2raw`) | `OmeZarrAdapter` via `zarrita` + `numcodecs` + `fzstd` with lazy directory-handle store |

### Clinical WSI & Pathology

| Format | Extensions / Structure | Engine & Notes |
| --- | --- | --- |
| **Aperio SVS** | `.svs` | TIFF fast-path via `OmeTiffAdapter`, automatic fallback to OpenSlide-WASM (`OpenSlideWasmAdapter`) |
| **Hamamatsu NDPI / VMS / VMU** | `.ndpi`, `.vms`, `.vmu` (+ companion files) | OpenSlide-WASM (`libopenslide` 4 in `WORKERFS`) |
| **3DHISTECH MIRAX** | `.mrxs` (+ matching data folder) | OpenSlide-WASM (drop the parent folder containing both `.mrxs` and its data directory) |
| **Leica SCN** | `.scn` | OpenSlide-WASM |
| **Ventana BIF** | `.bif` | OpenSlide-WASM |
| **DICOM WSI** | `.dcm` (single file or series folder) | OpenSlide 4 (`libdicom`) streaming when cross-origin isolated; pure-JS `dicom-parser` fallback for files ≤ 256 MB |
| **Standard Raster** | `.png`, `.jpg`, `.jpeg`, `.webp` | `StandardRasterAdapter` |

### Unsupported Proprietary Vendor Formats

These formats cannot be decoded directly inside the browser. When dropped, SlideDrop flags them with local conversion hints:

| Format | Local Conversion Commands |
| --- | --- |
| **Zeiss CZI (`.czi`)** | `bioformats2raw input.czi output.zarr`<br>`bfconvert -tilex 512 -tiley 512 -pyramid-resolutions 6 -pyramid-scale 2 input.czi output.ome.tif`<br>Or QuPath → *File → Export Images → OME-TIFF* |
| **Philips iSyntax (`.isyntax`)** | Convert via `isyntax2raw` + `raw2ometiff`, or export as tiled pyramidal OME-TIFF / OME-Zarr via QuPath or vendor tools |
| **Olympus / Evident VSI (`.vsi`)** | Keep companion `_folder_` directory alongside `.vsi`, then run `bioformats2raw input.vsi output.zarr`, `bfconvert -tilex 512 -tiley 512 input.vsi output.ome.tif`, or QuPath → *Export OME-TIFF* |
| **Leica LIF (`.lif`)** | `bioformats2raw input.lif output.zarr`<br>`bfconvert input.lif series_%s.ome.tif`<br>Or QuPath → *Export OME-TIFF* |
| **Nikon ND2 (`.nd2`)** | `bioformats2raw input.nd2 output.zarr`<br>`bfconvert -tilex 512 -tiley 512 input.nd2 output.ome.tif`<br>Or QuPath → *Export OME-TIFF* |

## Optional Local Companion Bridge (`127.0.0.1`)

For proprietary formats (`.czi`, `.isyntax`, `.vsi`), native OpenSlide/TIFF decoding, and DuckDB-backed spatial transcriptomics overlays (10x Xenium transcripts, cell/nucleus boundaries, click-to-inspect cell cards, and Visium / Visium HD spot binning), SlideDrop ships an optional Python companion bridge in [`bridge/`](./bridge/README.md).

- **Strictly loopback-only:** Binds exclusively to `127.0.0.1`, authenticates every `/api/*` request with a 256-bit bearer token, and restricts access to paths explicitly passed on the CLI.
- **No `/api/*` caching & scrubbed URL tokens:** `coi-sw.js` never caches `/api/*` or authenticated requests, `#bridge=1&token=...` is scrubbed immediately from `window.location.hash`, and credentials stay in tab-scoped `sessionStorage`.
- **Optional reader extras:** Install only what you need via `uv sync --project bridge --extra <extra>` where `<extra>` is `vsi`, `czi`, `isyntax`, `openslide`, or `all`.

```bash
# Install core bridge dependencies
uv sync --project bridge

# Optional proprietary reader extras (example: all)
uv sync --project bridge --extra all

# Build frontend, generate Xenium + Visium HD demo datasets, and launch same-origin UI
npm run build
uv run --project bridge slidedrop-bridge serve --demo --serve-ui --open

# Or serve your own local slide folders / files
uv run --project bridge slidedrop-bridge serve /path/to/slides --serve-ui --open
```

See [`bridge/README.md`](./bridge/README.md) for full CLI options, optional reader matrices, and security architecture details.

## Browser Support

| Tier | Browsers | Notes |
| --- | --- | --- |
| **Tier 1 (Full Support)** | Google Chrome, Microsoft Edge (desktop) | Full WebGL2 rendering, `showDirectoryPicker()` lazy OME-Zarr/Xenium folder streaming, and OpenSlide-WASM threads via `coi-sw.js` COOP/COEP headers on GitHub Pages |
| **Tier 2 (Best Effort)** | Mozilla Firefox, Apple Safari | WebGL2, single-file OME-TIFF/SVS, and synthetic demos work; `showDirectoryPicker()` is unavailable (falls back to `webkitdirectory` upload picker), and Service Worker COOP/COEP isolation may require a reload or behave differently in restricted/private contexts |

## Quick Start & Local Development

Requires Node.js 22+ and npm.

```bash
# Install dependencies
npm install

# Start local dev server (with COOP/COEP headers enabled)
npm run dev

# Typecheck
npm run typecheck

# Run unit and UI tests (Vitest)
npm test

# Build production bundle to dist/
npm run build

# Run live Chromium E2E suite against built dist/ and live Python bridge (Playwright)
npm run test:e2e

# Run Python companion bridge tests
uv run --directory bridge pytest

# Opt-in real-slide smoke test (dry-run offline check)
npm run test:real-slides -- --dry-run

# Opt-in real-slide smoke test (downloads small public OpenSlide test slides into .cache/real-slides/)
npm run test:real-slides
```

### Deploying to GitHub Pages

1. Push this repository to GitHub (default branch `main`).
2. Navigate to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**.
3. The included workflow (`.github/workflows/deploy.yml`) runs both `build-and-test` (`npm ci`, `npm run typecheck`, `npm test`, `npm run build` with `VITE_BASE_PATH="/<repo>/"`, and asset/LGPL-2.1 verification) and `python-bridge-tests` (`uv sync --project bridge --extra dev` + `uv run --directory bridge pytest`) before deploying to GitHub Pages.

## Keyboard Shortcuts

| Keys | Action |
| --- | --- |
| `Drag` | Pan slide |
| `Scroll` | Zoom centered on cursor |
| `Shift` + `Drag` | Rotate slide freely |
| `Double-Click` | Zoom in (or finish active measurement) |
| `V` | Pan tool |
| `D` | Distance ruler tool (click vertices, double-click or `Enter` to finish) |
| `A` | Area polygon tool (click vertices, double-click or `Enter` to close) |
| `P` | Spatial cell/spot inspect tool (when bridge spatial overlays are available) |
| `+` / `-` | Zoom in / zoom out |
| `0` / `F` | Fit slide to viewport |
| `1` | Zoom to 1:1 native pixel resolution |
| `R` | Reset rotation to 0° |
| `M` | Toggle minimap visibility |
| `I` | Toggle inspector panel |
| `[` / `]` | Previous / next Z-stack focal plane |
| `Esc` | Cancel active measurement or close dialog |
| `?` | Toggle keyboard shortcuts help modal |

## Licensing & Third-Party Attribution

- **SlideDrop application code:** MIT License ([LICENSE](./LICENSE)).
- **OpenSlide 4 / `@computationalpathologygroup/openslide-js`:** GNU LGPL-2.1-only ([LICENSE.LGPL-2.1](./LICENSE.LGPL-2.1)). To preserve LGPL-2.1 relinking and user replaceability, the OpenSlide runtime files are kept **un-inlined** at `dist/assets/openslide/` (`worker.js`, `openslide.js`, `openslide.wasm`, and `NOTICE`).
- **Full dependency attributions:** See [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md).
