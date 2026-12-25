import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const BRIDGE_PORT = 8766;
const BRIDGE_ORIGIN = `http://127.0.0.1:${BRIDGE_PORT}`;
const E2E_TOKEN = 'slidedrop-e2e-bridge-token-0123456789abcdef';
const KASPERSKY_ORIGIN = 'http://gc.kis.v2.scr.kaspersky-labs.com';
const DIST_DIR = path.resolve('dist');
const BRIDGE_SRC_DIR = path.resolve('bridge', 'src');
const SCREENSHOT_DIR = path.resolve(
  '.superpowers',
  'sdd',
  'slidedrop-phase2',
  'e2e-screenshots'
);

mkdirSync(SCREENSHOT_DIR, { recursive: true });

interface CanvasStats {
  dataUrl: string;
  nonEmptyRatio: number;
  nonBlackRatio: number;
  variance: number;
}

function resolvePythonExecutable(): string {
  const candidates =
    process.platform === 'win32'
      ? [
          path.resolve('bridge', '.venv', 'Scripts', 'python.exe'),
          'python',
        ]
      : [
          path.resolve('bridge', '.venv', 'bin', 'python'),
          'python3',
          'python',
        ];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate) || existsSync(candidate)) {
      return candidate;
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

async function waitForBridgeHealth(
  origin: string,
  token: string,
  proc: ChildProcess,
  getLogs: () => string,
  timeoutMs = 35_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Python bridge exited prematurely with code ${proc.exitCode}.\n${getLogs()}`
      );
    }
    try {
      const res = await fetch(`${origin}/api/health`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const body = (await res.json()) as { status?: string };
        if (body.status === 'ok') {
          return;
        }
        lastError = new Error(`Unexpected health payload: ${JSON.stringify(body)}`);
      } else {
        lastError = new Error(`HTTP ${res.status}`);
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(
    `Timed out waiting for Python bridge health at ${origin}: ${String(lastError)}\n${getLogs()}`
  );
}

async function sampleCanvas(page: Page, selector: string): Promise<CanvasStats> {
  return await page.evaluate((sel) => {
    const canvas = document.querySelector<HTMLCanvasElement>(sel);
    if (!canvas) {
      throw new Error(`Missing canvas: ${sel}`);
    }
    const w = Math.max(1, canvas.width);
    const h = Math.max(1, canvas.height);
    const sampleW = Math.min(256, w);
    const sampleH = Math.min(256, h);
    const tmp = document.createElement('canvas');
    tmp.width = sampleW;
    tmp.height = sampleH;
    const ctx = tmp.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to acquire 2D sampling context');
    }
    ctx.drawImage(canvas, 0, 0, sampleW, sampleH);
    const pixels = ctx.getImageData(0, 0, sampleW, sampleH).data;
    const total = sampleW * sampleH;
    let nonEmpty = 0;
    let nonBlack = 0;
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      const a = pixels[i + 3];
      if (a > 10 && (r > 0 || g > 0 || b > 0)) {
        nonEmpty += 1;
      }
      if (r > 18 || g > 20 || b > 28) {
        nonBlack += 1;
      }
      const lum = (r + g + b) / 3;
      sum += lum;
      sumSq += lum * lum;
    }
    const mean = sum / total;
    const variance = Math.max(0, sumSq / total - mean * mean);
    return {
      dataUrl: canvas.toDataURL('image/png'),
      nonEmptyRatio: nonEmpty / total,
      nonBlackRatio: nonBlack / total,
      variance,
    };
  }, selector);
}

async function waitForNonBlankCanvas(
  page: Page,
  selector: string,
  opts: { minNonBlackRatio?: number; minNonEmptyRatio?: number; minVariance?: number; timeout?: number } = {}
): Promise<CanvasStats> {
  const {
    minNonBlackRatio = 0,
    minNonEmptyRatio = 0,
    minVariance = 0,
    timeout = 20_000,
  } = opts;
  await expect
    .poll(
      async () => {
        const stats = await sampleCanvas(page, selector);
        return (
          stats.nonBlackRatio >= minNonBlackRatio &&
          stats.nonEmptyRatio >= minNonEmptyRatio &&
          stats.variance >= minVariance
        );
      },
      { timeout, message: `Timed out waiting for non-blank canvas ${selector}` }
    )
    .toBe(true);
  return await sampleCanvas(page, selector);
}

function parseLeadingCount(text: string): number {
  const match = text.match(/([\d,]+)\s*\/\s*[\d,]+\s+transcripts/i);
  if (!match) {
    const fallback = text.match(/([\d,]+)\s+transcripts/i);
    return fallback ? Number.parseInt(fallback[1].replace(/,/g, ''), 10) : -1;
  }
  return Number.parseInt(match[1].replace(/,/g, ''), 10);
}

async function getCachedApiUrls(page: Page): Promise<string[]> {
  return await page.evaluate(async () => {
    const apiCached: string[] = [];
    const cacheNames = await caches.keys();
    for (const name of cacheNames) {
      const cache = await caches.open(name);
      const keys = await cache.keys();
      for (const req of keys) {
        const pathname = new URL(req.url).pathname;
        if (/\/api(\/|$)/.test(pathname)) {
          apiCached.push(req.url);
        }
      }
    }
    return apiCached;
  });
}

test.describe('SlideDrop Phase 2 live Python bridge E2E', () => {
  test.describe.configure({ mode: 'serial' });

  let bridgeProc: ChildProcess | null = null;
  let demoDir: string | null = null;
  let bridgeLogs = '';
  let context: BrowserContext;
  let page: Page;

  const externalRequests: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  function resetGuards() {
    externalRequests.length = 0;
    consoleErrors.length = 0;
    pageErrors.length = 0;
  }

  function assertGuardsClean() {
    expect(externalRequests, `Unexpected external requests: ${externalRequests.join(', ')}`).toEqual([]);
    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join(' | ')}`).toEqual([]);
    expect(pageErrors, `Unexpected page errors: ${pageErrors.join(' | ')}`).toEqual([]);
  }

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(60_000);

    if (!existsSync(path.join(DIST_DIR, 'index.html'))) {
      throw new Error(
        `Missing built frontend at ${DIST_DIR}. Run "vite build" before running bridge E2E tests.`
      );
    }

    demoDir = mkdtempSync(path.join(os.tmpdir(), 'slidedrop-bridge-e2e-'));
    const pythonExe = resolvePythonExecutable();
    const existingPyPath = process.env.PYTHONPATH;
    const pythonPath = existingPyPath
      ? `${BRIDGE_SRC_DIR}${path.delimiter}${existingPyPath}`
      : BRIDGE_SRC_DIR;

    bridgeProc = spawn(
      pythonExe,
      [
        '-m',
        'slidedrop_bridge.cli',
        'serve',
        '--demo',
        '--demo-dir',
        demoDir,
        '--serve-ui',
        '--ui-dir',
        DIST_DIR,
        '--port',
        String(BRIDGE_PORT),
        '--token',
        E2E_TOKEN,
      ],
      {
        env: {
          ...process.env,
          PYTHONPATH: pythonPath,
          PYTHONUNBUFFERED: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    bridgeProc.stdout?.on('data', (chunk: Buffer) => {
      bridgeLogs += chunk.toString('utf8');
    });
    bridgeProc.stderr?.on('data', (chunk: Buffer) => {
      bridgeLogs += chunk.toString('utf8');
    });

    await waitForBridgeHealth(
      BRIDGE_ORIGIN,
      E2E_TOKEN,
      bridgeProc,
      () => bridgeLogs,
      40_000
    );

    context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    page = await context.newPage();

    page.on('request', (req) => {
      const url = req.url();
      if (url.startsWith('blob:') || url.startsWith('data:')) return;
      const origin = new URL(url).origin;
      if (origin === BRIDGE_ORIGIN) return;
      if (!process.env.CI && origin === KASPERSKY_ORIGIN) return;
      externalRequests.push(url);
    });

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
  });

  test.afterAll(async () => {
    await context?.close().catch(() => {});

    if (bridgeProc && bridgeProc.exitCode === null) {
      const proc = bridgeProc;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // Process may already have exited.
          }
          resolve();
        }, 5_000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          proc.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }

    if (demoDir) {
      rmSync(demoDir, { recursive: true, force: true });
    }
  });

  test('1. hash auto-connect, immediate scrub, zero non-loopback traffic, and SW /api/* non-caching', async () => {
    test.setTimeout(30_000);
    resetGuards();

    await page.goto(`${BRIDGE_ORIGIN}/#bridge=1&token=${E2E_TOKEN}`);

    // Wait for bridge connection indicator
    const bridgeBtn = page.getByTestId('bridge-btn');
    await expect(bridgeBtn).toContainText('127.0.0.1', { timeout: 15_000 });

    // Confirm immediate hash scrub and tab-scoped sessionStorage only
    const storageInfo = await page.evaluate(() => ({
      hash: window.location.hash,
      localSession: window.localStorage.getItem('slidedrop:bridge-session'),
      tabSession: window.sessionStorage.getItem('slidedrop:bridge-session'),
    }));
    expect(storageInfo.hash).toBe('');
    expect(storageInfo.localSession).toBeNull();
    expect(storageInfo.tabSession).not.toBeNull();

    // Verify bridge modal displays reader capability pills (tifffile, duckdb, etc.)
    await bridgeBtn.click();
    const modal = page.getByTestId('bridge-modal');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText(/connected/i);
    await expect(modal).toContainText(/tifffile/i);
    await expect(modal).toContainText(/duckdb/i);
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();

    // Wait for SW activation AND active controller claim before probing /api/*
    const swInfo = await page.evaluate(async (token) => {
      if (!('serviceWorker' in navigator)) {
        return {
          state: 'unsupported',
          controlled: false,
          healthStatus: 0,
          datasetsStatus: 0,
        };
      }
      const reg = await navigator.serviceWorker.ready;
      const active = reg.active;
      if (active && active.state !== 'activated') {
        await new Promise<void>((resolve) => {
          const onChange = () => {
            if (active.state === 'activated' || active.state === 'redundant') {
              active.removeEventListener('statechange', onChange);
              resolve();
            }
          };
          active.addEventListener('statechange', onChange);
        });
      }
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => {
            navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
            reject(new Error('Timed out waiting for Service Worker to control page'));
          }, 10_000);
          const onControllerChange = () => {
            window.clearTimeout(timer);
            navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
            resolve();
          };
          navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
        });
      }

      // Issue live authenticated /api/* fetches through the active SW controller
      const headers = { Authorization: `Bearer ${token}` };
      const [healthRes, datasetsRes] = await Promise.all([
        fetch('/api/health', { headers }),
        fetch('/api/datasets', { headers }),
      ]);
      return {
        state: active?.state ?? 'none',
        controlled: navigator.serviceWorker.controller !== null,
        healthStatus: healthRes.status,
        datasetsStatus: datasetsRes.status,
      };
    }, E2E_TOKEN);
    expect(swInfo.state).toBe('activated');
    expect(swInfo.controlled).toBe(true);
    expect(swInfo.healthStatus).toBe(200);
    expect(swInfo.datasetsStatus).toBe(200);
    expect(await getCachedApiUrls(page)).toEqual([]);

    assertGuardsClean();
  });

  test('2. bridge Xenium 100k transcripts and 16-bit OME-TIFF WebGL2 rendering', async () => {
    test.setTimeout(30_000);
    resetGuards();

    // Open demo Xenium dataset served by the bridge from the landing quick-launch panel
    const xeniumBtn = page
      .getByRole('button', { name: /SlideDrop Demo Xenium|morphology_focus/i })
      .first();
    await expect(xeniumBtn).toBeVisible({ timeout: 10_000 });
    await xeniumBtn.click();

    await expect(page.getByTestId('viewport-canvas')).toBeVisible();
    await waitForNonBlankCanvas(page, '[data-testid="viewport-canvas"]', {
      minNonBlackRatio: 0.05,
      minVariance: 10,
      timeout: 20_000,
    });

    const spatialTab = page.getByTestId('tab-spatial');
    await expect(spatialTab).toBeVisible({ timeout: 15_000 });
    await spatialTab.click();

    // Verify 20-gene panel loaded and key markers present
    const spatialCounts = page.getByTestId('spatial-counts');
    await expect(spatialCounts).toContainText(/transcripts/i, { timeout: 15_000 });
    const inspector = page.locator('aside').last();
    await expect(inspector).toContainText('EPCAM');
    await expect(inspector).toContainText('CD3E');

    const geneRows = inspector.locator('input[type="color"]');
    await expect(geneRows).toHaveCount(20);

    // Wait for WebGL2 spatial transcript overlay pixels to render
    await expect
      .poll(async () => parseLeadingCount(await spatialCounts.innerText()), {
        timeout: 15_000,
      })
      .toBeGreaterThan(0);

    const overlayStats = await waitForNonBlankCanvas(
      page,
      '[data-testid="spatial-overlay-canvas"]',
      { minNonEmptyRatio: 0.002, timeout: 15_000 }
    );
    expect(overlayStats.nonEmptyRatio).toBeGreaterThan(0.002);

    // Filter gene search to EPCAM and verify gene toggle updates transcript count
    const geneSearch = page.getByTestId('gene-search');
    await geneSearch.fill('EPCAM');
    await expect(geneRows).toHaveCount(1);

    const countBeforeToggle = parseLeadingCount(await spatialCounts.innerText());
    const epcamCheckbox = inspector.locator('label', { hasText: 'EPCAM' }).locator('input[type="checkbox"]');
    const wasChecked = await epcamCheckbox.isChecked();
    await epcamCheckbox.click();
    await expect
      .poll(async () => parseLeadingCount(await spatialCounts.innerText()), {
        timeout: 10_000,
      })
      .not.toBe(countBeforeToggle);

    // Re-toggle EPCAM back on if it started checked so screenshot shows rich transcripts
    if (wasChecked) {
      await epcamCheckbox.click();
      await expect
        .poll(async () => parseLeadingCount(await spatialCounts.innerText()), {
          timeout: 10_000,
        })
        .toBe(countBeforeToggle);
    }

    const expectedAtQv20 = parseLeadingCount(await spatialCounts.innerText());

    // Adjust QV slider and confirm spatial counts update cleanly
    const qvSlider = page.getByTestId('qv-slider');
    await qvSlider.fill('35');
    await qvSlider.dispatchEvent('input');
    await qvSlider.dispatchEvent('change');
    await expect
      .poll(async () => parseLeadingCount(await spatialCounts.innerText()), {
        timeout: 10_000,
      })
      .toBeLessThan(expectedAtQv20);

    await qvSlider.fill('20');
    await qvSlider.dispatchEvent('input');
    await qvSlider.dispatchEvent('change');
    await expect
      .poll(async () => parseLeadingCount(await spatialCounts.innerText()), {
        timeout: 10_000,
      })
      .toBe(expectedAtQv20);

    // Clear search so full gene list is visible in the screenshot
    await geneSearch.fill('');
    await expect(geneRows).toHaveCount(20);
    await page.waitForTimeout(250);

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '04-bridge-xenium-spatial.png'),
    });

    assertGuardsClean();
  });

  test('3. cell and nucleus boundaries plus click-to-inspect cell popover (P)', async () => {
    test.setTimeout(30_000);
    resetGuards();

    const beforeBoundaries = await sampleCanvas(
      page,
      '[data-testid="spatial-overlay-canvas"]'
    );

    const cellToggle = page.getByTestId('toggle-cell-boundaries');
    const nucleusToggle = page.getByTestId('toggle-nucleus-boundaries');
    await expect(cellToggle).toBeVisible();
    await expect(nucleusToggle).toBeVisible();

    await cellToggle.check();
    await nucleusToggle.check();

    await expect
      .poll(
        async () =>
          (await sampleCanvas(page, '[data-testid="spatial-overlay-canvas"]')).dataUrl,
        { timeout: 15_000 }
      )
      .not.toBe(beforeBoundaries.dataUrl);

    // Activate inspect tool via keyboard shortcut P
    await page.keyboard.press('p');
    await expect(page.getByTestId('tool-inspect')).toHaveAttribute('aria-pressed', 'true');

    const viewport = page.getByTestId('viewport-canvas');
    const box = await viewport.boundingBox();
    expect(box).toBeTruthy();

    // Probe inside the central tissue silhouette until a real cell is picked
    const offsets: Array<[number, number]> = [
      [0.5, 0.5],
      [0.46, 0.48],
      [0.54, 0.52],
      [0.48, 0.54],
      [0.52, 0.46],
      [0.44, 0.44],
      [0.56, 0.44],
      [0.44, 0.56],
      [0.56, 0.56],
    ];
    const popover = page.getByTestId('inspect-popover');
    let pickedCell = false;
    for (const [fx, fy] of offsets) {
      await page.mouse.click(box!.x + box!.width * fx, box!.y + box!.height * fy);
      const visible = await popover
        .waitFor({ state: 'visible', timeout: 5_000 })
        .then(
          () => true,
          () => false
        );
      if (!visible) continue;
      const text = await popover.innerText();
      if (/Cell\s+cell_\d+/i.test(text) && /Top Genes/i.test(text)) {
        pickedCell = true;
        break;
      }
    }

    expect(pickedCell, 'Expected inspect popover to pick a Xenium cell with top genes').toBe(true);
    await expect(popover).toContainText(/cell_\d+/i);
    await expect(popover).toContainText(/Top Genes/i);

    await page.waitForTimeout(200);
    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '05-bridge-inspect-cell.png'),
    });

    assertGuardsClean();
  });

  test('4. Visium HD bridge dataset and bin resolution switcher', async () => {
    test.setTimeout(30_000);
    resetGuards();

    const drawer = page.locator('aside').first();
    const visiumBtn = drawer.getByRole('button', { name: /visium-hd/i }).first();
    await expect(visiumBtn).toBeVisible({ timeout: 10_000 });
    await visiumBtn.click();

    await waitForNonBlankCanvas(page, '[data-testid="viewport-canvas"]', {
      minNonBlackRatio: 0.2,
      minVariance: 20,
      timeout: 20_000,
    });

    const spatialTab = page.getByTestId('tab-spatial');
    await expect(spatialTab).toBeVisible({ timeout: 15_000 });
    await spatialTab.click();

    const spotsToggle = page.getByTestId('toggle-spots');
    await expect(spotsToggle).toBeEnabled({ timeout: 10_000 });
    await expect(spotsToggle).toBeChecked();

    await waitForNonBlankCanvas(page, '[data-testid="spatial-overlay-canvas"]', {
      minNonEmptyRatio: 0.005,
      timeout: 15_000,
    });

    const spatialCounts = page.getByTestId('spatial-counts');
    const beforeSwitch = await spatialCounts.innerText();

    const binSelect = page.getByTestId('bin-resolution-select');
    await expect(binSelect).toBeVisible();

    const options = await binSelect.locator('option').allTextContents();
    expect(options).toContain('square_008um');
    expect(options).toContain('square_016um');

    const initialValue = await binSelect.inputValue();
    const targetValue =
      initialValue === 'square_008um' ? 'square_016um' : 'square_008um';
    await binSelect.selectOption(targetValue);
    await expect(binSelect).toHaveValue(targetValue);

    await expect
      .poll(async () => await spatialCounts.innerText(), { timeout: 15_000 })
      .not.toBe(beforeSwitch);

    // Switch back to the higher-resolution square_008um for the screenshot
    if (targetValue !== 'square_008um') {
      await binSelect.selectOption('square_008um');
      await expect(binSelect).toHaveValue('square_008um');
      await expect
        .poll(async () => await spatialCounts.innerText(), { timeout: 15_000 })
        .toBe(beforeSwitch);
    }

    await waitForNonBlankCanvas(page, '[data-testid="spatial-overlay-canvas"]', {
      minNonEmptyRatio: 0.005,
      timeout: 15_000,
    });
    await page.waitForTimeout(250);

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '06-bridge-visium-hd.png'),
    });

    assertGuardsClean();
  });

  test('5. PNG snapshot downloads cleanly with spatial overlay composited', async () => {
    test.setTimeout(30_000);
    resetGuards();

    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('snapshot-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.png$/i);

    const stream = await download.createReadStream();
    expect(stream).toBeTruthy();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) {
      chunks.push(chunk as Buffer);
    }
    const pngBytes = Buffer.concat(chunks);
    expect(pngBytes.length).toBeGreaterThan(1000);
    // Verify PNG magic signature (89 50 4E 47 0D 0A 1A 0A)
    expect(pngBytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

    // Re-verify after all live SW-controlled tile/spatial/pick API calls that zero /api/* URLs were cached
    const stillControlled = await page.evaluate(
      () => 'serviceWorker' in navigator && navigator.serviceWorker.controller !== null
    );
    expect(stillControlled).toBe(true);
    expect(await getCachedApiUrls(page)).toEqual([]);

    assertGuardsClean();
  });
});
