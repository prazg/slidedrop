# SlideDrop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build SlideDrop, an open-access, 100% client-side GitHub Pages + offline PWA drop-in viewer for WSI histology (`.svs`, `.ndpi`, `.mrxs`, `.scn`, `.bif`, `.vms`/`.vmu`, `.dcm`), Xenium (`morphology.ome.tif`, multi-file `morphology_focus/`), Visium, Akoya `.qptiff`, OME-Zarr, and standard pathology images with zero server upload.

**Architecture:** All file/folder ingestion normalizes through a lazy byte-range `VirtualFileSystem` (`File.slice()` / `FileSystemDirectoryHandle`) and `FolderDiscovery` engine into a pluggable `SlideSource` registry covering 6 client-side adapters (`ome-tiff`, `ome-zarr`, `openslide-wasm`, `dicom-wsi`, `raster`, `synthetic`). A dedicated WebGL2 tiled pyramid renderer (`RGBA8` brightfield + core `R16UI`/`R8`/`R32F` additive multi-channel shaders) consumes tiles through a channel-aware bounded LRU cache with `AbortSignal` cancellation, driving a dark-mode React pathology HUD.

**Tech Stack:** TypeScript 5, React 18, Vite 6, Tailwind CSS 4, `geotiff`, `@cornerstonejs/codec-openjpeg` (WASM), `zarrita`, `numcodecs`, `fzstd`, `@computationalpathologygroup/openslide-js` (OpenSlide 4 + `libdicom` LGPL-2.1 WASM kept un-inlined), `dicom-parser`, `lucide-react`, `vite-plugin-static-copy`, Vitest, React Testing Library, Playwright (Chromium).

**Spec:** `docs/superpowers/specs/2026-12-24-slidedrop-design.md`

---

## Global Constraints

- **Project location:** `C:\Users\pg22\.gemini\antigravity\scratch\slidedrop`.
- **Zero-upload privacy:** Zero runtime external CDN requests, fonts, analytics, or telemetry. Strict CSP in `index.html`: `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' blob: data:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline';`.
- **No whole-file OOM reads:** Multi-GB slides MUST read via lazy byte-range slicing (`VirtualFile.slice()` / `geotiff.fromBlob` / Emscripten `WORKERFS`). Pure-JS `dicom-parser` fallback is strictly capped at `256 * 1024 * 1024` bytes (256 MB) after a ≤64 KB header peek. Non-pyramidal flat TIFFs exceeding `8192` px on either edge must fail fast with conversion guidance.
- **No main-thread decode stalls:** JPEG-2000 (TIFF tags `33003`, `33005`, `34712`), LZW/Deflate TIFF decoding, and OpenSlide-WASM decoding run in Web Workers.
- **Memory caps & cleanup:** CPU tile cache capped at 256 MB; GPU texture LRU cache capped at 256 MB; `close()` aborts all in-flight tile requests and calls `gl.deleteTexture()` on every allocated GPU texture.
- **High-plex safeguards:** Slides with >6 channels auto-enable at most 6 channels initially; channel histograms compute lazily on demand from the lowest pyramid level (never eagerly for all channels on open).
- **Licensing compliance:** App code is MIT (`LICENSE`). `@computationalpathologygroup/openslide-js` WASM + worker binaries MUST stay un-inlined as separate replaceable files in `dist/assets/openslide/` accompanied by `LICENSE.LGPL-2.1` and `THIRD_PARTY_LICENSES.md` in both repo root and `dist/`.
- **Tier-1 browser target:** Desktop Chrome/Edge; Firefox/Safari degrade gracefully with clear notices when `crossOriginIsolated === false` or `FileSystemDirectoryHandle` is absent.
- **React 18:** Pin React 18 (not React 19) for clean compatibility across tooling and WebGL/WASM wrappers.

## Review Focus

1. **Un-tiled huge flat TIFF (> 8192×8192 single-plane):** Dropping an un-tiled 12,000×12,000 TIFF must NOT decode the full plane into RAM; `OmeTiffSlideSource` must throw `SlideLoadError('FLAT_TIFF_TOO_LARGE', ...)` including `vips tiffsave --pyramid` guidance. *(Pinned in Task 3)*
2. **Oversized DICOM WSI (> 256 MB) without `crossOriginIsolated`:** Dropping a 400 MB `.dcm` when COI is unavailable must peek only ≤64 KB via `slice()`, check `size > 256 MiB`, and throw `SlideLoadError('COI_REQUIRED_FOR_LARGE_DICOM', ...)` without calling `getFile().arrayBuffer()`. *(Pinned in Task 4)*
3. **High-plex multiplex slide (60 channels, e.g., `.qptiff` / OME-TIFF):** Opening a 60-channel slide must auto-enable exactly 6 channels initially, trigger `0` eager `sampleChannelHistogram()` calls until a channel panel is opened/requested, and filter cleanly via channel search. *(Pinned in Tasks 3 & 7)*
4. **Partial Xenium `morphology_focus/` folder drop (only 2 of 4 files present, no `experiment.xenium`):** Folder discovery and `OmeTiffSlideSource` must stitch the available files in sorted index order with sensible fallback channel labels instead of crashing on missing OME-XML `TiffData` siblings. *(Pinned in Tasks 2 & 3)*
5. **Rapid zoom + immediate slide switch mid-decode:** Switching slides while tiles are pending must trigger `AbortSignal` on every pending request, ignore any late-resolving stale tile for the old `slideId`/`z`, and call `gl.deleteTexture()` on every cached texture so GPU tracked bytes drop to `0`. *(Pinned in Tasks 2 & 6)*

---

## File Structure Map

