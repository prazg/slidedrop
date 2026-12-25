import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createOmeTiffUint16 } from '../tests/helpers/tiffBuilder';

const APP_ORIGIN = 'http://127.0.0.1:4173';
const DIST_INDEX_PATH = path.resolve('dist', 'index.html');
const KASPERSKY_ORIGIN = 'http://gc.kis.v2.scr.kaspersky-labs.com';
const EXPECTED_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' http://127.0.0.1:* http://localhost:*; img-src 'self' blob: data:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline';";
const SCREENSHOT_DIR = path.resolve(
  '.superpowers',
  'sdd',
  'slidedrop',
  'e2e-screenshots'
);

mkdirSync(SCREENSHOT_DIR, { recursive: true });

interface CanvasSampleStats {
  dataUrl: string;
  nonBlackRatio: number;
  variance: number;
}

async function sampleViewportCanvas(page: Page): Promise<CanvasSampleStats> {
  return await page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>(
      '[data-testid="viewport-canvas"]'
    );
    if (!canvas) {
      throw new Error('Missing viewport-canvas');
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
    let nonBlack = 0;
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const lum = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
      if (pixels[i] > 18 || pixels[i + 1] > 20 || pixels[i + 2] > 28) {
        nonBlack += 1;
      }
      sum += lum;
      sumSq += lum * lum;
    }
    const mean = sum / total;
    const variance = Math.max(0, sumSq / total - mean * mean);
    return {
      dataUrl: canvas.toDataURL('image/png'),
      nonBlackRatio: nonBlack / total,
      variance,
    };
  });
}

async function waitForRenderedCanvas(
  page: Page,
  minNonBlackRatio = 0.05,
  minVariance = 50
): Promise<CanvasSampleStats> {
  await expect
    .poll(
      async () => {
        const stats = await sampleViewportCanvas(page);
        return stats.nonBlackRatio >= minNonBlackRatio && stats.variance >= minVariance;
      },
      { timeout: 15_000, message: 'Timed out waiting for WebGL2 tiles to render' }
    )
    .toBe(true);
  return await sampleViewportCanvas(page);
}

