# SlideDrop — Local-Only Open-Access Pathology & Spatial Bioimaging Viewer

**Status:** Approved Design Specification  
**Date:** 2026-12-24  
**Working Name:** `SlideDrop`  
**Target Repo Path:** `C:\Users\pg22\.gemini\antigravity\scratch\slidedrop`  
**License:** MIT for SlideDrop application code, with OpenSlide-WASM distributed as a separate, un-inlined **LGPL-2.1** runtime asset accompanied by `THIRD_PARTY_LICENSES` and upstream source links.

---

## 1. Intent & Why

Researchers, pathologists, and spatial biology teams routinely need to inspect multi-gigabyte histology Whole Slide Images (WSIs), 10x Genomics Xenium morphology images, Visium / spatial transcriptomics images, and clinical scanner slides quickly. Existing workflows hit two chronic barriers:

1. **Privacy & Compliance:** Clinical histology and unpublished spatial omics data cannot be uploaded to external servers.
2. **Install & Tool-Switching Friction:** Hospital and academic machines often block installing native desktop binaries (QuPath, Napari, Xenium Explorer, vendor viewers), and everyday QC often spans both brightfield clinical WSIs and multi-channel fluorescence spatial datasets.

**SlideDrop** is an open-access GitHub tool that launches directly as a static web app on GitHub Pages (and installs as an offline PWA). Users drag and drop individual slides or whole run folders directly into the browser window and start panning, zooming, and adjusting channels immediately — with **100% local execution and zero bytes uploaded**.

---

## 2. Approaches Considered

| Approach | Summary | Trade-offs |
|---|---|---|
| **1. Pure Client-Side Web App (GitHub Pages + Offline PWA)** *(Selected)* | Static TypeScript + WebGL2 web app reading local files/folders via `File.slice()`, `FileSystemDirectoryHandle`, `geotiff.js` + OpenJPEG WASM, `zarrita`, OpenSlide-WASM, and `dicom-parser` in Web Workers. | Zero install, instant GitHub Pages access, verifiable 0-byte network privacy, works offline. *Limit:* Proprietary formats outside OpenSlide (`.czi`, `.isyntax`, `.vsi`) and huge non-pyramidal flat TIFFs hit browser limits. |
| **2. Web App + Optional Local Python Companion Bridge (Hybrid)** | Same browser app plus an optional `127.0.0.1` Python CLI (`openslide-python`/`tifffile`/`aicspylibczi`) for non-browser formats and heavy spatial matrices. | Near-100% format coverage and native C speed, but doubles the runtime and maintenance surface from day 1. |
| **3. Packaged Native Desktop App (Tauri / Electron)** | Cross-platform desktop installers bundling native OpenSlide/libtiff with direct OS filesystem access. | No browser memory caps and OS file associations, but sacrifices zero-install URL access and hits IT/code-signing friction. |

**Why Approach 1 was picked:** Starting with a fast drop-in viewer built on a clean pluggable `SlideSource` adapter interface delivers immediate zero-install value for both bioimaging/spatial formats and clinical WSIs today, while leaving a clean seam to attach an optional localhost Python companion bridge in Phase 2 (for `.czi`/`.isyntax`/`.vsi` or heavy Xenium transcript overlays) without refactoring the viewer.

---

## 3. Goals, Non-Goals & Anti-Goals

### Goals (v1 — Fast Drop-In Viewer)
1. **Zero-Upload Local Ingestion (Single File & Whole Folder):**
   - Drag-and-drop or file/folder pickers (`File System Access API` on Tier-1 Chromium, with `<input webkitdirectory>` / `DataTransferItem.webkitGetAsEntry()` fallback on Firefox/Safari).
   - Byte-range streaming (`File.slice()` / `WORKERFS`) for multi-GB files — never reads an entire multi-GB slide into RAM.
   - Whole-folder auto-discovery for:
     - **10x Xenium output folders:** Detects `experiment.xenium` or `morphology.ome.tif` + `morphology_focus/`; surfaces `morphology_focus/` stitched multi-channel slide (primary default when present), `morphology.ome.tif` Z-stack, and any accompanying H&E / `.ome.tif` / `.svs` slides while ignoring multi-GB `.parquet` / `.zarr.zip` / `.h5` matrices.
     - **Standalone `morphology_focus/` folders:** Stitches `morphology_focus_0000.ome.tif` ... `000N.ome.tif` into one unified multi-channel virtual slide via OME-XML `TiffData` / channel metadata.
     - **10x Visium / Visium HD folders:** Discovers full-res H&E/CytAssist `.tif`/`.btf`/`.ome.tif`, `spatial/tissue_hires_image.png`, `spatial/tissue_lowres_image.png`, and reads `scalefactors_json.json` for pixel calibration when derivable.
     - **OME-Zarr / NGFF folders:** Detects `.zattrs`/`.zgroup` (v0.4), `zarr.json` (v0.5), and nested `bioformats2raw` layouts (`0/`, `OME/METADATA.ome.xml`).
     - **Multi-file Clinical WSI folders:** Pairs MIRAX `.mrxs` with its sibling data folder (`Slidedat.ini` + `Data*.dat`), and pairs Hamamatsu `.vms`/`.vmu` with companion `.jpg`/`.opt` files.
     - **DICOM WSI folders:** Groups `.dcm` Whole Slide Microscopy files by `SeriesInstanceUID`.
     - **Generic slide folders:** Lists all supported pathology/microscopy images in a sidebar switcher, skipping sidecar data files.
