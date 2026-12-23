'use client';

/**
 * Registers the privacy-aware service worker and manages update rollouts.
 *
 * Responsibilities (previously an inline <script> in the root layout):
 *  - register '/sw.js' once the window has loaded;
 *  - expose `window.__rentarsPurgeUserCaches` and listen for the
 *    'rentars:logout' / 'rentars:account-switch' app events so user-specific
 *    caches are purged without a page reload;
 *  - watch for an installed-but-waiting worker and surface an accessible
 *    update banner whose Refresh button posts SKIP_WAITING;
 *  - reload on 'controllerchange' only when it is safe to do so — never while
 *    the current route is the booking flow and never while a booking submit
 *    is in flight (BookingForm marks its <form> with
 *    data-rentars-booking-in-progress="true" while busy).
 */

import { useCallback, useEffect, useState } from 'react';

interface MinimalServiceWorkerContainer {
  controller: ServiceWorker | null;
  register(scriptURL: string): Promise<MinimalRegistration>;
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

interface MinimalRegistration extends EventTarget {
  installing: ServiceWorker | null;
  waiting: ServiceWorker | null;
}

interface MinimalNavigator {
  serviceWorker?: MinimalServiceWorkerContainer;
}

declare global {
  interface Window {
    __rentarsPurgeUserCaches?: (reason?: string) => void;
  }
}

function getServiceWorkerContainer(): MinimalServiceWorkerContainer | null {
  if (typeof window === 'undefined') return null;
  const nav = window.navigator as MinimalNavigator;
  return nav.serviceWorker ?? null;
}

/** True while the user is inside the booking flow route. */
function isBookingRoute(pathname: string): boolean {
  return pathname.startsWith('/booking');
}

/** True while a booking submit is in flight (see BookingForm's busy marker). */
function isBookingInFlight(document_: Document): boolean {
  return Boolean(document_.querySelector('[data-rentars-booking-in-progress="true"]'));
}

export function ServiceWorkerRegistrar() {
  const [registration, setRegistration] = useState<MinimalRegistration | null>(null);
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);
  const [deferredByBooking, setDeferredByBooking] = useState(false);

  /** Reload now unless the booking flow makes it unsafe. */
  const reloadWhenSafe = useCallback(() => {
    const document_ = typeof document !== 'undefined' ? document : null;
    const unsafeRoute =
      typeof window !== 'undefined' && isBookingRoute(window.location.pathname);
    const unsafeBooking = document_ !== null && isBookingInFlight(document_);

    if (unsafeRoute || unsafeBooking) {
      // Keep the banner up and explain that the update lands after the booking.
      setDeferredByBooking(true);
      return;
    }
    window.location.reload();
  }, []);

  useEffect(() => {
    const sw = getServiceWorkerContainer();
    if (!sw) return;

    // Ask the active service worker to drop all user-specific caches.
    const purgeUserCaches = (reason?: string) => {
      try {
        const controller = sw.controller;
        if (controller) {
          controller.postMessage({ type: 'PURGE_USER_CACHES', reason });
        }
      } catch (err) {
        console.warn('SW cache purge failed:', err);
      }
    };
    window.__rentarsPurgeUserCaches = purgeUserCaches;

    const onLogout = () => purgeUserCaches('logout');
    const onAccountSwitch = () => purgeUserCaches('account-switch');

    window.addEventListener('rentars:logout', onLogout);
    window.addEventListener('rentars:account-switch', onAccountSwitch);

    const onControllerChange = () => reloadWhenSafe();
    sw.addEventListener('controllerchange', onControllerChange);

    const registerServiceWorker = () => {
      sw.register('/sw.js')
        .then((reg) => {
          setRegistration(reg);

          // Watch for future updates of this registration.
          reg.addEventListener('updatefound', () => {
            const newWorker = reg.waiting ?? reg.installing;
            if (!newWorker) return;
            const onStateChange = () => {
              // A worker that reached 'installed' while the page is already
              // controlled is the waiting replacement for the current one.
              if (newWorker.state === 'installed' && sw.controller) {
                setWaitingWorker(newWorker);
              }
            };
            newWorker.addEventListener('statechange', onStateChange);
            onStateChange();
          });

          // A replacement may already be waiting when the page loads.
          if (reg.waiting && sw.controller) {
            setWaitingWorker(reg.waiting);
          }

          // Version contract: the SW may declare that a reload is required.
          const controller = sw.controller;
          if (controller && typeof MessageChannel !== 'undefined') {
            try {
              const channel = new MessageChannel();
              channel.port1.onmessage = (event: MessageEvent) => {
                const data = event.data as { forceReload?: boolean } | undefined;
                if (data?.forceReload) {
                  reloadWhenSafe();
                }
              };
              controller.postMessage({ type: 'GET_VERSION' }, [channel.port2]);
            } catch {
              // Best-effort only — a failed version probe must never break the page.
            }
          }
        })
        .catch((err) => {
          console.warn('SW registration failed:', err);
        });
    };

    if (document.readyState === 'complete') {
      registerServiceWorker();
    } else {
      window.addEventListener('load', registerServiceWorker, { once: true });
    }

    return () => {
      window.removeEventListener('rentars:logout', onLogout);
      window.removeEventListener('rentars:account-switch', onAccountSwitch);
      sw.removeEventListener('controllerchange', onControllerChange);
      window.removeEventListener('load', registerServiceWorker);
      if (window.__rentarsPurgeUserCaches === purgeUserCaches) {
        delete window.__rentarsPurgeUserCaches;
      }
    };
  }, [reloadWhenSafe]);

  const handleRefresh = () => {
    const worker = waitingWorker ?? registration?.waiting ?? null;
    if (worker) {
      worker.postMessage({ type: 'SKIP_WAITING' });
    }
    // The actual reload happens on 'controllerchange', guarded by the booking
    // checks — posting SKIP_WAITING alone never interrupts a booking.
    setDeferredByBooking(false);
  };

  if (!waitingWorker) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="sw-update-banner"
      className="fixed bottom-4 left-1/2 z-[60] -translate-x-1/2 flex items-center gap-3 rounded-lg border border-blue-200 bg-white px-4 py-3 shadow-lg dark:border-blue-800 dark:bg-gray-900"
    >
      <p className="text-sm text-gray-700 dark:text-gray-200">
        {deferredByBooking
          ? 'A new version is ready. It will apply automatically once your booking finishes.'
          : 'A new version of Rentars is available.'}
      </p>
      <button
        type="button"
        onClick={handleRefresh}
        className="rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white transition hover:bg-blue-700 min-h-[44px]"
      >
        Refresh
      </button>
    </div>
  );
}

export default ServiceWorkerRegistrar;
