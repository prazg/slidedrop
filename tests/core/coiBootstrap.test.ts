import coiSwSource from '../../public/coi-sw.js?raw';
import manifestSource from '../../public/manifest.webmanifest?raw';
import iconSource from '../../public/icons/icon.svg?raw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COI_RELOAD_SESSION_KEY,
  getCoiStatus,
  registerCoiAndPwaServiceWorker,
} from '../../src/core/coiBootstrap';

describe('coiBootstrap', () => {
  const originalCrossOriginIsolated = Object.getOwnPropertyDescriptor(
    globalThis,
    'crossOriginIsolated'
  );
  const originalServiceWorker = Object.getOwnPropertyDescriptor(
    navigator,
    'serviceWorker'
  );
  const originalLocation = Object.getOwnPropertyDescriptor(
    globalThis,
    'location'
  );

  const reloadMock = vi.fn();
  const registerMock = vi.fn();

  function setCrossOriginIsolated(value: boolean | undefined) {
    Object.defineProperty(globalThis, 'crossOriginIsolated', {
      configurable: true,
      writable: true,
      value,
    });
  }

  function setServiceWorker(
    value:
      | {
          register: typeof registerMock;
          controller: ServiceWorker | null;
        }
      | undefined
  ) {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      writable: true,
      value,
    });
  }

  function mockLocationReload() {
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: {
        ...window.location,
        reload: reloadMock,
      },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    mockLocationReload();
  });

  afterEach(() => {
    if (originalCrossOriginIsolated) {
      Object.defineProperty(
        globalThis,
        'crossOriginIsolated',
        originalCrossOriginIsolated
      );
    } else {
      delete (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated;
    }

    if (originalServiceWorker) {
      Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
    } else {
      delete (navigator as { serviceWorker?: ServiceWorkerContainer }).serviceWorker;
    }

    if (originalLocation) {
      Object.defineProperty(globalThis, 'location', originalLocation);
    }
  });

  it('reports isolated status and clears reload guard without reloading when crossOriginIsolated is true', async () => {
    window.sessionStorage.setItem(COI_RELOAD_SESSION_KEY, '1');
    setCrossOriginIsolated(true);
    const activeWorker = { state: 'activated' } as unknown as ServiceWorker;
    registerMock.mockResolvedValue({ active: activeWorker });
    setServiceWorker({ register: registerMock, controller: activeWorker });

    const status = await registerCoiAndPwaServiceWorker('./coi-sw.js');

    expect(registerMock).toHaveBeenCalledWith('./coi-sw.js');
    expect(reloadMock).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(COI_RELOAD_SESSION_KEY)).toBeNull();
    expect(status).toEqual({
      isolated: true,
      serviceWorkerSupported: true,
      offlineReady: true,
      reloadAttempted: false,
    });
  });

  it('reloads once and sets sessionStorage guard when crossOriginIsolated is false and SW activates', async () => {
    setCrossOriginIsolated(false);
    const activeWorker = { state: 'activated' } as unknown as ServiceWorker;
    registerMock.mockResolvedValue({ active: activeWorker });
    setServiceWorker({ register: registerMock, controller: null });

    const status = await registerCoiAndPwaServiceWorker('./coi-sw.js');

    expect(registerMock).toHaveBeenCalledWith('./coi-sw.js');
    expect(window.sessionStorage.getItem(COI_RELOAD_SESSION_KEY)).toBe('1');
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(status).toEqual({
      isolated: false,
      serviceWorkerSupported: true,
      offlineReady: true,
      reloadAttempted: true,
    });
  });

  it('sets guard before calling reload and does not loop on a second call', async () => {
    setCrossOriginIsolated(false);
    const activeWorker = { state: 'activated' } as unknown as ServiceWorker;
    registerMock.mockResolvedValue({ active: activeWorker });
    setServiceWorker({ register: registerMock, controller: activeWorker });

    let guardValueDuringReload: string | null = null;
    reloadMock.mockImplementation(() => {
      guardValueDuringReload = window.sessionStorage.getItem(COI_RELOAD_SESSION_KEY);
    });

    await registerCoiAndPwaServiceWorker();
    expect(guardValueDuringReload).toBe('1');
    expect(reloadMock).toHaveBeenCalledTimes(1);

    const secondStatus = await registerCoiAndPwaServiceWorker();
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(secondStatus).toEqual({
      isolated: false,
      serviceWorkerSupported: true,
      offlineReady: true,
      reloadAttempted: true,
    });
  });

  it('waits for an installing worker to activate before reloading once', async () => {
    setCrossOriginIsolated(false);
    const listeners: Array<() => void> = [];
    const installingWorker = {
      state: 'installing',
      addEventListener: vi.fn((event: string, cb: () => void) => {
        if (event === 'statechange') listeners.push(cb);
      }),
      removeEventListener: vi.fn(),
    } as unknown as ServiceWorker;

    registerMock.mockResolvedValue({
      active: null,
      waiting: null,
      installing: installingWorker,
    });
    setServiceWorker({ register: registerMock, controller: null });

    const promise = registerCoiAndPwaServiceWorker();
    await Promise.resolve();
    expect(reloadMock).not.toHaveBeenCalled();

    (installingWorker as { state: string }).state = 'activated';
    for (const cb of listeners) cb();

    const status = await promise;
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(status.reloadAttempted).toBe(true);
    expect(status.offlineReady).toBe(true);
  });

  it('never throws when serviceWorker is unavailable', async () => {
    setCrossOriginIsolated(false);
    setServiceWorker(undefined);

    expect(getCoiStatus()).toEqual({
      isolated: false,
      serviceWorkerSupported: false,
      offlineReady: false,
      reloadAttempted: false,
    });

    const status = await registerCoiAndPwaServiceWorker();
    expect(reloadMock).not.toHaveBeenCalled();
    expect(status).toEqual({
      isolated: false,
      serviceWorkerSupported: false,
      offlineReady: false,
      reloadAttempted: false,
    });
  });

  it('never throws when sessionStorage throws SecurityError', async () => {
    setCrossOriginIsolated(false);
    const activeWorker = { state: 'activated' } as unknown as ServiceWorker;
    registerMock.mockResolvedValue({ active: activeWorker });
    setServiceWorker({ register: registerMock, controller: activeWorker });

    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });

    try {
      const status = await registerCoiAndPwaServiceWorker();
      expect(status.isolated).toBe(false);
      expect(status.serviceWorkerSupported).toBe(true);
      expect(status.offlineReady).toBe(true);
      expect(reloadMock).not.toHaveBeenCalled();
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });
});