2. **Dual-Style Format Coverage:**
   - **Bioimaging & Spatial TIFF family:** `.ome.tif`, `.ome.tiff`, `.tif`, `.tiff`, `.btf` (BigTIFF), Akoya/PerkinElmer **`.qptiff`** (parsing per-IFD `<PerkinElmer-QPI-ImageDescription>` XML for marker names, colors, MPP, and associated images), and Aperio `.svs` fast-path. Supports Uncompressed, JPEG, LZW, Deflate/Zlib, YCbCr, and **JPEG-2000** (TIFF compression tags `33003`, `33005`, `34712` used by native Xenium `morphology*.ome.tif` and Aperio JP2K `.svs`) via OpenJPEG WASM in Web Workers.
   - **OME-Zarr / NGFF:** Local `.zarr` / `.ome.zarr` multiscale pyramids (`CYX`, `ZCYX`, `TCZYX`, `YXC`) via `zarrita` over a local directory/FileList virtual store (supporting Blosc, Zstd, Gzip codecs).
   - **Clinical WSI Scanner Formats:** Hamamatsu `.ndpi`, 3DHISTECH `.mrxs`, Leica `.scn`, Ventana `.bif`, Hamamatsu `.vms`/`.vmu`, Aperio `.svs` fallback, and multi-GB brightfield DICOM WSI (`.dcm` via OpenSlide 4 `libdicom`) using **OpenSlide-WASM** running in a Web Worker pool.
   - **Small/Standalone DICOM WSI Fallback:** Pure-JS header peek (`File.slice()`) + `dicom-parser` fallback strictly capped at **≤ 256 MB** when OpenSlide-WASM is unavailable (preventing OOM on multi-GB `.dcm` slides).
   - **Standard Raster Images:** `.png`, `.jpg`/`.jpeg`, `.webp`, and small non-pyramidal TIFFs.
   - **Built-In Synthetic Demo Slides:** One-click client-side procedural **H&E Tissue WSI** (16384×16384 brightfield pyramid) and **Xenium 4-Channel Multiplex** (16384×16384 × 5 Z-slices × 4 16-bit fluorescence channels) generated purely in memory with zero network fetches.
3. **Unified 60 FPS WebGL2 Multi-Mode Viewport:**
   - Smooth inertial pan, cursor-centered zoom, free rotation (with 0°/90° snap & reset), fit-to-screen, 1:1 native pixel toggle, keyboard shortcuts.
   - **Brightfield Mode (H&E / IHC RGB):** Brightness, contrast, gamma, saturation controls with one-click reset.
   - **Multi-Channel Fluorescence & High-Plex Mode (4–100+ channels):** Per-channel visibility toggles, LUT color picker, interactive min/max window sliders with **lazy on-demand** sampled histograms & Auto-Contrast (1st–99.8th percentile), gamma, GPU additive blending preserving full 8-bit, 16-bit uint (`R16UI`), and 32-bit float dynamic range. High-plex safeguards: auto-enables at most **6 channels** initially on slides with >6 channels, includes channel search/filter + bulk All/None controls, and enforces channel-aware VRAM/CPU cache throttling.
   - **Z-Stack Scrubber:** Appears automatically when `sizeZ > 1` (e.g., Xenium `morphology.ome.tif`).