```text
slidedrop/
├── index.html                                  # Strict CSP, COI SW loader, PWA manifest
├── package.json                                # Scripts, pinned deps
├── vite.config.ts                              # Configurable base, COOP/COEP dev headers, static copy of un-inlined WASM
├── tsconfig.json / vitest.config.ts / playwright.config.ts
├── LICENSE / LICENSE.LGPL-2.1 / THIRD_PARTY_LICENSES.md / README.md
├── .github/workflows/deploy.yml                # CI + GitHub Pages deploy
├── public/
│   ├── coi-sw.js                               # Unified COOP/COEP + Offline PWA Service Worker
│   ├── manifest.webmanifest                    # PWA metadata
│   └── icons/icon.svg                          # Self-hosted app icon
├── scripts/
│   └── test-real-slides.mjs                    # Opt-in dev/CI real public slide smoke script
├── src/
│   ├── main.tsx / index.css / App.tsx
│   ├── core/
│   │   ├── types.ts                            # SlideSource, VirtualFile, SlideMetadata, TileRequest, DecodedTile
│   │   ├── errors.ts                           # SlideLoadError & typed error codes + conversion hints
│   │   ├── vfs.ts                              # File / FileList / FileSystemHandle / DataTransfer normalizers
│   │   ├── discovery.ts                        # Xenium, Visium, Zarr, MIRAX, VMS, DICOM, generic folder discovery
│   │   ├── registry.ts                         # SlideSourceAdapter registry & format routing
│   │   ├── tileCache.ts                        # Bounded channel-aware CPU LRU + in-flight dedup + AbortSignal
│   │   └── coiBootstrap.ts                     # Service worker registration & COI state detection
│   ├── adapters/
│   │   ├── ome-tiff/
│   │   │   ├── omeXml.ts                       # OME-XML + PerkinElmer QPI XML + Aperio MPP parser
│   │   │   ├── openjpegDecoder.ts              # geotiff custom decoder hook for tags 33003/33005/34712
│   │   │   ├── openjpeg.worker.ts              # OpenJPEG WASM worker
│   │   │   └── OmeTiffSlideSource.ts           # Pyramidal TIFF / OME-TIFF / Xenium morphology_focus / QPTIFF / SVS
│   │   ├── ome-zarr/
│   │   │   ├── localStore.ts                   # zarrita store for FileSystemDirectoryHandle & VirtualFile[]
│   │   │   └── OmeZarrSlideSource.ts           # OME-NGFF v0.4/v0.5/bioformats2raw pyramid source
│   │   ├── openslide/
│   │   │   ├── openslide.worker.ts             # Un-inlined OpenSlide-WASM worker bridge
│   │   │   └── OpenSlideWasmSlideSource.ts     # NDPI, MRXS, SCN, BIF, VMS/VMU, SVS fallback, large DICOM via libdicom
│   │   ├── dicom/
│   │   │   └── DicomWsiSlideSource.ts          # Header peek + ≤256MB dicom-parser fallback
│   │   ├── raster/
│   │   │   └── StandardRasterSlideSource.ts    # PNG/JPEG/WebP + mipmap pyramid
│   │   └── synthetic/
│   │       └── SyntheticDemoSlideSource.ts     # Procedural 16384² H&E WSI + 16384²×5Z×4-ch Xenium demo
│   ├── renderer/
│   │   ├── camera.ts                           # Camera math, inertial motion, screen↔slide transforms
│   │   ├── shaders.ts                          # GLSL 300 es brightfield RGB & core R16UI/R8/R32F fluorescence shaders
│   │   ├── tileRenderer.ts                     # WebGL2 tiled pyramid renderer, parent fallback, GPU LRU cache
│   │   └── snapshot.ts                         # Local PNG viewport compositor with optional scale bar & legend
│   ├── state/
│   │   └── viewerStore.ts                      # Viewer state, high-plex 6-ch cap, lazy histogram cache, measurements
│   └── ui/
│       ├── DropLanding.tsx / TopBar.tsx / DatasetDrawer.tsx / ViewportCanvas.tsx
│       ├── InspectorPanel.tsx / ChannelRow.tsx / BrightfieldControls.tsx / MetadataTab.tsx
│       ├── Minimap.tsx / ScaleBar.tsx / ZStackBar.tsx / MeasurementOverlay.tsx / ShortcutModal.tsx
├── tests/
│   ├── helpers/fixtures.ts                     # Programmatic TIFF/OME-TIFF/QPTIFF/Zarr/DICOM binary generators
│   ├── core/ (vfs, discovery, registry, tileCache, coiBootstrap tests)
│   ├── adapters/ (omeXml, omeTiff, omeZarr, dicom, raster, synthetic, openslide tests)
│   ├── renderer/ (camera, tileRenderer, snapshot tests)
│   └── ui/ (viewerStore, inspectorHighPlex, measurements tests)
└── e2e/
    └── viewer.spec.ts                          # Chromium Playwright E2E + zero-network + offline tests
```

---

## Execution Parallelism Map

- **Stage 1 (Sequential Foundation):** Task 1 — locks `src/core/types.ts`, `src/core/errors.ts`, `src/core/vfs.ts`, build config, and licenses.
- **Stage 2 (5 Parallel Specialist Subagents):** Tasks 2, 3, 4, 5, and 6 touch completely disjoint directories (`src/core/{discovery,registry,tileCache}`, `src/adapters/ome-tiff/`, `src/adapters/{ome-zarr,dicom,raster,synthetic}/`, `src/adapters/openslide/` + `public/`, `src/renderer/`) and depend only on Task 1's frozen interfaces.
- **Stage 3 (Integration UI):** Task 7 — builds `src/state/viewerStore.ts` + `src/ui/` + `src/App.tsx` connecting all adapters and renderer.
- **Stage 4 (Release & Verification):** Task 8 — CI/CD workflow, README, opt-in real-slide script, full Vitest + production build + live Chromium E2E verification.

---

### Task 1: Project Foundation, Core Contracts, VFS & Licensing

**Files:**
- Create: `.gitignore`, `package.json`, `vite.config.ts`, `tsconfig.json`, `vitest.config.ts`, `playwright.config.ts`, `index.html`, `src/index.css`, `src/main.tsx`
- Create: `LICENSE`, `LICENSE.LGPL-2.1`, `THIRD_PARTY_LICENSES.md`
- Create: `src/core/types.ts`, `src/core/errors.ts`, `src/core/vfs.ts`
- Test: `tests/core/vfs.test.ts`

**Interfaces:**
- Consumes: Browser `File`, `FileList`, `FileSystemFileHandle`, `FileSystemDirectoryHandle`, `DataTransferItemList`.
- Produces:
  - `src/core/types.ts`:
    - `VirtualFile`: `{ readonly name: string; readonly path: string; readonly size: number; slice(start: number, end: number): Promise<ArrayBuffer>; getFile(): Promise<File>; }`
    - `VirtualDirectory`: `{ readonly name: string; readonly path: string; listFiles(): Promise<VirtualFile[]>; getFileByRelativePath(relPath: string): Promise<VirtualFile | undefined>; readonly isLazyHandle: boolean; }`
    - `EngineKind = 'ome-tiff' | 'ome-zarr' | 'openslide-wasm' | 'dicom-wsi' | 'raster' | 'synthetic'`
    - `RenderMode = 'brightfield' | 'fluorescence'`
    - `PixelDtype = 'uint8' | 'uint16' | 'float32'`
    - `PyramidLevel`: `{ level: number; width: number; height: number; tileWidth: number; tileHeight: number; downsample: number; cols: number; rows: number }`
    - `ChannelMetadata`: `{ index: number; name: string; defaultColor: [number, number, number]; defaultRange?: [number, number]; wavelengthNm?: number }`
    - `ChannelHistogram`: `{ bins: Uint32Array; min: number; max: number; p01: number; p998: number }`
    - `AssociatedImageRef`: `{ name: string; width?: number; height?: number }`
    - `SlideMetadata`: `{ name: string; formatLabel: string; width: number; height: number; levels: PyramidLevel[]; renderMode: RenderMode; dtype: PixelDtype; channels: ChannelMetadata[]; sizeZ: number; sizeT: number; mppX?: number; mppY?: number; calibrationSource?: string; associatedImages: AssociatedImageRef[]; properties: Record<string, string>; rawOmeXml?: string }`
    - `TileRequest`: `{ level: number; col: number; row: number; channel?: number; z?: number; t?: number }`
    - `DecodedTile`: `{ width: number; height: number; channels: 1 | 3 | 4; dtype: PixelDtype; data: Uint8Array | Uint16Array | Float32Array | ImageBitmap; byteLength: number }`
    - `SlideSource`: `{ readonly id: string; readonly engine: EngineKind; readonly metadata: SlideMetadata; getTile(req: TileRequest, signal?: AbortSignal): Promise<DecodedTile>; getThumbnail(maxDim?: number): Promise<DecodedTile | ImageBitmap | null>; getAssociatedImage?(name: string): Promise<ImageBitmap | null>; sampleChannelHistogram?(channel: number, z?: number): Promise<ChannelHistogram>; close(): Promise<void> }`
    - `DatasetKind = 'xenium-run' | 'xenium-morphology-focus' | 'visium-run' | 'ome-zarr' | 'mirax' | 'hamamatsu-vms' | 'dicom-wsi' | 'single-slide'`
    - `DatasetEntry`: `{ id: string; label: string; kind: DatasetKind; group?: string; primaryFile?: VirtualFile; files: VirtualFile[]; directory?: VirtualDirectory; extraMetadata?: Record<string, string>; priority: number }`
    - `UnsupportedFileNotice`: `{ path: string; extension: string; formatName: string; reason: string; conversionHint: string }`
    - `SlideSourceAdapter`: `{ readonly engine: EngineKind; readonly priority: number; canOpen(entry: DatasetEntry): Promise<boolean>; open(entry: DatasetEntry): Promise<SlideSource> }`
  - `src/core/errors.ts`:
    - `SlideErrorCode = 'UNSUPPORTED_FORMAT' | 'FLAT_TIFF_TOO_LARGE' | 'COI_REQUIRED_FOR_OPENSLIDE' | 'COI_REQUIRED_FOR_LARGE_DICOM' | 'CORRUPT_HEADER' | 'DECODE_FAILED' | 'ABORTED'`
    - `SlideLoadError extends Error` (`code: SlideErrorCode`, `userMessage: string`, `hint?: string`, `cause?: unknown`)
    - `UNSUPPORTED_VENDOR_FORMATS: Record<string, { formatName: string; conversionHint: string }>` (`.czi`, `.isyntax`, `.vsi`, `.lif`, `.nd2`)
  - `src/core/vfs.ts`:
    - `createVirtualFile(file: File, relativePath?: string): VirtualFile`
    - `createVirtualFileFromHandle(handle: FileSystemFileHandle, relativePath: string): Promise<VirtualFile>`
    - `createVirtualDirectoryFromHandle(handle: FileSystemDirectoryHandle, basePath?: string): VirtualDirectory`
    - `createVirtualDirectoryFromFiles(name: string, files: VirtualFile[]): VirtualDirectory`
    - `ingestFileList(files: FileList | File[]): VirtualFile[]`
    - `ingestDataTransfer(dataTransfer: DataTransfer): Promise<{ files: VirtualFile[]; directories: VirtualDirectory[] }>`
    - `readMagicBytes(file: VirtualFile, length?: number): Promise<Uint8Array>`

