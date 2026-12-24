export const COI_RELOAD_SESSION_KEY = 'slidedrop:coi-reloaded';

export interface CoiStatus {
  isolated: boolean;
  serviceWorkerSupported: boolean;
  offlineReady: boolean;
  reloadAttempted: boolean;
}

function isCrossOriginIsolated(): boolean {
  return (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
}

function isServiceWorkerSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    navigator.serviceWorker != null &&
    typeof navigator.serviceWorker.register === 'function'
  );
}

function safeGetSessionItem(key: string): string | null {
  try {
    return typeof globalThis.sessionStorage !== 'undefined'
      ? globalThis.sessionStorage.getItem(key)
      : null;
  } catch {
    return null;
  }
}

function safeSetSessionItem(key: string, value: string): boolean {
  try {
    if (typeof globalThis.sessionStorage === 'undefined') return false;
    globalThis.sessionStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveSessionItem(key: string): void {
  try {
    if (typeof globalThis.sessionStorage !== 'undefined') {
      globalThis.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access errors (private browsing, sandboxed iframes).
  }
}

async function waitForActivation(registration: ServiceWorkerRegistration): Promise<boolean> {
  if (registration.active?.state === 'activated') {
    return true;
  }

  const candidate = registration.installing ?? registration.waiting ?? registration.active;
  if (!candidate) {
    return false;
  }

  if (candidate.state === 'activated') {
    return true;
  }
  if (candidate.state === 'redundant' || typeof candidate.addEventListener !== 'function') {
    return false;
  }

  return await new Promise<boolean>((resolve) => {
    const onStateChange = () => {
      if (candidate.state === 'activated') {
        candidate.removeEventListener?.('statechange', onStateChange);
        resolve(true);
      } else if (candidate.state === 'redundant') {
        candidate.removeEventListener?.('statechange', onStateChange);
        resolve(false);
      }
    };
    candidate.addEventListener('statechange', onStateChange);
  });
}

export function getCoiStatus(): CoiStatus {
  const isolated = isCrossOriginIsolated();
  const serviceWorkerSupported = isServiceWorkerSupported();
  const offlineReady =
    serviceWorkerSupported && Boolean(navigator.serviceWorker.controller);
  const reloadAttempted = safeGetSessionItem(COI_RELOAD_SESSION_KEY) === '1';

  return {
    isolated,
    serviceWorkerSupported,
    offlineReady,
    reloadAttempted,
  };
}

export async function registerCoiAndPwaServiceWorker(
  swUrl = './coi-sw.js'
): Promise<CoiStatus> {
  const isolated = isCrossOriginIsolated();
  const serviceWorkerSupported = isServiceWorkerSupported();

  if (isolated) {
    safeRemoveSessionItem(COI_RELOAD_SESSION_KEY);
  }

  if (!serviceWorkerSupported) {
    return {
      isolated,
      serviceWorkerSupported: false,
      offlineReady: false,
      reloadAttempted: isolated ? false : safeGetSessionItem(COI_RELOAD_SESSION_KEY) === '1',
    };
  }

  let registration: ServiceWorkerRegistration | undefined;
  let activated = Boolean(navigator.serviceWorker.controller);

  try {
    registration = await navigator.serviceWorker.register(swUrl);
    if (registration) {
      if (registration.active?.state === 'activated') {
        activated = true;
      } else if (!isolated) {
        activated = (await waitForActivation(registration)) || activated;
      }
    }
  } catch {
    return {
      isolated,
      serviceWorkerSupported: true,
      offlineReady: Boolean(navigator.serviceWorker.controller),
      reloadAttempted: isolated ? false : safeGetSessionItem(COI_RELOAD_SESSION_KEY) === '1',
    };
  }

  const offlineReady = Boolean(
    navigator.serviceWorker.controller || registration?.active?.state === 'activated' || activated
  );

  if (isolated) {
    return {
      isolated: true,
      serviceWorkerSupported: true,
      offlineReady,
      reloadAttempted: false,
    };
  }

  const alreadyReloaded = safeGetSessionItem(COI_RELOAD_SESSION_KEY) === '1';
  if (activated && !alreadyReloaded) {
    // Only reload if the sessionStorage guard was persisted so Safari/WebKit or
    // restricted storage environments can never enter an infinite reload loop.
    if (safeSetSessionItem(COI_RELOAD_SESSION_KEY, '1')) {
      try {
        if (typeof globalThis.location?.reload === 'function') {
          globalThis.location.reload();
        }
      } catch {
        // Ignore reload errors in non-navigable test or sandboxed environments.
      }
      return {
        isolated: false,
        serviceWorkerSupported: true,
        offlineReady,
        reloadAttempted: true,
      };
    }
  }

  return {
    isolated: false,
    serviceWorkerSupported: true,
    offlineReady,
    reloadAttempted: alreadyReloaded,
  };
}