4. **Essential Pathology & Spatial Inspection Chrome:**
   - **Calibrated Scale Bar** (µm / mm) parsed from OME-XML, PerkinElmer QPI XML, OpenSlide MPP, TIFF resolution tags, DICOM PixelSpacing, or Visium scalefactors (falls back to `px` + "Uncalibrated" label when absent).
   - **Interactive Overview Minimap:** Lowest pyramid level with draggable viewport indicator.
   - **Quick Measurement Tools:** Point-to-point distance ruler and polygon area readout in calibrated µm / µm² (in-session list with delete/clear; no persistence in v1).
   - **Metadata & Associated Images Inspector:** Dimensions, pyramid levels, bit depth, MPP, channel info, active engine badge, searchable properties table (OME-XML / OpenSlide / QPI tags), and embedded macro/label/thumbnail previews.
   - **Local Viewport Snapshot:** Exports the current rendered view (with optional burned-in scale bar & channel legend) directly to a local `.png` download.
5. **Verifiable Local-Only Privacy, Licensing & Offline PWA:**
   - Strict CSP blocking all external origins while permitting WebAssembly:
     `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' blob: data:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline';`
   - Zero external runtime CDNs, fonts, analytics, or telemetry.
   - Offline-installable PWA + GitHub Actions deployment workflow to GitHub Pages.
   - Clean LGPL-2.1 compliance: OpenSlide-WASM binary and worker kept un-inlined as separate replaceable files in `dist/`, shipped alongside `LICENSE` (MIT), `THIRD_PARTY_LICENSES.md`, `LICENSE.LGPL-2.1`, and upstream OpenSlide source links.

### Non-Goals (Explicitly Deferred to Phase 2+)
- Spatial transcriptomics point/polygon overlays (Xenium `transcripts.parquet`/`transcripts.zarr.zip`, cell segmentation polygons, gene search, Visium spot expression matrices).
- Persistent pathology annotation databases or QuPath/GeoJSON export workflows.
- Side-by-side multi-slide synchronized viewports or affine image-to-image co-registration (`alignment.csv`).
- Native decoding of formats lacking open WASM libraries today (Zeiss `.czi`, Philips `.isyntax`, Olympus `.vsi`). Dropping one displays an actionable guidance card with exact one-line local conversion commands (`bioformats2raw` / `bfconvert` / QuPath → OME-TIFF or OME-Zarr); `SlideSource` stays ready for an optional Phase 2 localhost Python bridge.
- Writing or modifying local user files (strictly read-only).

### Anti-Goals (Failure Conditions)
- **Any data leaving the device:** Any upload, filename leak, analytics ping, or external CDN request at runtime.
- **Browser OOM crashes:** Whole-file `arrayBuffer()` reads on multi-GB slides or unfreed WebGL textures across pan/zoom or slide switches.
- **Main-thread decode freezes:** Decompressing JPEG-2000, LZW, Zstd, or OpenSlide tiles synchronously on the UI thread.
- **Silent incompatibility on GitHub Pages or real Xenium files:** Missing OpenJPEG WASM for Xenium JP2K tiles, missing COI Service Worker for OpenSlide-WASM on GitHub Pages, or missing `'wasm-unsafe-eval'` in CSP.

---

## 4. Browser Support & Platform Matrix

- **Tier 1 (Primary Target & Automated E2E Gate):** Desktop **Chrome** and **Edge** (Chromium). Full support for `FileSystemDirectoryHandle` (lazy OME-Zarr folders), `coi-serviceworker` (`SharedArrayBuffer` / OpenSlide-WASM on GitHub Pages), WebGL2, and offline PWA.
- **Best-Effort (Graceful Degradation):** Desktop **Firefox** and **Safari**. Full support for OME-TIFF, Xenium `morphology*.ome.tif` / `morphology_focus/`, `.qptiff`, Aperio `.svs` (TIFF fast-path), small OME-Zarr folders, small DICOM WSI, and PNG/JPEG. Clear non-blocking notices explain platform limits when `crossOriginIsolated === false` or when large unsharded OME-Zarr folders lack `FileSystemDirectoryHandle`.

---

## 5. System Architecture & Multi-Agent Build Structure

- **Foundation:** Vite + React 18 + TypeScript + Tailwind + Vitest + Playwright; `src/core/types.ts`, `src/core/vfs.ts`, CSP/PWA shell, licensing files.
- **6 Parallel Specialist Tracks:** Discovery/Registry/Cache, OME-TIFF/Xenium/QPTIFF/SVS + OpenJPEG WASM, OME-Zarr/DICOM/Raster/Demo, OpenSlide-WASM + COI/PWA Service Worker, WebGL2 Multi-Channel & Brightfield Renderer, and Dark Pathology UI + CI/CD + E2E Verification.