describe('public/coi-sw.js and manifest.webmanifest', () => {
  function loadServiceWorkerHarness(origin = 'https://slidedrop.local') {
    const handlers = new Map<string, (event: unknown) => void>();
    const store = new Map<string, Response>();
    const deletedCaches: string[] = [];
    const cacheKeys = ['slidedrop-v0', 'slidedrop-v1', 'other-cache'];

    const fakeCache = {
      addAll: vi.fn(async () => {}),
      match: vi.fn(async (req: Request | string) => {
        const key = typeof req === 'string' ? req : req.url;
        return store.get(key);
      }),
      put: vi.fn(async (req: Request | string, res: Response) => {
        const key = typeof req === 'string' ? req : req.url;
        store.set(key, res);
      }),
    };

    const caches = {
      open: vi.fn(async () => fakeCache),
      keys: vi.fn(async () => cacheKeys),
      delete: vi.fn(async (key: string) => {
        deletedCaches.push(key);
        return true;
      }),
    };

    const skipWaiting = vi.fn();
    const claim = vi.fn(async () => {});
    const fetchMock = vi.fn(async (req: Request) => {
      return new Response('ok:' + req.url, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    });

    const swSelf = {
      location: { origin },
      registration: { scope: origin + '/' },
      skipWaiting,
      clients: { claim },
      addEventListener: (type: string, handler: (event: unknown) => void) => {
        handlers.set(type, handler);
      },
    };

    const runner = new Function(
      'URL',
      'Headers',
      'Response',
      'Set',
      'Promise',
      'caches',
      'fetch',
      'self',
      coiSwSource
    );
    runner(URL, Headers, Response, Set, Promise, caches, fetchMock, swSelf);

    return { handlers, store, fakeCache, deletedCaches, skipWaiting, claim, fetchMock };
  }

  it('precaches core assets on install and cleans only old slidedrop-v* caches on activate', async () => {
    const { handlers, fakeCache, deletedCaches, skipWaiting, claim } =
      loadServiceWorkerHarness();

    const waitUntilPromises: Array<Promise<unknown>> = [];
    handlers.get('install')?.({
      waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p),
    });
    await Promise.all(waitUntilPromises);

    expect(skipWaiting).toHaveBeenCalledTimes(1);
    expect(fakeCache.addAll).toHaveBeenCalledWith([
      './',
      './index.html',
      './manifest.webmanifest',
      './icons/icon.svg',
    ]);

    waitUntilPromises.length = 0;
    handlers.get('activate')?.({
      waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p),
    });
    await Promise.all(waitUntilPromises);

    expect(deletedCaches).toEqual(['slidedrop-v0', 'slidedrop-v1']);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it('ignores non-GET and cross-origin requests and wraps same-origin responses with COI headers', async () => {
    const { handlers, fetchMock } = loadServiceWorkerHarness();

    const postRespondWith = vi.fn();
    handlers.get('fetch')?.({
      request: new Request('https://slidedrop.local/api', { method: 'POST' }),
      respondWith: postRespondWith,
    });
    expect(postRespondWith).not.toHaveBeenCalled();

    const crossOriginRespondWith = vi.fn();
    handlers.get('fetch')?.({
      request: new Request('https://external.example.org/file.js', { method: 'GET' }),
      respondWith: crossOriginRespondWith,
    });
    expect(crossOriginRespondWith).not.toHaveBeenCalled();

    let assetPromise: Promise<Response> | undefined;
    handlers.get('fetch')?.({
      request: new Request('https://slidedrop.local/assets/app.js', { method: 'GET' }),
      respondWith: (p: Promise<Response>) => {
        assetPromise = p;
      },
    });
    const wrapped = await assetPromise;
    expect(wrapped?.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(wrapped?.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(wrapped?.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second request is served cache-first without hitting fetch again.
    let cachedPromise: Promise<Response> | undefined;
    handlers.get('fetch')?.({
      request: new Request('https://slidedrop.local/assets/app.js', { method: 'GET' }),
      respondWith: (p: Promise<Response>) => {
        cachedPromise = p;
      },
    });
    const cachedWrapped = await cachedPromise;
    expect(cachedWrapped?.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns opaque responses (status 0) untouched without cloning or throwing', async () => {
    const { handlers, fetchMock } = loadServiceWorkerHarness();
    const opaqueResponse = {
      status: 0,
      type: 'opaque',
      ok: false,
      headers: new Headers(),
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(opaqueResponse);

    let resPromise: Promise<Response> | undefined;
    handlers.get('fetch')?.({
      request: new Request('https://slidedrop.local/opaque-asset', { method: 'GET' }),
      respondWith: (p: Promise<Response>) => {
        resPromise = p;
      },
    });
    const result = await resPromise;
    expect(result).toBe(opaqueResponse);
  });

  it('does not cache 206 or 204 responses and still returns live responses if cache.put rejects', async () => {
    const { handlers, fakeCache, fetchMock } = loadServiceWorkerHarness();

    fetchMock.mockResolvedValueOnce(
      new Response('partial', {
        status: 206,
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    );
    let partialPromise: Promise<Response> | undefined;
    handlers.get('fetch')?.({
      request: new Request('https://slidedrop.local/assets/slide.bin', { method: 'GET' }),
      respondWith: (p: Promise<Response>) => {
        partialPromise = p;
      },
    });
    const partialRes = await partialPromise;
    expect(partialRes?.status).toBe(206);
    expect(partialRes?.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(fakeCache.put).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    let noContentPromise: Promise<Response> | undefined;
    handlers.get('fetch')?.({
      request: new Request('https://slidedrop.local/assets/ping', { method: 'GET' }),
      respondWith: (p: Promise<Response>) => {
        noContentPromise = p;
      },
    });
    const noContentRes = await noContentPromise;
    expect(noContentRes?.status).toBe(204);
    expect(noContentRes?.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(fakeCache.put).not.toHaveBeenCalled();

    fakeCache.put.mockRejectedValueOnce(new DOMException('Quota exceeded', 'QuotaExceededError'));
    fetchMock.mockResolvedValueOnce(
      new Response('wasm-bytes', {
        status: 200,
        headers: { 'Content-Type': 'application/wasm' },
      })
    );
    let staticPromise: Promise<Response> | undefined;
    handlers.get('fetch')?.({
      request: new Request('https://slidedrop.local/assets/openslide/openslide.wasm', {
        method: 'GET',
      }),
      respondWith: (p: Promise<Response>) => {
        staticPromise = p;
      },
    });
    const staticRes = await staticPromise;
    expect(staticRes?.status).toBe(200);
    expect(staticRes?.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(await staticRes?.text()).toBe('wasm-bytes');

    fakeCache.put.mockRejectedValueOnce(new DOMException('Quota exceeded', 'QuotaExceededError'));
    fetchMock.mockResolvedValueOnce(
      new Response('<!doctype html><title>ok</title>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    );
    let navPromise: Promise<Response> | undefined;
    handlers.get('fetch')?.({
      request: new Request('https://slidedrop.local/index.html', {
        method: 'GET',
        headers: { Accept: 'text/html' },
      }),
      respondWith: (p: Promise<Response>) => {
        navPromise = p;
      },
    });
    const navRes = await navPromise;
    expect(navRes?.status).toBe(200);
    expect(navRes?.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(await navRes?.text()).toContain('<title>ok</title>');
  });

  it('serves cached HTML fallback when navigation fetch fails offline and ships valid manifest & icon', async () => {
    const { handlers, store, fetchMock } = loadServiceWorkerHarness();
    store.set(
      './index.html',
      new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    );
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    let navPromise: Promise<Response> | undefined;
    handlers.get('fetch')?.({
      request: new Request('https://slidedrop.local/', {
        method: 'GET',
        headers: { Accept: 'text/html' },
      }),
      respondWith: (p: Promise<Response>) => {
        navPromise = p;
      },
    });
    const navRes = await navPromise;
    expect(navRes?.status).toBe(200);
    expect(navRes?.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(await navRes?.text()).toContain('<!doctype html>');

    const manifest = JSON.parse(manifestSource);
    expect(manifest.name).toBe('SlideDrop');
    expect(manifest.short_name).toBe('SlideDrop');
    expect(manifest.display).toBe('standalone');
    expect(manifest.background_color).toBe('#0B0E14');
    expect(manifest.theme_color).toBe('#0B0E14');
    expect(manifest.start_url).toBe('./');
    expect(manifest.scope).toBe('./');
    expect(manifest.icons[0]).toMatchObject({
      src: './icons/icon.svg',
      sizes: 'any',
      type: 'image/svg+xml',
    });

    expect(iconSource).toContain('<svg');
  });

  it('bypasses /api/* routes (root and scope-relative) and requests with Authorization or X-SlideDrop-Token headers without caching', async () => {
    const rootHarness = loadServiceWorkerHarness('http://127.0.0.1:8765');

    const bypassedUrls = [
      'http://127.0.0.1:8765/api/health',
      'http://127.0.0.1:8765/api/datasets/1/tile?level=0&col=0&row=0',
      'http://127.0.0.1:8765/api',
    ];
    for (const url of bypassedUrls) {
      const respondWith = vi.fn();
      rootHarness.handlers.get('fetch')?.({
        request: new Request(url, { method: 'GET' }),
        respondWith,
      });
      expect(respondWith, `Expected SW bypass for ${url}`).not.toHaveBeenCalled();
    }

    const authRespondWith = vi.fn();
    rootHarness.handlers.get('fetch')?.({
      request: new Request('http://127.0.0.1:8765/assets/protected.bin', {
        method: 'GET',
        headers: { Authorization: 'Bearer secret-token' },
      }),
      respondWith: authRespondWith,
    });
    expect(authRespondWith).not.toHaveBeenCalled();

    const customTokenRespondWith = vi.fn();
    rootHarness.handlers.get('fetch')?.({
      request: new Request('http://127.0.0.1:8765/assets/protected.bin', {
        method: 'GET',
        headers: { 'X-SlideDrop-Token': 'secret-token' },
      }),
      respondWith: customTokenRespondWith,
    });
    expect(customTokenRespondWith).not.toHaveBeenCalled();

    expect(rootHarness.fakeCache.put).not.toHaveBeenCalled();
    expect(rootHarness.fetchMock).not.toHaveBeenCalled();

    // Verify subpath deployment scope (e.g. GitHub Pages /slidedrop/) also bypasses ./api/*
    const subpathHandlers = new Map<string, (event: unknown) => void>();
    const subpathCache = {
      addAll: vi.fn(async () => {}),
      match: vi.fn(async () => undefined),
      put: vi.fn(async () => {}),
    };
    const subpathCaches = {
      open: vi.fn(async () => subpathCache),
      keys: vi.fn(async () => []),
      delete: vi.fn(async () => true),
    };
    const subpathFetch = vi.fn();
    const subpathSelf = {
      location: { origin: 'https://example.github.io' },
      registration: { scope: 'https://example.github.io/slidedrop/' },
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn(async () => {}) },
      addEventListener: (type: string, handler: (event: unknown) => void) => {
        subpathHandlers.set(type, handler);
      },
    };
    const runner = new Function(
      'URL',
      'Headers',
      'Response',
      'Set',
      'Promise',
      'caches',
      'fetch',
      'self',
      coiSwSource
    );
    runner(URL, Headers, Response, Set, Promise, subpathCaches, subpathFetch, subpathSelf);

    const subpathApiRespondWith = vi.fn();
    subpathHandlers.get('fetch')?.({
      request: new Request('https://example.github.io/slidedrop/api/health', {
        method: 'GET',
      }),
      respondWith: subpathApiRespondWith,
    });
    expect(subpathApiRespondWith).not.toHaveBeenCalled();
    expect(subpathCache.put).not.toHaveBeenCalled();
    expect(subpathFetch).not.toHaveBeenCalled();
    expect(coiSwSource).toContain("const CACHE_NAME = 'slidedrop-v2';");
  });
});
