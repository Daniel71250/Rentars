/**
 * ServiceWorkerRegistrar tests (#1197).
 *
 * navigator.serviceWorker is stubbed with plain EventTargets BEFORE the
 * component module is imported, so the component binds to the stub for the
 * whole file. Covers: registration on load, the waiting-worker update banner,
 * the SKIP_WAITING message posted by the Refresh button, and the guarded
 * controllerchange reload (never during an in-flight booking).
 */

import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';

// ── navigator.serviceWorker stub (defined before importing the component) ────

class StubServiceWorker extends EventTarget {
  state: ServiceWorker['state'] = 'installed';
  postMessage = vi.fn();
}

class StubRegistration extends EventTarget {
  installing: StubServiceWorker | null = null;
  waiting: StubServiceWorker | null = null;
}

class StubServiceWorkerContainer extends EventTarget {
  controller: StubServiceWorker | null = new StubServiceWorker();
  register = vi.fn(() => Promise.resolve(stubRegistration));
}

const stubRegistration = new StubRegistration();
const stubContainer = new StubServiceWorkerContainer();

beforeAll(() => {
  Object.defineProperty(window.navigator, 'serviceWorker', {
    configurable: true,
    value: stubContainer,
  });
});

// Import after the navigator stub exists.
const { ServiceWorkerRegistrar } = await import('@/components/pwa/ServiceWorkerRegistrar');

// ── window.location.reload stub ──────────────────────────────────────────────

const reload = vi.fn();

function setLocation(pathname: string): void {
  const original = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: { ...original, pathname, href: `http://localhost${pathname}`, reload },
  });
}

function resetStubs(): void {
  stubRegistration.waiting = null;
  stubRegistration.installing = null;
  stubContainer.controller = new StubServiceWorker();
  stubContainer.register.mockClear().mockImplementation(() => Promise.resolve(stubRegistration));
}

function renderRegistrar() {
  return render(<ServiceWorkerRegistrar />);
}

describe('ServiceWorkerRegistrar — registration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reload.mockClear();
    setLocation('/');
    resetStubs();
  });

  it('registers /sw.js', async () => {
    renderRegistrar();
    await waitFor(() => expect(stubContainer.register).toHaveBeenCalledWith('/sw.js'));
  });

  it('exposes the purge hook and forwards purge events to the controller', async () => {
    renderRegistrar();
    await waitFor(() => expect(stubContainer.register).toHaveBeenCalled());

    expect(typeof window.__rentarsPurgeUserCaches).toBe('function');
    window.__rentarsPurgeUserCaches?.('logout');
    expect(stubContainer.controller?.postMessage).toHaveBeenCalledWith({
      type: 'PURGE_USER_CACHES',
      reason: 'logout',
    });

    act(() => {
      window.dispatchEvent(new Event('rentars:account-switch'));
    });
    expect(stubContainer.controller?.postMessage).toHaveBeenCalledWith({
      type: 'PURGE_USER_CACHES',
      reason: 'account-switch',
    });
  });
});

describe('ServiceWorkerRegistrar — update banner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reload.mockClear();
    setLocation('/');
    resetStubs();
  });

  it('shows an accessible banner when an update reports installed', async () => {
    renderRegistrar();
    await waitFor(() => expect(stubContainer.register).toHaveBeenCalled());

    const installingWorker = new StubServiceWorker();
    installingWorker.state = 'installing';
    stubRegistration.installing = installingWorker;

    act(() => {
      stubRegistration.dispatchEvent(new Event('updatefound'));
    });
    expect(screen.queryByTestId('sw-update-banner')).toBeNull();

    installingWorker.state = 'installed';
    act(() => {
      installingWorker.dispatchEvent(new Event('statechange'));
    });

    const banner = await screen.findByTestId('sw-update-banner');
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.getAttribute('aria-live')).toBe('polite');
    expect(screen.getByRole('button', { name: /refresh/i })).toBeInTheDocument();
  });

  it('posts SKIP_WAITING to the waiting worker when Refresh is clicked', async () => {
    const waitingWorker = new StubServiceWorker();
    stubRegistration.waiting = waitingWorker;

    renderRegistrar();
    await screen.findByTestId('sw-update-banner');

    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(waitingWorker.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
  });
});

describe('ServiceWorkerRegistrar — guarded controllerchange reload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reload.mockClear();
    setLocation('/');
    resetStubs();
  });

  it('reloads on controllerchange when no booking is in progress', async () => {
    renderRegistrar();
    await waitFor(() => expect(stubContainer.register).toHaveBeenCalled());

    act(() => {
      stubContainer.dispatchEvent(new Event('controllerchange'));
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does NOT reload while a booking is in progress', async () => {
    renderRegistrar();
    await waitFor(() => expect(stubContainer.register).toHaveBeenCalled());

    const form = document.createElement('form');
    form.setAttribute('data-rentars-booking-in-progress', 'true');
    document.body.appendChild(form);

    try {
      act(() => {
        stubContainer.dispatchEvent(new Event('controllerchange'));
      });
      expect(reload).not.toHaveBeenCalled();
    } finally {
      form.remove();
    }
  });

  it('does NOT reload while on a booking route', async () => {
    setLocation('/booking/prop-1');
    stubRegistration.waiting = new StubServiceWorker();

    renderRegistrar();
    await screen.findByTestId('sw-update-banner');

    act(() => {
      stubContainer.dispatchEvent(new Event('controllerchange'));
    });
    expect(reload).not.toHaveBeenCalled();
    // The banner explains the deferred application instead of reloading.
    expect(
      screen.getByText(/will apply automatically once your booking finishes/i),
    ).toBeInTheDocument();
  });
});