- [ ] **Step 1: Initialize repository, install dependencies, and configure Vite/Vitest/Playwright/CSP/Licenses**
  - Run `git init` in `C:\Users\pg22\.gemini\antigravity\scratch\slidedrop`.
  - Create `.gitignore` (`node_modules/`, `dist/`, `.cache/`, `playwright-report/`, `test-results/`) and `package.json` with React 18, Vite 6, TypeScript 5, Tailwind CSS 4 (`@tailwindcss/vite`), `geotiff`, `@cornerstonejs/codec-openjpeg`, `zarrita`, `numcodecs`, `fzstd`, `@computationalpathologygroup/openslide-js`, `dicom-parser`, `lucide-react`, plus devDeps `vite-plugin-static-copy`, `vitest`, `@vitest/ui`, `jsdom`, `@testing-library/react`, `@testing-library/jest-dom`, `@playwright/test`.
  - Configure `vite.config.ts`: `base: process.env.VITE_BASE_PATH || './'`, `worker: { format: 'es' }`, `optimizeDeps.exclude` for `@cornerstonejs/codec-openjpeg` and `@computationalpathologygroup/openslide-js`, dev server headers `Cross-Origin-Opener-Policy: same-origin` & `Cross-Origin-Embedder-Policy: require-corp`, and `vite-plugin-static-copy` copying OpenJPEG `.wasm` to `assets/wasm/`, OpenSlide WASM/worker assets un-inlined to `assets/openslide/`, and `LICENSE`, `LICENSE.LGPL-2.1`, `THIRD_PARTY_LICENSES.md` into `dist/`.
  - Create `index.html` containing the exact strict CSP meta tag from Global Constraints and `<script src="./coi-sw.js" data-coi-register></script>` bootstrap hook, `LICENSE` (MIT), `LICENSE.LGPL-2.1`, and `THIRD_PARTY_LICENSES.md` citing OpenSlide + upstream links.
  - Run `npm install` (outside sandbox only if network is required by npm registry).

- [ ] **Step 2: Write the failing VFS & error contract tests in `tests/core/vfs.test.ts`**
  ```ts
  import { describe, it, expect, vi } from 'vitest';
  import { createVirtualFile, createVirtualDirectoryFromFiles, ingestFileList, readMagicBytes } from '../../src/core/vfs';
  import { SlideLoadError, UNSUPPORTED_VENDOR_FORMATS } from '../../src/core/errors';

  describe('VirtualFileSystem', () => {
    it('slices byte ranges lazily without calling full File.arrayBuffer()', async () => {
      const raw = new Uint8Array([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00, 0x00, 0x00]);
      const file = new File([raw], 'sample.ome.tif');
      const fullSpy = vi.spyOn(file, 'arrayBuffer');
      const vf = createVirtualFile(file, 'run1\\morphology_focus\\sample.ome.tif');

      expect(vf.path).toBe('run1/morphology_focus/sample.ome.tif');
      expect(vf.size).toBe(8);
      const magic = await readMagicBytes(vf, 4);
      expect(Array.from(magic)).toEqual([0x49, 0x49, 0x2b, 0x00]);
      expect(fullSpy).not.toHaveBeenCalled();
    });

    it('normalizes Windows backslashes and resolves relative paths in VirtualDirectory', async () => {
      const f1 = createVirtualFile(new File(['{}'], '.zattrs'), 'slide.ome.zarr/.zattrs');
      const f2 = createVirtualFile(new File(['data'], '0'), 'slide.ome.zarr/0/0/0');
      const dir = createVirtualDirectoryFromFiles('slide.ome.zarr', [f1, f2]);

      expect(dir.isLazyHandle).toBe(false);
      expect((await dir.getFileByRelativePath('.zattrs'))?.name).toBe('.zattrs');
      expect((await dir.getFileByRelativePath('/0/0/0'))?.size).toBe(4);
      expect(await dir.getFileByRelativePath('missing')).toBeUndefined();
    });

    it('provides conversion guidance for unsupported vendor formats', () => {
      expect(UNSUPPORTED_VENDOR_FORMATS['.czi'].conversionHint).toContain('bioformats2raw');
      expect(UNSUPPORTED_VENDOR_FORMATS['.isyntax'].conversionHint).toContain('OME-TIFF');
      const err = new SlideLoadError('FLAT_TIFF_TOO_LARGE', 'Too large', 'vips tiffsave --pyramid');
      expect(err.code).toBe('FLAT_TIFF_TOO_LARGE');
      expect(err.hint).toContain('vips');
    });
  });
  ```

- [ ] **Step 3: Run test to verify it fails**
  - Run: `npx vitest run tests/core/vfs.test.ts`
  - Expected: FAIL — cannot resolve `../../src/core/vfs` / `../../src/core/errors`.

- [ ] **Step 4: Implement `src/core/types.ts`, `src/core/errors.ts`, and `src/core/vfs.ts`**
  - Implement all interfaces and functions listed in the Interfaces block above. Ensure `createVirtualFile().slice(start, end)` delegates strictly to `file.slice(start, end).arrayBuffer()` (never reading the full file), and `createVirtualDirectoryFromHandle()` resolves nested segments via `getDirectoryHandle` / `getFileHandle` lazily without enumerating thousands of chunk files upfront.

- [ ] **Step 5: Run tests and TypeScript typecheck to verify Task 1 passes**
  - Run: `npx tsc --noEmit; npx vitest run tests/core/vfs.test.ts`
  - Expected: PASS (0 TS errors, all VFS tests green).

- [ ] **Step 6: Commit Task 1**
  - Run: `git add -A; git commit -m "feat: scaffold SlideDrop foundation, core SlideSource types, lazy VFS, and licensing"`

---

### Task 2: Folder Auto-Discovery, SlideSource Registry & Channel-Aware Tile Cache *(Parallel Track A)*

**Files:**
- Create: `src/core/discovery.ts`, `src/core/registry.ts`, `src/core/tileCache.ts`
- Test: `tests/core/discovery.test.ts`, `tests/core/tileCache.test.ts`

