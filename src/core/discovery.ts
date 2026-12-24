import { UNSUPPORTED_VENDOR_FORMATS } from './errors';
import type {
  DatasetEntry,
  DatasetKind,
  UnsupportedFileNotice,
  VirtualDirectory,
  VirtualFile,
} from './types';
import { normalizePath } from './vfs';

export interface DiscoveryResult {
  datasets: DatasetEntry[];
  unsupported: UnsupportedFileNotice[];
  warnings: string[];
}

const MAX_METADATA_READ_BYTES = 4 * 1024 * 1024;
const NON_LAZY_ZARR_FILE_WARNING_THRESHOLD = 5000;

const MORPHOLOGY_FOCUS_RE = /^morphology_focus_(\d+)\.ome\.tiff?$/i;
const MORPHOLOGY_TOP_RE = /^morphology\.ome\.tiff?$/i;
const MIRAX_DATA_DAT_RE = /^data.*\.dat$/i;

const SINGLE_SLIDE_EXTENSIONS = new Set([
  '.ome.tif',
  '.ome.tiff',
  '.tif',
  '.tiff',
  '.btf',
  '.qptiff',
  '.svs',
  '.ndpi',
  '.scn',
  '.bif',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);

const VISIUM_FULLRES_EXTENSIONS = new Set([
  '.ome.tif',
  '.ome.tiff',
  '.tif',
  '.tiff',
  '.btf',
]);

const IGNORED_SIDECAR_EXTENSIONS = new Set([
  '.parquet',
  '.h5',
  '.h5ad',
  '.csv',
  '.tsv',
  '.json',
  '.txt',
  '.md',
  '.zarr.zip',
]);

const HAMAMATSU_COMPANION_EXTENSIONS = new Set(['.jpg', '.jpeg', '.opt']);

const textDecoder = new TextDecoder();

function getDirName(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? '' : filePath.slice(0, idx);
}

function getBaseName(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? filePath : filePath.slice(idx + 1);
}

function getLowerExtension(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.ome.tiff')) return '.ome.tiff';
  if (lower.endsWith('.ome.tif')) return '.ome.tif';
  if (lower.endsWith('.zarr.zip')) return '.zarr.zip';
  const dot = lower.lastIndexOf('.');
  return dot === -1 ? '' : lower.slice(dot);
}

function getStem(fileName: string): string {
  const ext = getLowerExtension(fileName);
  return ext ? fileName.slice(0, fileName.length - ext.length) : fileName;
}

function isIgnoredSidecar(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower === '.ds_store') return true;
  return IGNORED_SIDECAR_EXTENSIONS.has(getLowerExtension(lower));
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isWithinDir(filePath: string, dirPath: string): boolean {
  if (!dirPath) return true;
  return filePath.startsWith(`${dirPath}/`);
}

function makeDatasetId(kind: DatasetKind, key: string, seenIds: Set<string>): string {
  const base = `${kind}:${key}`;
  if (!seenIds.has(base)) {
    seenIds.add(base);
    return base;
  }
  let suffix = 2;
  while (seenIds.has(`${base}#${suffix}`)) {
    suffix++;
  }
  const unique = `${base}#${suffix}`;
  seenIds.add(unique);
  return unique;
}

async function readSmallJson(file: VirtualFile): Promise<Record<string, unknown> | null> {
  if (file.size <= 0 || file.size > MAX_METADATA_READ_BYTES) {
    return null;
  }
  try {
    const buf = await file.slice(0, file.size);
    const parsed: unknown = JSON.parse(textDecoder.decode(buf));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function hasMultiscales(json: Record<string, unknown> | null): boolean {
  if (!json) return false;
  if (Array.isArray(json.multiscales)) return true;
  const attrs = json.attributes;
  if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
    const attrsObj = attrs as Record<string, unknown>;
    if (Array.isArray(attrsObj.multiscales)) return true;
    const ome = attrsObj.ome;
    if (ome && typeof ome === 'object' && !Array.isArray(ome)) {
      if (Array.isArray((ome as Record<string, unknown>).multiscales)) return true;
    }
  }
  return false;
}

function toMetaString(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

function extractXeniumMetadata(json: Record<string, unknown> | null): Record<string, string> | undefined {
  if (!json) return undefined;
  const out: Record<string, string> = {};
  const pixelSize = toMetaString(json.pixel_size);
  const runName = toMetaString(json.run_name);
  const panelName = toMetaString(json.panel_name);
  if (pixelSize !== undefined) out.pixelSize = pixelSize;
  if (runName !== undefined) out.run_name = runName;
  if (panelName !== undefined) out.panel_name = panelName;
  return Object.keys(out).length > 0 ? out : undefined;
}

function toPositiveNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

interface VisiumScaleInfo {
  baseMetadata: Record<string, string>;
  fullResMpp?: number;
  hiresScale?: number;
  lowresScale?: number;
}

function extractVisiumMetadata(json: Record<string, unknown> | null): VisiumScaleInfo | undefined {
  if (!json) return undefined;
  const keys = [
    'microns_per_pixel',
    'bin_size_um',
    'tissue_hires_scalef',
    'tissue_lowres_scalef',
    'spot_diameter_fullres',
    'fiducial_diameter_fullres',
  ] as const;
  const baseMetadata: Record<string, string> = {};
  for (const key of keys) {
    const val = toMetaString(json[key]);
    if (val !== undefined) baseMetadata[key] = val;
  }

  const micronsPerPixel = toPositiveNumber(json.microns_per_pixel);
  const binSizeUm = toPositiveNumber(json.bin_size_um);
  const spotDiameterFullres = toPositiveNumber(json.spot_diameter_fullres);
  const hiresScale = toPositiveNumber(json.tissue_hires_scalef);
  const lowresScale = toPositiveNumber(json.tissue_lowres_scalef);

  let fullResMpp: number | undefined;
  if (micronsPerPixel !== undefined) {
    fullResMpp = micronsPerPixel;
  } else if (spotDiameterFullres !== undefined && binSizeUm === undefined) {
    // Standard Visium capture spot diameter is 55 µm.
    fullResMpp = 55 / spotDiameterFullres;
  }

  if (Object.keys(baseMetadata).length === 0 && fullResMpp === undefined) {
    return undefined;
  }
  return { baseMetadata, fullResMpp, hiresScale, lowresScale };
}

interface FocusFileEntry {
  file: VirtualFile;
  index: number;
  width: number;
}

const MAX_LISTED_MISSING_FOCUS = 20;

function formatMissingRange(start: number, end: number, padWidth: number): string {
  const fmt = (n: number) => String(n).padStart(padWidth, '0');
  return start === end ? fmt(start) : `${fmt(start)}–${fmt(end)}`;
}

function sortAndCheckFocusFiles(
  entries: FocusFileEntry[],
  contextLabel: string,
  warnings: string[]
): VirtualFile[] {
  const sorted = [...entries].sort(
    (a, b) => a.index - b.index || compareStrings(a.file.name, b.file.name)
  );
  const padWidth = Math.max(4, ...sorted.map((e) => e.width));
  const missingParts: string[] = [];
  let missingCount = 0;

  const pushGap = (gapStart: number, gapEnd: number) => {
    if (gapEnd < gapStart) return;
    const size = gapEnd - gapStart + 1;
    missingCount += size;
    if (missingParts.length >= MAX_LISTED_MISSING_FOCUS) return;

    if (size <= 4 && missingParts.length + size <= MAX_LISTED_MISSING_FOCUS) {
      for (let i = gapStart; i <= gapEnd; i++) {
        missingParts.push(String(i).padStart(padWidth, '0'));
      }
    } else {
      missingParts.push(formatMissingRange(gapStart, gapEnd, padWidth));
    }
  };

  const minIdx = sorted[0].index;
  if (minIdx > 0) {
    pushGap(0, minIdx - 1);
  }

  for (let k = 0; k < sorted.length - 1; k++) {
    const cur = sorted[k].index;
    const next = sorted[k + 1].index;
    if (next > cur + 1) {
      pushGap(cur + 1, next - 1);
    }
  }

  if (missingCount > 0) {
    const suffix =
      missingCount > missingParts.length && missingParts.length >= MAX_LISTED_MISSING_FOCUS
        ? `, … (${missingCount.toLocaleString('en-US')} total missing)`
        : '';
    const leadingNote = minIdx > 0 ? ' (missing leading 0000)' : '';
    warnings.push(
      `morphology_focus/ in "${contextLabel}" is missing focus index(es)${leadingNote}: ${missingParts.join(', ')}${suffix}. Proceeding with ${sorted.length} present file(s) in sorted order.`
    );
  }

  return sorted.map((e) => e.file);
}

function createScopedVirtualDirectory(
  name: string,
  rootPath: string,
  files: VirtualFile[]
): VirtualDirectory {
  const normRoot = normalizePath(rootPath);
  const index = new Map<string, VirtualFile>();
  for (const file of files) {
    index.set(normalizePath(file.path), file);
  }

  return {
    name,
    path: normRoot,
    isLazyHandle: false,
    async listFiles(): Promise<VirtualFile[]> {
      return [...files];
    },
    async getFileByRelativePath(relPath: string): Promise<VirtualFile | undefined> {
      const normalized = normalizePath(relPath);
      if (!normalized) return undefined;

      if (normRoot) {
        const joined = index.get(`${normRoot}/${normalized}`);
        if (joined) return joined;
      }

      return index.get(normalized);
    },
  };
}

/**
 * Inspects a lazy `VirtualDirectory` handle using ONLY direct metadata lookups
 * (never calling `listFiles()`). Returns true when the handle is an OME-Zarr / NGFF root.
 */
async function isLazyOmeZarrDirectory(dir: VirtualDirectory): Promise<boolean> {
  const zattrs = await dir.getFileByRelativePath('.zattrs');
  if (zattrs && hasMultiscales(await readSmallJson(zattrs))) {
    return true;
  }

  const zarrJson = await dir.getFileByRelativePath('zarr.json');
  if (zarrJson && hasMultiscales(await readSmallJson(zarrJson))) {
    return true;
  }

  const omeXml = await dir.getFileByRelativePath('OME/METADATA.ome.xml');
  if (omeXml) {
    const level0Attrs = await dir.getFileByRelativePath('0/.zattrs');
    if (level0Attrs) return true;
    const level0Json = await dir.getFileByRelativePath('0/zarr.json');
    if (level0Json) return true;
  }

  return false;
}

export async function discoverDatasets(input: {
  files: VirtualFile[];
  directories: VirtualDirectory[];
}): Promise<DiscoveryResult> {
  const datasets: DatasetEntry[] = [];
  const unsupported: UnsupportedFileNotice[] = [];
  const warnings: string[] = [];
  const seenIds = new Set<string>();

  const fileByPath = new Map<string, VirtualFile>();
  const dirByPath = new Map<string, VirtualDirectory>();

  const addFile = (file: VirtualFile) => {
    const norm = normalizePath(file.path) || file.name;
    if (!fileByPath.has(norm)) {
      fileByPath.set(
        norm,
        norm === file.path
          ? file
          : {
              name: file.name,
              path: norm,
              size: file.size,
              slice: (start, end) => file.slice(start, end),
              getFile: () => file.getFile(),
            }
      );
    }
  };

  for (const file of input.files) {
    addFile(file);
  }

  // 1. Check lazy directory handles for OME-Zarr WITHOUT calling listFiles().
  for (const dir of input.directories) {
    const normDirPath = normalizePath(dir.path);
    if (dir.isLazyHandle) {
      if (await isLazyOmeZarrDirectory(dir)) {
        datasets.push({
          id: makeDatasetId('ome-zarr', normDirPath || dir.name, seenIds),
          label: dir.name,
          kind: 'ome-zarr',
          primaryFile: undefined,
          files: [],
          directory: dir,
          priority: 95,
        });
        continue;
      }
    } else {
      dirByPath.set(normDirPath, dir);
    }

    const listed = await dir.listFiles();
    for (const file of listed) {
      addFile(file);
    }
  }

  const allFiles = Array.from(fileByPath.values()).sort((a, b) => compareStrings(a.path, b.path));
  const consumed = new Set<string>();

  const filesByDir = new Map<string, VirtualFile[]>();
  const allDirs = new Set<string>();
  for (const file of allFiles) {
    const dir = getDirName(file.path);
    allDirs.add(dir);
    const list = filesByDir.get(dir);
    if (list) {
      list.push(file);
    } else {
      filesByDir.set(dir, [file]);
    }
    // Register ancestor directories so parent-level checks (e.g. Xenium/Visium/OME-Zarr) see them.
    let parent = dir;
    while (parent.includes('/')) {
      parent = getDirName(parent);
      allDirs.add(parent);
    }
    allDirs.add('');
  }

  const sortedDirs = Array.from(allDirs).sort(
    (a, b) => a.length - b.length || compareStrings(a, b)
  );

  // 2. Non-lazy OME-Zarr / NGFF folders (outermost root wins).
  const zarrRoots: string[] = [];
  for (const dirPath of sortedDirs) {
    if (zarrRoots.some((root) => root && isWithinDir(dirPath, root))) {
      continue;
    }
    const prefix = dirPath ? `${dirPath}/` : '';
    const zattrs = fileByPath.get(`${prefix}.zattrs`);
    const zarrJson = fileByPath.get(`${prefix}zarr.json`);
    const omeXml = fileByPath.get(`${prefix}OME/METADATA.ome.xml`);
    const hasBioformatsLayout =
      Boolean(omeXml) &&
      (fileByPath.has(`${prefix}0/.zattrs`) || fileByPath.has(`${prefix}0/zarr.json`));

    const isZarr =
      (zattrs ? hasMultiscales(await readSmallJson(zattrs)) : false) ||
      (zarrJson ? hasMultiscales(await readSmallJson(zarrJson)) : false) ||
      hasBioformatsLayout;

    if (!isZarr) continue;

    if (dirPath === '' && zarrRoots.length > 0) continue;

    const matchedDir = dirByPath.get(dirPath);
    const groupFiles = allFiles.filter(
      (f) => !consumed.has(f.path) && (dirPath === '' ? true : isWithinDir(f.path, dirPath))
    );
    if (groupFiles.length === 0) continue;

    zarrRoots.push(dirPath);
    for (const f of groupFiles) {
      consumed.add(f.path);
    }

    const label = getBaseName(dirPath) || matchedDir?.name || 'OME-Zarr';
    if (groupFiles.length > NON_LAZY_ZARR_FILE_WARNING_THRESHOLD) {
      warnings.push(
        `OME-Zarr folder "${label}" contains ${groupFiles.length.toLocaleString('en-US')} files. Non-lazy FileList drops over 5,000 files may be slow or incomplete in Firefox/Safari.`
      );
    }

    datasets.push({
      id: makeDatasetId('ome-zarr', dirPath || label, seenIds),
      label,
      kind: 'ome-zarr',
      files: groupFiles,
      directory: matchedDir ?? createScopedVirtualDirectory(label, dirPath, groupFiles),
      priority: 95,
    });
  }

  // 3. Xenium Run Folders (`experiment.xenium` OR `morphology.ome.tif` + `morphology_focus/`).
  const xeniumRoots: string[] = [];
  for (const dirPath of sortedDirs) {
    if (xeniumRoots.some((root) => root && isWithinDir(dirPath, root))) {
      continue;
    }
    const directFiles = (filesByDir.get(dirPath) ?? []).filter((f) => !consumed.has(f.path));
    const expFile = directFiles.find((f) => f.name.toLowerCase() === 'experiment.xenium');
    const morphologyTopFiles = directFiles.filter((f) => MORPHOLOGY_TOP_RE.test(f.name));

    const focusDirPath = dirPath ? `${dirPath}/morphology_focus` : 'morphology_focus';
    const focusEntries: FocusFileEntry[] = [];
    for (const f of filesByDir.get(focusDirPath) ?? []) {
      if (consumed.has(f.path)) continue;
      const m = MORPHOLOGY_FOCUS_RE.exec(f.name);
      if (m) {
        focusEntries.push({ file: f, index: parseInt(m[1], 10), width: m[1].length });
      }
    }

    const isXenium = Boolean(expFile) || (morphologyTopFiles.length > 0 && focusEntries.length > 0);
    if (!isXenium) continue;

    xeniumRoots.push(dirPath);
    const extraMetadata = expFile ? extractXeniumMetadata(await readSmallJson(expFile)) : undefined;
    if (expFile) {
      consumed.add(expFile.path);
    }

    const group =
      extraMetadata?.run_name || getBaseName(dirPath) || 'Xenium Run';

    if (focusEntries.length > 0) {
      const sortedFocus = sortAndCheckFocusFiles(focusEntries, group, warnings);
      for (const f of sortedFocus) {
        consumed.add(f.path);
      }
      datasets.push({
        id: makeDatasetId('xenium-morphology-focus', focusDirPath, seenIds),
        label: `${group} — morphology_focus`,
        kind: 'xenium-morphology-focus',
        group,
        primaryFile: sortedFocus[0],
        files: sortedFocus,
        extraMetadata: extraMetadata ? { ...extraMetadata } : undefined,
        priority: 100,
      });
    }

    for (const morphFile of morphologyTopFiles) {
      consumed.add(morphFile.path);
      datasets.push({
        id: makeDatasetId('xenium-run', morphFile.path, seenIds),
        label: morphFile.name,
        kind: 'xenium-run',
        group,
        primaryFile: morphFile,
        files: [morphFile],
        extraMetadata: extraMetadata ? { ...extraMetadata } : undefined,
        priority: 90,
      });
    }

    // Accompanying slides directly in the Xenium run folder so nested Visium,
    // Hamamatsu, or QC-plot images are not stolen before their own discovery steps.
    for (const f of directFiles) {
      if (consumed.has(f.path)) continue;

      const ext = getLowerExtension(f.name);
      if (SINGLE_SLIDE_EXTENSIONS.has(ext)) {
        consumed.add(f.path);
        datasets.push({
          id: makeDatasetId('single-slide', f.path, seenIds),
          label: f.name,
          kind: 'single-slide',
          group,
          primaryFile: f,
          files: [f],
          priority: 75,
        });
      }
    }
  }

  // 4. Standalone `morphology_focus/` folders (2+ files even without experiment.xenium).
  for (const [dirPath, dirFiles] of filesByDir.entries()) {
    const focusEntries: FocusFileEntry[] = [];
    for (const f of dirFiles) {
      if (consumed.has(f.path)) continue;
      const m = MORPHOLOGY_FOCUS_RE.exec(f.name);
      if (m) {
        focusEntries.push({ file: f, index: parseInt(m[1], 10), width: m[1].length });
      }
    }
    if (focusEntries.length < 2) continue;

    const label = getBaseName(dirPath) || 'morphology_focus';
    const sortedFocus = sortAndCheckFocusFiles(focusEntries, label, warnings);
    for (const f of sortedFocus) {
      consumed.add(f.path);
    }

    datasets.push({
      id: makeDatasetId('xenium-morphology-focus', dirPath || label, seenIds),
      label,
      kind: 'xenium-morphology-focus',
      group: getBaseName(dirPath) || undefined,
      primaryFile: sortedFocus[0],
      files: sortedFocus,
      priority: 100,
    });
  }

  // 5. Visium / Visium HD folders (`spatial/scalefactors_json.json` or `tissue_hires_image.png`).
  const visiumRuns = new Map<string, { rootDir: string; spatialDir: string; scaleFile?: VirtualFile }>();
  for (const [dirPath, dirFiles] of filesByDir.entries()) {
    const unconsumed = dirFiles.filter((f) => !consumed.has(f.path));
    const scaleFile = unconsumed.find((f) => f.name.toLowerCase() === 'scalefactors_json.json');
    const hiresFile = unconsumed.find((f) => f.name.toLowerCase() === 'tissue_hires_image.png');
    if (!scaleFile && !hiresFile) continue;

    const isSpatialSubdir = getBaseName(dirPath).toLowerCase() === 'spatial';
    const rootDir = isSpatialSubdir ? getDirName(dirPath) : dirPath;
    const existing = visiumRuns.get(rootDir);
    if (!existing || (!existing.scaleFile && scaleFile)) {
      visiumRuns.set(rootDir, {
        rootDir,
        spatialDir: dirPath,
        scaleFile: scaleFile ?? existing?.scaleFile,
      });
    }
  }

  for (const run of visiumRuns.values()) {
    const scaleInfo = run.scaleFile
      ? extractVisiumMetadata(await readSmallJson(run.scaleFile))
      : undefined;
    const group = getBaseName(run.rootDir) || 'Visium Run';

    const candidateDirs =
      run.rootDir === run.spatialDir ? [run.rootDir] : [run.rootDir, run.spatialDir];

    for (const candidateDir of candidateDirs) {
      for (const f of filesByDir.get(candidateDir) ?? []) {
        if (consumed.has(f.path)) continue;
        const lower = f.name.toLowerCase();
        const ext = getLowerExtension(lower);

        let priority: number | undefined;
        let entryMpp: number | undefined;
        if (lower === 'tissue_hires_image.png') {
          priority = 70;
          if (scaleInfo?.fullResMpp !== undefined && scaleInfo.hiresScale !== undefined) {
            entryMpp = scaleInfo.fullResMpp / scaleInfo.hiresScale;
          }
        } else if (lower === 'tissue_lowres_image.png') {
          priority = 60;
          if (scaleInfo?.fullResMpp !== undefined && scaleInfo.lowresScale !== undefined) {
            entryMpp = scaleInfo.fullResMpp / scaleInfo.lowresScale;
          }
        } else if (VISIUM_FULLRES_EXTENSIONS.has(ext)) {
          priority = 85;
          entryMpp = scaleInfo?.fullResMpp;
        }

        if (priority !== undefined) {
          let extraMetadata: Record<string, string> | undefined;
          if (scaleInfo) {
            extraMetadata = { ...scaleInfo.baseMetadata };
            if (entryMpp !== undefined && Number.isFinite(entryMpp) && entryMpp > 0) {
              extraMetadata.mppX = String(entryMpp);
              extraMetadata.mppY = String(entryMpp);
              extraMetadata.calibrationSource = 'Visium scalefactors';
            }
          }
          consumed.add(f.path);
          datasets.push({
            id: makeDatasetId('visium-run', f.path, seenIds),
            label: f.name,
            kind: 'visium-run',
            group,
            primaryFile: f,
            files: [f],
            extraMetadata,
            priority,
          });
        }
      }
    }
  }

  // 6. MIRAX pairs (`.mrxs` + matching sibling folder containing `Slidedat.ini` / `Data*.dat`).
  for (const file of allFiles) {
    if (consumed.has(file.path)) continue;
    if (getLowerExtension(file.name) !== '.mrxs') continue;

    const dirPath = getDirName(file.path);
    const stemLower = getStem(file.name).toLowerCase();
    const expectedPrefixLower = (dirPath ? `${dirPath}/${stemLower}` : stemLower) + '/';

    const companionFiles = allFiles.filter(
      (f) =>
        !consumed.has(f.path) &&
        f.path !== file.path &&
        f.path.toLowerCase().startsWith(expectedPrefixLower)
    );
    const hasMiraxMarker = companionFiles.some((f) => {
      const lower = f.name.toLowerCase();
      return lower === 'slidedat.ini' || MIRAX_DATA_DAT_RE.test(lower);
    });

    if (companionFiles.length > 0 && hasMiraxMarker) {
      consumed.add(file.path);
      for (const comp of companionFiles) {
        consumed.add(comp.path);
      }
      datasets.push({
        id: makeDatasetId('mirax', file.path, seenIds),
        label: file.name,
        kind: 'mirax',
        primaryFile: file,
        files: [file, ...companionFiles],
        priority: 80,
      });
    } else {
      warnings.push(
        `MIRAX file "${file.path}" is missing its companion folder containing Slidedat.ini / Data*.dat.`
      );
      consumed.add(file.path);
      datasets.push({
        id: makeDatasetId('mirax', file.path, seenIds),
        label: file.name,
        kind: 'mirax',
        primaryFile: file,
        files: [file],
        priority: 80,
      });
    }
  }

  // 7. Hamamatsu VMS/VMU (`.vms` / `.vmu` + companion `.jpg`/`.opt` files in same directory).
  for (const [, dirFiles] of filesByDir.entries()) {
    const vmsFiles = dirFiles.filter((f) => {
      if (consumed.has(f.path)) return false;
      const ext = getLowerExtension(f.name);
      return ext === '.vms' || ext === '.vmu';
    });
    if (vmsFiles.length === 0) continue;

    for (const vmsFile of vmsFiles) {
      const stemLower = getStem(vmsFile.name).toLowerCase();
      const companions = dirFiles.filter((f) => {
        if (consumed.has(f.path) || f.path === vmsFile.path) return false;
        const ext = getLowerExtension(f.name);
        if (!HAMAMATSU_COMPANION_EXTENSIONS.has(ext)) return false;
        if (vmsFiles.length === 1) return true;
        return f.name.toLowerCase().startsWith(stemLower);
      });

      consumed.add(vmsFile.path);
      for (const comp of companions) {
        consumed.add(comp.path);
      }

      datasets.push({
        id: makeDatasetId('hamamatsu-vms', vmsFile.path, seenIds),
        label: vmsFile.name,
        kind: 'hamamatsu-vms',
        primaryFile: vmsFile,
        files: [vmsFile, ...companions],
        priority: 80,
      });
    }
  }

  // 8. DICOM WSI folders (1+ `.dcm` files in same directory).
  for (const [dirPath, dirFiles] of filesByDir.entries()) {
    const dcmFiles = dirFiles.filter(
      (f) => !consumed.has(f.path) && getLowerExtension(f.name) === '.dcm'
    );
    if (dcmFiles.length === 0) continue;

    for (const f of dcmFiles) {
      consumed.add(f.path);
    }
    const label = getBaseName(dirPath) || dcmFiles[0].name;
    datasets.push({
      id: makeDatasetId('dicom-wsi', dirPath || dcmFiles[0].path, seenIds),
      label,
      kind: 'dicom-wsi',
      primaryFile: dcmFiles[0],
      files: dcmFiles,
      priority: 75,
    });
  }

  // 9. Remaining files: unsupported vendor formats, single supported slides, or silent sidecars.
  for (const file of allFiles) {
    if (consumed.has(file.path)) continue;
    const ext = getLowerExtension(file.name);

    const unsupportedInfo = UNSUPPORTED_VENDOR_FORMATS[ext];
    if (unsupportedInfo) {
      unsupported.push({
        path: file.path,
        extension: ext,
        formatName: unsupportedInfo.formatName,
        reason: `${unsupportedInfo.formatName} (${ext}) cannot be decoded directly in the browser.`,
        conversionHint: unsupportedInfo.conversionHint,
      });
      continue;
    }

    if (SINGLE_SLIDE_EXTENSIONS.has(ext)) {
      datasets.push({
        id: makeDatasetId('single-slide', file.path, seenIds),
        label: file.name,
        kind: 'single-slide',
        primaryFile: file,
        files: [file],
        priority: 50,
      });
      continue;
    }

    if (isIgnoredSidecar(file.name)) {
      continue;
    }
  }

  datasets.sort(
    (a, b) =>
      b.priority - a.priority ||
      compareStrings(a.group ?? '', b.group ?? '') ||
      compareStrings(a.label, b.label) ||
      compareStrings(a.id, b.id)
  );
  unsupported.sort((a, b) => compareStrings(a.path, b.path));

  return { datasets, unsupported, warnings };
}
