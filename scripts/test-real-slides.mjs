#!/usr/bin/env node
/**
 * Opt-in dev/CI smoke test for real public whole-slide reference images.
 * Strictly never imported or referenced by src/.
 *
 * Usage:
 *   node scripts/test-real-slides.mjs --dry-run
 *   node scripts/test-real-slides.mjs [--all] [--cache-dir .cache/real-slides]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const INCLUDE_LARGE = args.includes('--all');

function readArgValue(flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

const CACHE_DIR = path.resolve(
  REPO_ROOT,
  readArgValue('--cache-dir') ?? path.join('.cache', 'real-slides')
);

const REAL_SLIDE_FIXTURES = [
  {
    id: 'cmu-1-small-region-svs',
    filename: 'CMU-1-Small-Region.svs',
    url: 'https://openslide.cs.cmu.edu/download/openslide-testdata/Aperio/CMU-1-Small-Region.svs',
    format: 'Aperio SVS (TIFF)',
    approxSize: '~1.9 MB',
    defaultEnabled: true,
    expectedMagic: 'tiff',
  },
  {
    id: 'os-2-ndpi',
    filename: 'OS-2.ndpi',
    url: 'https://openslide.cs.cmu.edu/download/openslide-testdata/Hamamatsu/OS-2.ndpi',
    format: 'Hamamatsu NDPI (TIFF)',
    approxSize: '~213 MB',
    defaultEnabled: false,
    expectedMagic: 'tiff',
  },
];

function isTiffMagic(buf) {
  if (buf.length < 4) return false;
  const [b0, b1, b2, b3] = buf;
  return (
    (b0 === 0x49 && b1 === 0x49 && b2 === 0x2a && b3 === 0x00) || // II*\0
    (b0 === 0x4d && b1 === 0x4d && b2 === 0x00 && b3 === 0x2a) || // MM\0*
    (b0 === 0x49 && b1 === 0x49 && b2 === 0x2b && b3 === 0x00) || // II+\0 BigTIFF
    (b0 === 0x4d && b1 === 0x4d && b2 === 0x00 && b3 === 0x2b) // MM\0+ BigTIFF
  );
}

function createDiskVirtualFile(filePath) {
  const stats = fs.statSync(filePath);
  const name = path.basename(filePath);
  return {
    name,
    path: name,
    size: stats.size,
    async slice(start, end) {
      const clampedStart = Math.max(0, start);
      const clampedEnd = Math.min(stats.size, end);
      const length = Math.max(0, clampedEnd - clampedStart);
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(length);
        fs.readSync(fd, buf, 0, length, clampedStart);
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      } finally {
        fs.closeSync(fd);
      }
    },
    async getFile() {
      // Lazy File wrapper backed by slice reading on demand.
      const data = fs.readFileSync(filePath);
      return new File([data], name);
    },
  };
}

async function loadSlideDropModules() {
  const { createServer } = await import('vite');
  const vite = await createServer({
    root: REPO_ROOT,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  try {
    const discoveryMod = await vite.ssrLoadModule('/src/core/discovery.ts');
    const omeTiffMod = await vite.ssrLoadModule('/src/adapters/ome-tiff/OmeTiffSlideSource.ts');
    const openSlideMod = await vite.ssrLoadModule(
      '/src/adapters/openslide/OpenSlideWasmSlideSource.ts'
    );
    return {
      vite,
      discoverDatasets: discoveryMod.discoverDatasets,
      OmeTiffAdapter: omeTiffMod.OmeTiffAdapter,
      createOpenSlideWasmAdapter: openSlideMod.createOpenSlideWasmAdapter,
    };
  } catch (err) {
    await vite.close();
    throw err;
  }
}

async function downloadToCache(fixture, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const res = await fetch(fixture.url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} while downloading ${fixture.url}`);
  }
  const arrayBuf = await res.arrayBuffer();
  const tmpPath = `${destPath}.tmp`;
  fs.writeFileSync(tmpPath, Buffer.from(arrayBuf));
  fs.renameSync(tmpPath, destPath);
}

async function main() {
  const selected = REAL_SLIDE_FIXTURES.filter((f) => INCLUDE_LARGE || f.defaultEnabled);

  console.log('SlideDrop real-slide smoke test');
  console.log(`  Cache directory: ${CACHE_DIR}`);
  console.log(`  Mode: ${DRY_RUN ? 'dry-run (offline, zero network)' : 'online download + verify'}`);
  console.log(`  Selected fixtures (${selected.length}/${REAL_SLIDE_FIXTURES.length}):`);
  for (const fixture of REAL_SLIDE_FIXTURES) {
    const active = selected.includes(fixture);
    const cached = fs.existsSync(path.join(CACHE_DIR, fixture.filename));
    console.log(
      `    - [${active ? 'x' : ' '}] ${fixture.filename} (${fixture.format}, ${fixture.approxSize}) ${cached ? '[cached]' : '[not cached]'}`
    );
    console.log(`      ${fixture.url}`);
  }

  // Verify SlideDrop discovery & adapter routing modules load cleanly offline.
  const { vite, discoverDatasets, OmeTiffAdapter, createOpenSlideWasmAdapter } =
    await loadSlideDropModules();
  const openSlideAdapter = createOpenSlideWasmAdapter(undefined, () => true);
  const isOpenSlideExclusive = (name) =>
    ['.ndpi', '.scn', '.bif', '.mrxs', '.vms', '.vmu'].some((ext) =>
      name.toLowerCase().endsWith(ext)
    );
  try {
    if (DRY_RUN) {
      const mockFiles = REAL_SLIDE_FIXTURES.map((f) => ({
        name: f.filename,
        path: f.filename,
        size: 1024,
        slice: async () => new Uint8Array([0x49, 0x49, 0x2a, 0x00]).buffer,
        getFile: async () => new File([new Uint8Array([0x49, 0x49, 0x2a, 0x00])], f.filename),
      }));
      const discovered = await discoverDatasets({ files: mockFiles, directories: [] });
      if (discovered.datasets.length !== REAL_SLIDE_FIXTURES.length) {
        throw new Error(
          `Expected ${REAL_SLIDE_FIXTURES.length} discovered datasets in dry-run, got ${discovered.datasets.length}`
        );
      }
      for (const dataset of discovered.datasets) {
        if (isOpenSlideExclusive(dataset.label)) {
          if (await OmeTiffAdapter.canOpen(dataset)) {
            throw new Error(
              `OmeTiffAdapter.canOpen must return false for OpenSlide-exclusive fixture ${dataset.label}`
            );
          }
          if (!(await openSlideAdapter.canOpen(dataset))) {
            throw new Error(
              `OpenSlideWasmAdapter.canOpen returned false for ${dataset.label} (COI simulated)`
            );
          }
        } else {
          if (!(await OmeTiffAdapter.canOpen(dataset))) {
            throw new Error(`OmeTiffAdapter.canOpen returned false for ${dataset.label}`);
          }
        }
      }
      console.log(
        `DRY-RUN OK: verified ${REAL_SLIDE_FIXTURES.length} fixture configs, discoverDatasets (${discovered.datasets.length} datasets), OmeTiffAdapter routing, and OpenSlideWasmAdapter routing without network access.`
      );
      return;
    }

    for (const fixture of selected) {
      const filePath = path.join(CACHE_DIR, fixture.filename);
      if (!fs.existsSync(filePath)) {
        console.log(`Downloading ${fixture.filename} (${fixture.approxSize})...`);
        await downloadToCache(fixture, filePath);
      } else {
        console.log(`Using cached ${fixture.filename}`);
      }

      const fd = fs.openSync(filePath, 'r');
      const header = Buffer.allocUnsafe(8);
      try {
        fs.readSync(fd, header, 0, 8, 0);
      } finally {
        fs.closeSync(fd);
      }

      if (fixture.expectedMagic === 'tiff' && !isTiffMagic(header)) {
        throw new Error(
          `Invalid TIFF magic bytes for ${fixture.filename}: ${header.subarray(0, 4).toString('hex')}`
        );
      }
      console.log(`  Magic OK (${header.subarray(0, 4).toString('hex')})`);

      const vfile = createDiskVirtualFile(filePath);
      const discovered = await discoverDatasets({ files: [vfile], directories: [] });
      if (discovered.datasets.length === 0) {
        throw new Error(`discoverDatasets found no dataset for ${fixture.filename}`);
      }
      const dataset = discovered.datasets[0];
      if (isOpenSlideExclusive(fixture.filename)) {
        if (await OmeTiffAdapter.canOpen(dataset)) {
          throw new Error(
            `OmeTiffAdapter.canOpen must return false for OpenSlide-exclusive ${fixture.filename}`
          );
        }
        if (!(await openSlideAdapter.canOpen(dataset))) {
          throw new Error(
            `OpenSlideWasmAdapter.canOpen returned false for ${fixture.filename} (COI simulated)`
          );
        }
      } else {
        const canOpen = await OmeTiffAdapter.canOpen(dataset);
        if (!canOpen) {
          throw new Error(`OmeTiffAdapter.canOpen returned false for ${fixture.filename}`);
        }
      }

      // Attempt header parsing via OmeTiffAdapter when supported (SVS/OME-TIFF).
      if (fixture.filename.toLowerCase().endsWith('.svs')) {
        const source = await OmeTiffAdapter.open(dataset);
        try {
          console.log(
            `  Parsed ${source.metadata.formatLabel}: ${source.metadata.width}x${source.metadata.height}, ${source.metadata.levels.length} levels, mppX=${source.metadata.mppX ?? 'n/a'}`
          );
        } finally {
          await source.close();
        }
      } else {
        console.log(
          `  Discovery + magic verified for ${fixture.filename} (full NDPI pyramid decoding runs via OpenSlide-WASM in browser).`
        );
      }
    }
    console.log('Real-slide smoke test PASSED.');
  } finally {
    await vite.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