**Interfaces:**
- Consumes: `VirtualFile`, `VirtualDirectory`, `DatasetEntry`, `UnsupportedFileNotice`, `SlideSourceAdapter`, `SlideSource`, `TileRequest`, `DecodedTile` from `src/core/types.ts`; `SlideLoadError`, `UNSUPPORTED_VENDOR_FORMATS` from `src/core/errors.ts`.
- Produces:
  - `src/core/discovery.ts`:
    - `DiscoveryResult`: `{ datasets: DatasetEntry[]; unsupported: UnsupportedFileNotice[]; warnings: string[] }`
    - `discoverDatasets(input: { files: VirtualFile[]; directories: VirtualDirectory[] }): Promise<DiscoveryResult>`
  - `src/core/registry.ts`:
    - `SlideSourceRegistry`: `register(adapter: SlideSourceAdapter): void`, `open(entry: DatasetEntry): Promise<SlideSource>`, `listAdapters(): SlideSourceAdapter[]`
  - `src/core/tileCache.ts`:
    - `TileCacheOptions`: `{ maxBytes?: number; maxEntries?: number }` (default `maxBytes = 256 * 1024 * 1024`)
    - `makeTileKey(slideId: string, req: TileRequest): string`
    - `TileCache`: `get(key: string): DecodedTile | undefined`, `set(key: string, tile: DecodedTile): void`, `getOrFetch(slideId: string, req: TileRequest, fetcher: (signal: AbortSignal) => Promise<DecodedTile>, externalSignal?: AbortSignal): Promise<DecodedTile>`, `abortForSlide(slideId: string): void`, `evictForSlide(slideId: string): void`, `clear(): void`, `getStats(): { bytes: number; entries: number; activeRequests: number }`

- [ ] **Step 1: Write failing tests in `tests/core/discovery.test.ts` and `tests/core/tileCache.test.ts`**
  - `discovery.test.ts` assertions:
    - Full Xenium folder (`experiment.xenium` JSON with `pixel_size: 0.2125`, `morphology.ome.tif`, `morphology_focus/morphology_focus_0000..0003.ome.tif`, `transcripts.parquet`, `post_he.svs`) produces: stitched `morphology_focus` dataset first (`kind: 'xenium-morphology-focus'`, `files.length === 4`, `extraMetadata.pixelSize === '0.2125'`), `morphology.ome.tif` second, `post_he.svs` third, and ignores `transcripts.parquet`.
    - **Review Focus #4:** Partial `morphology_focus/` folder with only `morphology_focus_0000.ome.tif` and `morphology_focus_0002.ome.tif` (no `experiment.xenium`) still produces one stitched `xenium-morphology-focus` entry with 2 files in sorted order and emits a non-fatal warning noting missing indices.
    - Visium folder (`spatial/scalefactors_json.json`, `spatial/tissue_hires_image.png`, `cytassist.btf`) produces `cytassist.btf` and `tissue_hires_image.png` with scalefactor metadata attached.
    - OME-Zarr v0.4 (`.zattrs` containing `"multiscales"`), OME-Zarr v0.5 (`zarr.json` containing `"multiscales"`), and `bioformats2raw` (`OME/METADATA.ome.xml` + `0/.zattrs`) each classify as `kind: 'ome-zarr'`.
    - MIRAX (`slide1.mrxs` + `slide1/Slidedat.ini` + `slide1/Data0000.dat`) groups into one `kind: 'mirax'` entry; Hamamatsu (`scan.vms` + `scan_0.jpg`) groups into `kind: 'hamamatsu-vms'`.
    - Dropping `sample.czi` and `slide.isyntax` produces `unsupported` notices with exact conversion commands and `datasets.length === 0`.
  - `tileCache.test.ts` assertions:
    - Evicts least-recently-used tiles strictly when `bytes > maxBytes`, keeping `stats.bytes <= maxBytes`.
    - Deduplicates concurrent `getOrFetch` calls for the same key.
    - **Review Focus #5:** `abortForSlide('slide-a')` aborts pending `AbortSignal`s for `slide-a`, ignores late-resolved results for `slide-a` (never inserts into cache), and leaves `slide-b` unaffected.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run tests/core/discovery.test.ts tests/core/tileCache.test.ts`
  - Expected: FAIL — modules not found.

- [ ] **Step 3: Implement `src/core/discovery.ts`, `src/core/registry.ts`, and `src/core/tileCache.ts`**
  - In `discovery.ts`, group files by folder prefix, classify Xenium runs, standalone `morphology_focus/`, Visium runs, OME-Zarr (checking lazy `VirtualDirectory.getFileByRelativePath('.zattrs')` / `zarr.json` without enumerating chunk directories!), MIRAX, Hamamatsu VMS/VMU, DICOM WSI folders, and single slides; emit warning if non-lazy OME-Zarr file count > 5,000.
  - In `registry.ts`, sort registered adapters by descending `priority`, try each `canOpen(entry)`, and fall back to the next matching adapter if an adapter throws a recoverable format-fallback error (e.g., `.svs` falling back from `ome-tiff` to `openslide-wasm`).
  - In `tileCache.ts`, use JS `Map` insertion order for O(1) LRU tracking with `byteLength` accounting and per-slide `AbortController` registry.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run tests/core/discovery.test.ts tests/core/tileCache.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit Task 2**
  - Run: `git add src/core/discovery.ts src/core/registry.ts src/core/tileCache.ts tests/core/discovery.test.ts tests/core/tileCache.test.ts; git commit -m "feat: add folder auto-discovery, SlideSource registry, and bounded abortable tile cache"`

---

### Task 3: OME-TIFF, Xenium `morphology_focus`, Akoya `.qptiff` & Aperio `.svs` Adapter + OpenJPEG WASM *(Parallel Track B)*

**Files:**
- Create: `src/adapters/ome-tiff/omeXml.ts`
- Create: `src/adapters/ome-tiff/openjpeg.worker.ts`, `src/adapters/ome-tiff/openjpegDecoder.ts`
- Create: `src/adapters/ome-tiff/OmeTiffSlideSource.ts`
- Create: `tests/helpers/tiffBuilder.ts` (programmatic valid Little-Endian tiled BigTIFF/TIFF + OME-XML + PerkinElmer QPI XML builder)
- Test: `tests/adapters/omeXml.test.ts`, `tests/adapters/omeTiff.test.ts`

**Interfaces:**
- Consumes: `SlideSource`, `SlideSourceAdapter`, `SlideMetadata`, `DatasetEntry`, `TileRequest`, `DecodedTile`, `ChannelHistogram` from `src/core/types.ts`; `SlideLoadError` from `src/core/errors.ts`.
- Produces:
  - `src/adapters/ome-tiff/omeXml.ts`:
    - `ParsedBioXml`: `{ formatLabel?: string; dimensionOrder?: string; sizeC?: number; sizeZ?: number; sizeT?: number; mppX?: number; mppY?: number; calibrationSource?: string; channels: ChannelMetadata[]; tiffDataFiles?: Array<{ c: number; z: number; t: number; fileName: string }>; properties: Record<string, string> }`
    - `parseOmeXml(xml: string): ParsedBioXml | null`
    - `parsePerkinElmerQpiXml(xml: string, ifdIndex: number): { name?: string; color?: [number, number, number]; mppX?: number; mppY?: number; imageType?: string; properties: Record<string, string> } | null`
    - `parseAperioDescription(desc: string): { mpp?: number; appMag?: string; properties: Record<string, string> } | null`
  - `src/adapters/ome-tiff/openjpegDecoder.ts`:
    - `registerOpenJpegDecoders(): void` (registers `geotiff` decoders for compression codes `33003`, `33005`, `34712` backed by `openjpeg.worker.ts` using `@cornerstonejs/codec-openjpeg` WASM loaded from `./assets/wasm/`)
  - `src/adapters/ome-tiff/OmeTiffSlideSource.ts`:
    - `MAX_FLAT_TIFF_DIM = 8192`
    - `OmeTiffAdapter: SlideSourceAdapter` (`engine: 'ome-tiff'`, `priority: 80`)
    - `OmeTiffSlideSource implements SlideSource`

