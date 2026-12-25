const CACHE_NAME = 'slidedrop-v2';
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon.svg',
];

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function withCoiHeaders(response) {
  if (!response || response.status === 0 || response.type === 'opaque') {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');

  const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isNavigationOrHtml(request, url) {
  if (request.mode === 'navigate') return true;
  if (url.pathname.endsWith('.html') || url.pathname.endsWith('/')) return true;
  const accept = request.headers.get('accept') || '';
  return accept.includes('text/html');
}

function isCacheable(response) {
  return Boolean(response && response.status === 200 && response.type !== 'opaque');
}

async function safeCachePut(cache, request, response) {
  if (!isCacheable(response)) return;
  try {
    await cache.put(request, response.clone());
  } catch {
    // Never let cache write errors (e.g. quota exhaustion) break live responses.
  }
}

async function precacheAppShell(cache) {
  await cache.addAll(PRECACHE_URLS);
  try {
    const indexRes = await cache.match('./index.html');
    if (!indexRes) return;
    const html = await indexRes.text();
    const assetUrls = new Set();
    const attrRe = /\b(?:src|href)=["']([^"']+\.(?:js|mjs|css|wasm))["']/gi;
    let match;
    while ((match = attrRe.exec(html)) !== null) {
      const resolved = new URL(match[1], self.location.href);
      if (resolved.origin === self.location.origin) {
        assetUrls.add(resolved.href);
      }
    }
    if (assetUrls.size > 0) {
      await cache.addAll(Array.from(assetUrls));
    }
  } catch {
    // Best-effort shell asset precache; runtime fetch handler caches assets too.
  }
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => precacheAppShell(cache))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('slidedrop-v') && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

async function handleNavigationRequest(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    await safeCachePut(cache, request, response);
    return withCoiHeaders(response);
  } catch (err) {
    const cached =
      (await cache.match(request)) ||
      (await cache.match('./index.html')) ||
      (await cache.match('./'));
    if (cached) {
      return withCoiHeaders(cached);
    }
    throw err;
  }
}

async function handleStaticRequest(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request, { ignoreVary: true });
  if (cached) {
    return withCoiHeaders(cached);
  }

  const response = await fetch(request);
  await safeCachePut(cache, request, response);
  return withCoiHeaders(response);
}

function isApiPath(pathname) {
  if (pathname === '/api' || pathname.startsWith('/api/')) return true;
  const scope = self.registration && self.registration.scope;
  if (scope) {
    try {
      const apiPrefix = new URL('./api/', scope).pathname;
      if (pathname.startsWith(apiPrefix) || pathname === apiPrefix.slice(0, -1)) {
        return true;
      }
    } catch {
      // Ignore invalid scope URLs and rely on fallback pattern check.
    }
  }
  return /\/api(\/|$)/.test(pathname);
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) return;

  if (
    isApiPath(url.pathname) ||
    request.headers.has('Authorization') ||
    request.headers.has('X-SlideDrop-Token')
  ) {
    return;
  }

  if (isNavigationOrHtml(request, url)) {
    event.respondWith(handleNavigationRequest(request));
  } else {
    event.respondWith(handleStaticRequest(request));
  }
});