function attachNetworkAndErrorGuards(page: Page) {
  const externalRequests: string[] = [];
  const hostProxyRequests: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('request', (req) => {
    const url = req.url();
    if (url.startsWith('blob:') || url.startsWith('data:')) return;
    const origin = new URL(url).origin;
    if (origin === APP_ORIGIN) return;
    // On developer Windows hosts running Kaspersky, its local HTTP proxy injects
    // gc.kis.v2.scr.kaspersky-labs.com into plain HTTP localhost responses.
    // Never allow this in CI; outside CI, track separately and still fail on any other origin.
    if (!process.env.CI && origin === KASPERSKY_ORIGIN) {
      hostProxyRequests.push(url);
      return;
    }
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

  return { externalRequests, hostProxyRequests, consoleErrors, pageErrors };
}

function normalizeLocalKasperskyCsp(csp: string): string {
  if (process.env.CI) return csp;
  const avOrigin = '(?:https?|wss?)://gc\\.kis\\.v2\\.scr\\.kaspersky-labs\\.com';
  return csp
    .replace(
      new RegExp(
        `\\s*;?\\s*(?:child-src|frame-src)\\s+${avOrigin}(?:\\s+${avOrigin})*\\s+'self'\\s*;`,
        'g'
      ),
      ';'
    )
    .replace(new RegExp(`${avOrigin}\\s+`, 'g'), '')
    .replace(/;+/g, ';')
    .trim();
}

test.describe('SlideDrop live Chromium E2E', () => {
  test('1. zero external network traffic, strict CSP, COI enabled, and clean console', async ({
    page,
  }) => {
    const { externalRequests, consoleErrors, pageErrors } =
      attachNetworkAndErrorGuards(page);

    await page.goto('/');
    await expect(page.getByTestId('demo-he-btn')).toBeVisible();
    await expect(page.getByTestId('privacy-pill')).toContainText('Local Only');

    // Verify shipped dist/index.html artifact carries the exact unmodified strict CSP.
    const distHtml = readFileSync(DIST_INDEX_PATH, 'utf8');
    const cspMetaMatch = distHtml.match(
      /<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i
    );
    expect(cspMetaMatch, 'Missing CSP meta tag in dist/index.html').not.toBeNull();
    const cspContentMatch =
      cspMetaMatch![0].match(/\bcontent="([^"]*)"/i) ??
      cspMetaMatch![0].match(/\bcontent='([^']*)'/i);
    expect(
      cspContentMatch,
      'Missing content attribute on CSP meta tag in dist/index.html'
    ).not.toBeNull();
    expect(cspContentMatch![1]).toBe(EXPECTED_CSP);

    const csp = await page
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute('content');
    expect(csp).toBeTruthy();
    expect(normalizeLocalKasperskyCsp(csp!)).toBe(EXPECTED_CSP);

    const crossOriginIsolated = await page.evaluate(
      () => window.crossOriginIsolated === true
    );
    expect(crossOriginIsolated).toBe(true);

    // Wait briefly for Service Worker registration / idle network
    await page.waitForTimeout(500);

    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('2. landing page renders cleanly and captures screenshot', async ({ page }) => {
    const { externalRequests, consoleErrors, pageErrors } =
      attachNetworkAndErrorGuards(page);

    await page.goto('/');
    await expect(page.getByRole('heading', { name: /SlideDrop/i })).toBeVisible();
    await expect(page.getByTestId('demo-he-btn')).toBeVisible();
    await expect(page.getByTestId('demo-xenium-btn')).toBeVisible();

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '01-landing.png'),
      fullPage: true,
    });

    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('3. demo H&E tissue WSI renders histology tiles, scale bar, and info metadata', async ({
    page,
  }) => {
    const { externalRequests, consoleErrors, pageErrors } =
      attachNetworkAndErrorGuards(page);

    await page.goto('/');
    await page.getByTestId('demo-he-btn').click();

    await expect(page.getByTestId('viewport-canvas')).toBeVisible();
    const stats = await waitForRenderedCanvas(page, 0.2, 80);
    expect(stats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(stats.variance).toBeGreaterThan(80);

    await expect(page.getByTestId('scale-bar')).toContainText(/µm|mm/);

    await page.getByTestId('tab-info').click();
    await expect(page.locator('aside').last()).toContainText('16,384 × 16,384');
    await expect(page.locator('aside').last()).toContainText('0.25');

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '02-he-demo.png'),
    });

    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('4. demo Xenium 4-channel multiplex supports channel toggle, Z-stack scrub, and Auto histogram', async ({
    page,
  }) => {
    const { externalRequests, consoleErrors, pageErrors } =
      attachNetworkAndErrorGuards(page);

    await page.goto('/');
    await page.getByTestId('demo-xenium-btn').click();

    await expect(page.getByTestId('viewport-canvas')).toBeVisible();
    const baseline = await waitForRenderedCanvas(page, 0.08, 40);

    // Toggle first channel (DAPI) off and verify canvas updates
    const dapiCheckbox = page.getByRole('checkbox', { name: 'Toggle DAPI' });
    await expect(dapiCheckbox).toBeChecked();
    await dapiCheckbox.click();
    await expect(dapiCheckbox).not.toBeChecked();

    await expect
      .poll(async () => (await sampleViewportCanvas(page)).dataUrl, {
        timeout: 10_000,
      })
      .not.toBe(baseline.dataUrl);

    const afterToggle = await sampleViewportCanvas(page);

    // Re-enable DAPI for richer Z-stack & screenshot
    await dapiCheckbox.click();
    await expect(dapiCheckbox).toBeChecked();
    await expect
      .poll(async () => (await sampleViewportCanvas(page)).dataUrl, {
        timeout: 10_000,
      })
      .not.toBe(afterToggle.dataUrl);

    const beforeZ = await sampleViewportCanvas(page);

    // Scrub Z-slider and verify readout + rendered frame change
    const zSlider = page.getByTestId('z-slider');
    await expect(zSlider).toBeVisible();
    await zSlider.fill('4');
    await zSlider.dispatchEvent('input');
    await zSlider.dispatchEvent('change');
    await expect(page.getByText('5 / 5')).toBeVisible();

    await expect
      .poll(async () => (await sampleViewportCanvas(page)).dataUrl, {
        timeout: 10_000,
      })
      .not.toBe(beforeZ.dataUrl);

    // Click Auto on DAPI channel row and confirm SVG histogram renders
    await page.getByTitle('Auto-contrast DAPI').click();
    await expect(page.getByTestId('channel-histogram')).toBeVisible();

    // Give WebGL2 one more frame after auto-contrast
    await page.waitForTimeout(250);

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '03-xenium-demo.png'),
    });

    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('5. measurement ruler computes calibrated length and snapshot downloads local PNG', async ({
    page,
  }) => {
    const { externalRequests, consoleErrors, pageErrors } =
      attachNetworkAndErrorGuards(page);

    await page.goto('/');
    await page.getByTestId('demo-he-btn').click();
    await waitForRenderedCanvas(page, 0.2, 80);

    await page.getByTestId('tool-ruler').click();
    const canvas = page.getByTestId('viewport-canvas');
    const box = await canvas.boundingBox();
    expect(box).toBeTruthy();

    const p1x = box!.x + box!.width * 0.35;
    const p1y = box!.y + box!.height * 0.45;
    const p2x = box!.x + box!.width * 0.65;
    const p2y = box!.y + box!.height * 0.55;

    await page.mouse.click(p1x, p1y);
    await page.mouse.click(p2x, p2y);
    await page.keyboard.press('Enter');

    const measurementOverlay = page.locator('svg[aria-label="Slide measurements"]');
    await expect(measurementOverlay).toContainText(/µm|mm/);

    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('snapshot-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.png$/i);

    const stream = await download.createReadStream();
    expect(stream).toBeTruthy();
    let byteCount = 0;
    for await (const chunk of stream!) {
      byteCount += (chunk as Buffer).length;
    }
    expect(byteCount).toBeGreaterThan(1000);

    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('6. local synthetic pyramidal OME-TIFF uploads and renders with zero external requests', async ({
    page,
  }) => {
    const { externalRequests, consoleErrors, pageErrors } =
      attachNetworkAndErrorGuards(page);

    const tiffBytes = createOmeTiffUint16({
      width: 128,
      height: 128,
      tileSize: 64,
      levels: 3,
      channels: [
        { name: 'DAPI', color: 65535, wavelengthNm: 461 },
        { name: 'GFP', color: 16711935, wavelengthNm: 509 },
      ],
      mppX: 0.325,
      mppY: 0.325,
    });

    await page.goto('/');
    await page.getByTestId('file-input').setInputFiles({
      name: 'local-test.ome.tif',
      mimeType: 'image/tiff',
      buffer: Buffer.from(tiffBytes),
    });

    await expect(page.locator('header')).toContainText('local-test.ome.tif');
    await expect(page.locator('header')).toContainText(/OME-TIFF/i);
    await expect(page.locator('header')).toContainText('128 × 128');

    const stats = await waitForRenderedCanvas(page, 0.15, 20);
    expect(stats.nonBlackRatio).toBeGreaterThan(0.15);

    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('7. offline PWA reload renders landing UI and runs built-in H&E demo offline', async ({
    page,
    context,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('demo-he-btn')).toBeVisible();

    const swInfo = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) {
        return { supported: false, state: 'unsupported', controlled: false, cachedUrls: [] as string[] };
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
      const cacheNames = await caches.keys();
      const cachedUrls: string[] = [];
      for (const name of cacheNames) {
        const cache = await caches.open(name);
        const keys = await cache.keys();
        for (const k of keys) {
          cachedUrls.push(new URL(k.url).pathname);
        }
      }
      return {
        supported: true,
        state: active?.state ?? 'none',
        controlled: Boolean(navigator.serviceWorker.controller),
        cachedUrls,
      };
    });
    expect(swInfo.state).toBe('activated');
    expect(swInfo.cachedUrls.some((p) => p.endsWith('.js'))).toBe(true);
    expect(swInfo.cachedUrls.some((p) => p.endsWith('.css'))).toBe(true);

    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });

    await expect(page.getByTestId('demo-he-btn')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('heading', { name: /SlideDrop/i })).toBeVisible();

    await page.getByTestId('demo-he-btn').click();
    await waitForRenderedCanvas(page, 0.2, 80);
    await expect(page.getByTestId('scale-bar')).toContainText(/µm|mm/);

    await context.setOffline(false);
  });
});