- [ ] **Step 1: Write failing tests in `tests/adapters/omeXml.test.ts` and `tests/adapters/omeTiff.test.ts`**
  - `omeXml.test.ts`:
    - Parses OME-XML `PhysicalSizeX="0.2125" PhysicalSizeXUnit="µm"`, converts `nm` (`212.5 nm` → `0.2125 µm`) and `mm` (`0.0005 mm` → `0.5 µm`), extracts OME signed-int32 `Color` attribute into RGB tuples, and reads `TiffData/UUID/@FileName` mappings for `morphology_focus_0000..0003.ome.tif`.
    - Parses Akoya `<PerkinElmer-QPI-ImageDescription>` XML extracting `<Biomarker>`/`<Name>`, `<Color>`, `<Resolution>` (pixels/cm → µm/px), and `<ImageType>` (`FullResolution` vs `Thumbnail`/`Overview`).
    - Parses Aperio `ImageDescription` (`MPP = 0.2521|AppMag = 40`).
  - `omeTiff.test.ts` (using programmatic real TIFF/BigTIFF buffers from `tests/helpers/tiffBuilder.ts` — valid TIFF headers, tile offsets/byte counts, uncompressed & deflate tiles):
    - Opens a 2-level tiled pyramidal RGB `.svs` / `.tif`, returns accurate `levels[]`, `mppX`, `renderMode: 'brightfield'`, and decodes tile `(0, 0, 0)` with exact pixel values.
    - Opens a 2-level 16-bit 2-channel OME-TIFF (`dtype: 'uint16'`, `renderMode: 'fluorescence'`), returns exact `Uint16Array` tile values and valid `sampleChannelHistogram(0)` percentiles (`p01`, `p998`).
    - **Review Focus #4:** Opens a partial 2-file `xenium-morphology-focus` entry (`morphology_focus_0000.ome.tif` & `morphology_focus_0002.ome.tif` whose OME-XML references 4 files) without throwing, exposing 2 synchronized channels mapped cleanly to their respective files.
    - **Review Focus #3:** Opens a synthetic 60-IFD `.qptiff` with `<PerkinElmer-QPI-ImageDescription>` tags, parses all 60 biomarker names/colors without reading pixel tiles upfront, and decodes individual channel tiles on demand.
    - **Review Focus #1:** Rejects a synthetic non-pyramidal 10,000×10,000 single-strip TIFF header with `SlideLoadError` code `'FLAT_TIFF_TOO_LARGE'` and hint containing `'vips tiffsave --pyramid'` without attempting to read pixel strips.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run tests/adapters/omeXml.test.ts tests/adapters/omeTiff.test.ts`
  - Expected: FAIL — modules not found.

- [ ] **Step 3: Implement `tests/helpers/tiffBuilder.ts`, `omeXml.ts`, `openjpeg.worker.ts`, `openjpegDecoder.ts`, and `OmeTiffSlideSource.ts`**
  - In `OmeTiffSlideSource.ts`:
    - Open via `geotiff.fromBlob(file)` (strictly lazy `Blob.slice()`).
    - Detect pyramid levels via both `SubIFDs` (OME-TIFF v6) and legacy trailing reduced-resolution IFDs.
    - Inspect tile/strip tags BEFORE pixel decode; if only 1 level exists, it is untiled (or single huge strip), and `Math.max(width, height) > MAX_FLAT_TIFF_DIM`, throw `SlideLoadError('FLAT_TIFF_TOO_LARGE', ...)`.
    - Support multi-file `xenium-morphology-focus` by opening each present file's `GeoTIFF` handle and routing `req.channel` to the matching file handle (falling back gracefully when sibling files from OME-XML `TiffData` are absent).
    - Support `.qptiff` by grouping `<PerkinElmer-QPI-ImageDescription>` full-resolution biomarker IFDs into channels, matching reduced-resolution pyramid IFDs by `NewSubfileType`/dimensions, and exposing `Overview`/`Thumbnail`/`Label` IFDs as `associatedImages`.
    - Register OpenJPEG WASM decoder (`33003`, `33005`, `34712`) via a pooled Web Worker in browser environments.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run tests/adapters/omeXml.test.ts tests/adapters/omeTiff.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit Task 3**
  - Run: `git add src/adapters/ome-tiff tests/helpers/tiffBuilder.ts tests/adapters/omeXml.test.ts tests/adapters/omeTiff.test.ts; git commit -m "feat: add OME-TIFF, Xenium morphology_focus, Akoya QPTIFF, SVS, and OpenJPEG WASM adapter"`

---

### Task 4: OME-Zarr, Small DICOM WSI Fallback, Standard Raster & Synthetic Demo Adapters *(Parallel Track C)*

**Files:**
- Create: `src/adapters/ome-zarr/localStore.ts`, `src/adapters/ome-zarr/OmeZarrSlideSource.ts`
- Create: `src/adapters/dicom/DicomWsiSlideSource.ts`
- Create: `src/adapters/raster/StandardRasterSlideSource.ts`
- Create: `src/adapters/synthetic/SyntheticDemoSlideSource.ts`
- Create: `tests/helpers/zarrDicomBuilder.ts` (programmatic OME-Zarr v0.4 store + minimal valid DICOM WSI `.dcm` builder)
- Test: `tests/adapters/omeZarr.test.ts`, `tests/adapters/dicom.test.ts`, `tests/adapters/rasterAndDemo.test.ts`

**Interfaces:**
- Consumes: `SlideSource`, `SlideSourceAdapter`, `VirtualDirectory`, `VirtualFile`, `DatasetEntry`, `TileRequest`, `DecodedTile` from `src/core/types.ts`; `SlideLoadError` from `src/core/errors.ts`.
- Produces:
  - `src/adapters/ome-zarr/localStore.ts`: `LocalZarrStore` implementing `zarrita` `AsyncReadable` (`get(key: AbsolutePath): Promise<Uint8Array | undefined>`) backed by `VirtualDirectory`, plus `registerZarrCodecs()` (Zstd via `fzstd`, Gzip via `DecompressionStream`).
  - `src/adapters/ome-zarr/OmeZarrSlideSource.ts`: `OmeZarrAdapter: SlideSourceAdapter` (`engine: 'ome-zarr'`, `priority: 90`).
  - `src/adapters/dicom/DicomWsiSlideSource.ts`: `MAX_JS_DICOM_BYTES = 256 * 1024 * 1024`, `DICOM_WSI_SOP_CLASS = '1.2.840.10008.5.1.4.1.1.77.1.6'`, `DicomWsiAdapter: SlideSourceAdapter` (`engine: 'dicom-wsi'`, `priority: 50` — runs below OpenSlide-WASM when COI is active so multi-GB `.dcm` routes to OpenSlide `libdicom`, and serves ≤256 MB `.dcm` directly when COI is inactive).
  - `src/adapters/raster/StandardRasterSlideSource.ts`: `StandardRasterAdapter: SlideSourceAdapter` (`engine: 'raster'`, `priority: 20`).
  - `src/adapters/synthetic/SyntheticDemoSlideSource.ts`: `createSyntheticDemoSource(variant: 'he-wsi' | 'xenium-4ch'): SlideSource` (`16384×16384` H&E brightfield `0.25 µm/px` and `16384×16384 × 5Z × 4-ch` 16-bit Xenium `0.2125 µm/px`).

- [ ] **Step 1: Write failing tests in `tests/adapters/omeZarr.test.ts`, `tests/adapters/dicom.test.ts`, and `tests/adapters/rasterAndDemo.test.ts`**
  - `omeZarr.test.ts`:
    - Reads a programmatic 2-level OME-Zarr v0.4 store (`TCZYX`, `uint16`, 3 channels with `omero` metadata & `coordinateTransformations` scale `0.5 µm`) through `LocalZarrStore` + `OmeZarrAdapter`, returning accurate `levels`, `mppX: 0.5`, `channels`, decoded `Uint16Array` tiles, and `sampleChannelHistogram()`.
    - Detects `bioformats2raw` layout (`0/.zattrs` nested series) cleanly.
  - `dicom.test.ts`:
    - Opens a small programmatic `.dcm` WSI file (SOP Class `1.2.840.10008.5.1.4.1.1.77.1.6`, `TotalPixelMatrixColumns: 512`, `Columns: 256`, `PixelSpacing: "0.0005\\0.0005"`) → `mppX: 0.5`, decodes tile `(0, 0, 0)`.
    - **Review Focus #2:** Given a mock `VirtualFile` with `size: 400 * 1024 * 1024` (400 MB) and valid `DICM` preamble in the first 64 KB, `DicomWsiAdapter.open()` peeks only `slice(0, 65536)`, never calls `getFile()` or `arrayBuffer()`, and throws `SlideLoadError('COI_REQUIRED_FOR_LARGE_DICOM', ...)`.
  - `rasterAndDemo.test.ts`:
    - `createSyntheticDemoSource('he-wsi')` exposes `width: 16384`, `height: 16384`, `mppX: 0.25`, `renderMode: 'brightfield'`, non-empty RGBA tile data, and `associatedImages` containing `'macro'`.
    - `createSyntheticDemoSource('xenium-4ch')` exposes `width: 16384`, `height: 16384`, `sizeZ: 5`, 4 named channels (`DAPI`, `Boundary (ATP1A1/CD45/E-Cad)`, `Interior RNA (18S)`, `Interior Protein (αSMA/Vim)`), `dtype: 'uint16'`, `mppX: 0.2125`, and distinct pixel data across channels and Z-slices.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run tests/adapters/omeZarr.test.ts tests/adapters/dicom.test.ts tests/adapters/rasterAndDemo.test.ts`
  - Expected: FAIL — modules not found.

- [ ] **Step 3: Implement `ome-zarr/`, `dicom/`, `raster/`, and `synthetic/` adapters and `tests/helpers/zarrDicomBuilder.ts`**
  - Implement `LocalZarrStore`, `OmeZarrSlideSource`, `DicomWsiSlideSource` (with strict `slice(0, 65536)` header peek + `MAX_JS_DICOM_BYTES` guard before full parse), `StandardRasterSlideSource`, and `SyntheticDemoSlideSource` (pure typed-array procedural tissue glands/nuclei/fluorescence synthesis — zero DOM/network dependencies so it runs identically in Node Vitest and browser).

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run tests/adapters/omeZarr.test.ts tests/adapters/dicom.test.ts tests/adapters/rasterAndDemo.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit Task 4**
  - Run: `git add src/adapters/ome-zarr src/adapters/dicom src/adapters/raster src/adapters/synthetic tests/helpers/zarrDicomBuilder.ts tests/adapters/omeZarr.test.ts tests/adapters/dicom.test.ts tests/adapters/rasterAndDemo.test.ts; git commit -m "feat: add OME-Zarr, capped DICOM WSI fallback, standard raster, and procedural demo adapters"`

---

### Task 5: OpenSlide-WASM Clinical WSI Adapter & Unified COI/PWA Service Worker *(Parallel Track D)*

**Files:**
- Create: `public/coi-sw.js`, `public/manifest.webmanifest`, `public/icons/icon.svg`
- Create: `src/core/coiBootstrap.ts`
- Create: `src/adapters/openslide/openslide.worker.ts`, `src/adapters/openslide/OpenSlideWasmSlideSource.ts`
- Test: `tests/core/coiBootstrap.test.ts`, `tests/adapters/openslide.test.ts`

**Interfaces:**
- Consumes: `SlideSource`, `SlideSourceAdapter`, `DatasetEntry`, `TileRequest`, `DecodedTile` from `src/core/types.ts`; `SlideLoadError` from `src/core/errors.ts`.
- Produces:
  - `src/core/coiBootstrap.ts`:
    - `CoiStatus`: `{ isolated: boolean; serviceWorkerSupported: boolean; offlineReady: boolean; reloadAttempted: boolean }`
    - `getCoiStatus(): CoiStatus`
    - `registerCoiAndPwaServiceWorker(swUrl?: string): Promise<CoiStatus>` (registers `./coi-sw.js`, prevents infinite reload loops on Safari via `sessionStorage` guard `'slidedrop:coi-reloaded'`)
  - `src/adapters/openslide/OpenSlideWasmSlideSource.ts`:
    - `OPENSLIDE_EXTENSIONS = ['.ndpi', '.mrxs', '.scn', '.bif', '.vms', '.vmu', '.svs', '.dcm']`
    - `OpenSlideBackend` injectable interface (for clean unit testing without Emscripten pthreads in jsdom)
    - `OpenSlideWasmAdapter: SlideSourceAdapter` (`engine: 'openslide-wasm'`, `priority: 70` — handles `.ndpi`, `.mrxs`, `.scn`, `.bif`, `.vms`/`.vmu`, `.dcm` >256 MB via `libdicom`, and `.svs` fallback)
    - `createOpenSlideWasmAdapter(backendFactory?: () => OpenSlideBackend): SlideSourceAdapter`

- [ ] **Step 1: Write failing tests in `tests/core/coiBootstrap.test.ts` and `tests/adapters/openslide.test.ts`**
  - `coiBootstrap.test.ts`:
    - Reports `isolated: true` when `globalThis.crossOriginIsolated === true`.
    - When `isolated === false` and SW activates, guards reload with `sessionStorage.getItem('slidedrop:coi-reloaded')` so Safari never enters an infinite reload loop.
  - `openslide.test.ts`:
    - When `crossOriginIsolated === false`, attempting to open `.ndpi` throws `SlideLoadError('COI_REQUIRED_FOR_OPENSLIDE', ...)` with clear Chrome/Edge + COOP/COEP explanation.
    - With mocked `OpenSlideBackend` and `crossOriginIsolated === true`, opens a `.mrxs` + companion directory dataset, maps `openslide.mpp-x/y` → `mppX/mppY`, exposes `macro`/`label`/`thumbnail` in `associatedImages`, decodes an RGBA tile via `readRegion`, and closes the worker cleanly on `close()`.
    - Routes `.dcm` files > 256 MB to OpenSlide-WASM (`canOpen` returns `true` for `kind: 'dicom-wsi'`).

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run tests/core/coiBootstrap.test.ts tests/adapters/openslide.test.ts`
  - Expected: FAIL — modules not found.

- [ ] **Step 3: Implement `public/coi-sw.js`, `public/manifest.webmanifest`, `public/icons/icon.svg`, `src/core/coiBootstrap.ts`, `openslide.worker.ts`, and `OpenSlideWasmSlideSource.ts`**
  - `public/coi-sw.js`: Injects `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` on same-origin responses, caches same-origin static assets (network-first for HTML, cache-first for hashed JS/CSS/WASM) for full offline PWA support, and NEVER touches cross-origin requests.
  - `OpenSlideWasmSlideSource.ts`: Loads `@computationalpathologygroup/openslide-js` dynamically from the un-inlined `./assets/openslide/` path (preserving LGPL-2.1 replaceability), mounts single files or multi-file MIRAX/VMS/DICOM file sets into `WORKERFS`, and maps OpenSlide's level dimensions, properties, and associated images to `SlideMetadata`.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run tests/core/coiBootstrap.test.ts tests/adapters/openslide.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit Task 5**
  - Run: `git add public src/core/coiBootstrap.ts src/adapters/openslide tests/core/coiBootstrap.test.ts tests/adapters/openslide.test.ts; git commit -m "feat: add OpenSlide-WASM clinical WSI adapter and unified COI/offline PWA service worker"`

---

### Task 6: WebGL2 Multi-Channel & Brightfield Pyramid Renderer, Camera & Snapshot Compositor *(Parallel Track E)*

**Files:**
- Create: `src/renderer/camera.ts`, `src/renderer/shaders.ts`, `src/renderer/tileRenderer.ts`, `src/renderer/snapshot.ts`
- Test: `tests/renderer/camera.test.ts`, `tests/renderer/tileRenderer.test.ts`

**Interfaces:**
- Consumes: `SlideSource`, `SlideMetadata`, `TileRequest`, `DecodedTile` from `src/core/types.ts`; `TileCache` from `src/core/tileCache.ts`.
- Produces:
  - `src/renderer/camera.ts`:
    - `CameraState`: `{ centerX: number; centerY: number; zoom: number; rotationRad: number }` (`zoom` = screen CSS pixels per level-0 slide pixel)
    - `fitCameraToSlide(slideW: number, slideH: number, viewW: number, viewH: number, padding?: number): CameraState`
    - `screenToSlide(cam: CameraState, viewW: number, viewH: number, sx: number, sy: number): { x: number; y: number }`
    - `slideToScreen(cam: CameraState, viewW: number, viewH: number, wx: number, wy: number): { x: number; y: number }`
    - `zoomAtPoint(cam: CameraState, viewW: number, viewH: number, sx: number, sy: number, factor: number, minZoom: number, maxZoom: number): CameraState`
    - `selectPyramidLevel(levels: PyramidLevel[], zoom: number, dpr: number): PyramidLevel`
    - `computeVisibleTiles(cam: CameraState, viewW: number, viewH: number, level: PyramidLevel): Array<{ col: number; row: number; distSq: number }>` (handles arbitrary `rotationRad` via transformed viewport corners!)
  - `src/renderer/shaders.ts`:
    - `VERTEX_SHADER_300`
    - `BRIGHTFIELD_FRAGMENT_300` (brightness, contrast, gamma, saturation uniforms)
    - `FLUORESCENCE_UINT16_FRAGMENT_300` (core WebGL2 `usampler2D` `R16UI` with manual bilinear interpolation in shader, exact `[min, max]` windowing, gamma, RGB LUT color, opacity — zero float-texture extension dependency!)
    - `FLUORESCENCE_NORM_FRAGMENT_300` (`sampler2D` for `R8` / `R32F` single-channel textures)
  - `src/renderer/tileRenderer.ts`:
    - `ChannelRenderConfig`: `{ index: number; visible: boolean; color: [number, number, number]; min: number; max: number; gamma: number; opacity: number }`
    - `BrightfieldRenderConfig`: `{ brightness: number; contrast: number; gamma: number; saturation: number }`
    - `WebGLTileRenderer`:
      - `constructor(canvas: HTMLCanvasElement, tileCache: TileCache, options?: { maxGpuBytes?: number })`
      - `setSlide(source: SlideSource | null): void`
      - `setCamera(cam: CameraState): void`
      - `setBrightfieldConfig(cfg: BrightfieldRenderConfig): void`
      - `setChannelConfigs(cfgs: ChannelRenderConfig[]): void`
      - `setZIndex(z: number): void`
      - `render(): void`
      - `getGpuStats(): { textureCount: number; gpuBytes: number; pendingRequests: number }`
      - `dispose(): void`
  - `src/renderer/snapshot.ts`:
    - `exportViewportSnapshot(canvas: HTMLCanvasElement, opts: { filename: string; mppX?: number; zoom: number; includeScaleBar: boolean; activeChannels?: Array<{ name: string; color: [number, number, number] }> }): Promise<Blob>`

- [ ] **Step 1: Write failing tests in `tests/renderer/camera.test.ts` and `tests/renderer/tileRenderer.test.ts`**
  - `camera.test.ts`:
    - `screenToSlide` and `slideToScreen` are exact inverses within `1e-6` at `rotationRad = 0`, `Math.PI / 4`, and `Math.PI / 2`.
    - `zoomAtPoint` keeps the world coordinate under `(sx, sy)` invariant after zooming by `2x` and `0.5x`.
    - `computeVisibleTiles` at `45°` rotation returns all rotated bounding tiles clamped to `[0, cols-1] × [0, rows-1]` sorted center-out by `distSq`.
  - `tileRenderer.test.ts` (using a lightweight deterministic mock `WebGL2RenderingContext` tracking `createTexture` / `deleteTexture` calls):
    - **Review Focus #5:** Calls `setSlide(slideA)`, renders (allocating textures & starting async tile fetches), immediately calls `setSlide(slideB)` before `slideA`'s tiles resolve → verifies `slideA`'s `AbortSignal` is aborted, `gl.deleteTexture` is called for EVERY texture from `slideA`, late-resolving `slideA` tiles are NOT uploaded to GPU, and `dispose()` drops `gpuBytes` and `textureCount` to `0`.
    - Evicts oldest GPU textures when `gpuBytes > maxGpuBytes` and calls `gl.deleteTexture` on evicted entries.
    - Renders cached lower-resolution parent tile when target level tile is still pending.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run tests/renderer/camera.test.ts tests/renderer/tileRenderer.test.ts`
  - Expected: FAIL — modules not found.

- [ ] **Step 3: Implement `camera.ts`, `shaders.ts`, `tileRenderer.ts`, and `snapshot.ts`**
  - Ensure `WebGLTileRenderer` uses `preserveDrawingBuffer: true` (or renders synchronously before snapshot capture) so `exportViewportSnapshot()` always captures crisp rendered pixels, uses `gl.BLEND` with `gl.ONE, gl.ONE` additive blending for fluorescence passes, and enforces channel-aware eviction when multiple channels are active.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run tests/renderer/camera.test.ts tests/renderer/tileRenderer.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit Task 6**
  - Run: `git add src/renderer tests/renderer; git commit -m "feat: implement WebGL2 brightfield and 16-bit multi-channel pyramid renderer, camera, and snapshot compositor"`

---

### Task 7: Pathology UI, High-Plex Channel Controls, Overlays & Full App Wiring *(Stage 3 Integration)*

**Files:**
- Create: `src/state/viewerStore.ts`
- Create: `src/ui/DropLanding.tsx`, `src/ui/TopBar.tsx`, `src/ui/DatasetDrawer.tsx`, `src/ui/ViewportCanvas.tsx`
- Create: `src/ui/InspectorPanel.tsx`, `src/ui/ChannelRow.tsx`, `src/ui/BrightfieldControls.tsx`, `src/ui/MetadataTab.tsx`
- Create: `src/ui/Minimap.tsx`, `src/ui/ScaleBar.tsx`, `src/ui/ZStackBar.tsx`, `src/ui/MeasurementOverlay.tsx`, `src/ui/ShortcutModal.tsx`
- Modify: `src/App.tsx`, `src/main.tsx`, `src/index.css`
- Test: `tests/ui/viewerStore.test.ts`, `tests/ui/inspectorHighPlex.test.tsx`, `tests/ui/measurements.test.ts`

**Interfaces:**
- Consumes: All core modules (`vfs`, `discovery`, `registry`, `tileCache`, `coiBootstrap`), all 6 adapters (`OmeTiffAdapter`, `OmeZarrAdapter`, `OpenSlideWasmAdapter`, `DicomWsiAdapter`, `StandardRasterAdapter`, `createSyntheticDemoSource`), and `src/renderer/*`.
- Produces: Complete wired React application in `src/App.tsx` + pure measurement math helpers (`computePolylineMicrons`, `computePolygonAreaSqMicrons`, `formatScaleBar`) exported from `src/ui/MeasurementOverlay.tsx` and `src/ui/ScaleBar.tsx`.

- [ ] **Step 1: Write failing tests in `tests/ui/viewerStore.test.ts`, `tests/ui/inspectorHighPlex.test.tsx`, and `tests/ui/measurements.test.ts`**
  - `viewerStore.test.ts` & `inspectorHighPlex.test.tsx` (**Review Focus #3**):
    - Opening a mock 60-channel `SlideSource` enables **exactly 6** channels initially (`channels.filter(c => c.visible).length === 6`).
    - Asserts `sampleChannelHistogram` is called **0 times** immediately on slide open, and IS called once only when the user expands a channel or clicks **Auto-Contrast** on that channel.
    - Typing `"CD8"` in the channel search input filters the displayed channel rows to matching biomarkers only; clicking **All Off** sets all channels invisible and **Reset** restores the initial 6 channels.
  - `measurements.test.ts`:
    - `computePolylineMicrons([{x:0,y:0}, {x:400,y:300}], 0.25)` returns `125` µm (`500 px * 0.25 µm/px`).
    - `computePolygonAreaSqMicrons([{x:0,y:0}, {x:100,y:0}, {x:100,y:100}, {x:0,y:100}], 0.5, 0.5)` returns `2500` µm².
    - `formatScaleBar(mppX: 0.25, zoom: 1.0)` returns a clean 1-2-5 stepped bar (`label` in `µm` or `mm` and `widthPx` in `[60, 180]`); with `mppX: undefined`, returns `px` label + `calibrated: false`.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run tests/ui/viewerStore.test.ts tests/ui/inspectorHighPlex.test.tsx tests/ui/measurements.test.ts`
  - Expected: FAIL — modules not found.

- [ ] **Step 3: Implement `viewerStore.ts`, all `src/ui/*` components, and `src/App.tsx`**
  - Dark microscopy theme (`#0B0E14` viewport, `#141923` panels, `#1E2636` borders, crisp monospace readouts for dimensions/MPP/coordinates/measurements).
  - Global drag-and-drop overlay works from both empty landing state and active slide view (`DropLanding.tsx` + global drop handler).
  - `TopBar.tsx`: Slide title, format/engine badge, dimensions, `"Local Only · Offline Ready"` pill (green when SW cached / local, tooltip explaining zero uploads), Open File / Open Folder buttons, Distance Ruler (`D`), Area Polygon (`A`), Snapshot PNG button, Keyboard Shortcuts (`?`).
  - `DatasetDrawer.tsx`: Collapsible left sidebar listing grouped datasets (Xenium runs, Visium runs, slides), active selection highlight, non-fatal warnings, and clear conversion cards for dropped `.czi`/`.isyntax`/`.vsi` files.
  - `InspectorPanel.tsx`: Collapsible right sidebar with **Channels** tab (channel search, All Off / Reset / Auto-Contrast All Visible, initial 6-channel cap notice on >6-channel slides, per-channel toggle, color swatch picker, expandable min/max sliders + gamma + lazy-fetched histogram sparkline, or Brightfield brightness/contrast/gamma/saturation sliders) and **Info** tab (dimensions, pyramid levels, bit depth, MPP + calibration source, searchable properties table, embedded macro/label/thumbnail previews).
  - `ViewportCanvas.tsx`: Pointer pan/drag, wheel cursor-centered zoom, Shift+drag or HUD rotation (`0°`/`90°` snap), pinch-zoom, keyboard shortcuts (`+`/`-`, `0`/`F`, `1`, `R`, `M`, `D`, `A`, `I`, `[`/`]`, `?`), hosting `Minimap.tsx`, `ScaleBar.tsx`, `ZStackBar.tsx`, and `MeasurementOverlay.tsx`.
  - Wire `registerCoiAndPwaServiceWorker()` in `src/main.tsx`.

- [ ] **Step 4: Run full Vitest suite and TypeScript build to verify pass**
  - Run: `npx tsc --noEmit; npx vitest run; npm run build`
  - Expected: PASS (0 TS errors, all unit/UI tests green, production `dist/` built cleanly with un-inlined `dist/assets/openslide/` and `dist/assets/wasm/`).

- [ ] **Step 5: Commit Task 7**
  - Run: `git add src tests/ui; git commit -m "feat: build dark pathology HUD, high-plex channel controls, minimap, scale bar, measurements, and full app wiring"`

---

### Task 8: GitHub Pages CI/CD, Documentation, Opt-In Real-Slide Script & Live Chromium E2E Verification *(Stage 4)*

**Files:**
- Create: `.github/workflows/deploy.yml`, `README.md`, `scripts/test-real-slides.mjs`, `e2e/viewer.spec.ts`

**Interfaces:**
- Consumes: Built `dist/` production bundle and Vite preview server.
- Produces: Reproducible GitHub Pages deployment pipeline, user-facing open-access documentation, and passing Chromium E2E verification proving visual rendering, zero external network calls, and offline reload.

- [ ] **Step 1: Write `.github/workflows/deploy.yml`, `README.md`, `scripts/test-real-slides.mjs`, and `e2e/viewer.spec.ts`**
  - `.github/workflows/deploy.yml`: Runs `npm ci`, `npx tsc --noEmit`, `npx vitest run`, `VITE_BASE_PATH="/${{ github.event.repository.name }}/" npm run build`, asserts `dist/LICENSE.LGPL-2.1` and un-inlined OpenSlide WASM assets exist, and deploys `dist/` via `actions/deploy-pages@v4`.
  - `README.md`: Concise open-access docs covering supported formats table (bioimaging + clinical WSI + whole-folder auto-discovery), verifiable 0-byte privacy architecture, Chrome/Edge vs Firefox/Safari notes, local dev commands, GitHub Pages deploy, and MIT + LGPL-2.1 third-party attribution.
  - `scripts/test-real-slides.mjs`: Opt-in dev/CI smoke test downloading small public `openslide-testdata` / sample OME-TIFF files into `.cache/real-slides/` (gitignored) — never referenced from `src/`.
  - `e2e/viewer.spec.ts`: Playwright Chromium tests against built `vite preview` verifying:
    1. Zero external network requests (`url` origin strictly matches preview server across full session).
    2. Strict CSP meta tag and `crossOriginIsolated === true` (via preview headers / `coi-sw.js`).
    3. Opening **Demo H&E WSI** renders non-blank WebGL2 pixels, shows calibrated `µm` scale bar and `16,384 × 16,384` metadata.
    4. Opening **Demo Xenium 4-Channel Multiplex** renders fluorescence canvas, toggling channels & scrubbing Z-slice changes rendered canvas hash, clicking **Auto-Contrast** populates histogram sparkline.
    5. Activating **Ruler** (`D`) and drawing across canvas displays calibrated `µm` readout; clicking **Snapshot** triggers a local `.png` download.
    6. Programmatically uploading/dropping a generated synthetic `.ome.tif` file via file input opens it locally with zero network uploads.
    7. Enabling browser `offline: true` and reloading renders the cached PWA cleanly.

- [ ] **Step 2: Run full verification suite (Vitest + Production Build + Playwright Chromium E2E)**
  - Run: `npx tsc --noEmit; npx vitest run; npm run build; npx playwright test`
  - Inspect captured E2E screenshots visually with `read_file` to verify crisp layout, non-clipped controls, and rendered H&E + Xenium fluorescence imagery.
  - Expected: All unit tests, production build, LGPL asset presence check, and all Playwright Chromium E2E tests PASS.

- [ ] **Step 3: Commit Task 8**
  - Run: `git add .github README.md scripts e2e .gitignore; git commit -m "chore: add GitHub Pages CI/CD, documentation, opt-in real-slide script, and Playwright E2E suite"`
