/**
 * Static contract tests for the service worker source (public/sw.js).
 *
 * The file is read as text because it is plain browser JS (not part of the
 * Next.js bundle). next.config.ts injects the deployment id by string-replacing
 * the `__SW_CACHE_VERSION__` / `__SW_REQUIRED_MIN_VERSION__` placeholders, so
 * these tests pin the exact literals and the behaviours the registrar relies
 * on: versioned cache names, obsolete-cache eviction on activate, install
 * abort on precache failure, and the private-path network-only policy.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

function readServiceWorkerSource(): string {
  const candidates = [
    path.join(process.cwd(), 'public/sw.js'),
    path.join(process.cwd(), 'apps/web/public/sw.js'),
  ];
  const existing = candidates.find((candidate) => fs.existsSync(candidate));
  if (!existing) {
    throw new Error(`public/sw.js not found (looked in ${candidates.join(', ')})`);
  }
  return fs.readFileSync(existing, 'utf8');
}

const source = readServiceWorkerSource();

describe('service worker build-time versioning (#1197)', () => {
  it('defines CACHE_VERSION from the injectable placeholder literal', () => {
    expect(source).toContain(`const CACHE_VERSION = '__SW_CACHE_VERSION__';`);
  });

  it('defines REQUIRED_MIN_VERSION from the injectable placeholder literal', () => {
    expect(source).toContain(`const REQUIRED_MIN_VERSION = '__SW_REQUIRED_MIN_VERSION__';`);
  });

  it('does not ship a stale hardcoded cache version', () => {
    expect(source).not.toMatch(/const CACHE_VERSION = 'v\d*';/);
    expect(source).not.toMatch(/const REQUIRED_MIN_VERSION = '';/);
  });
});

describe('service worker cache policy (#1197)', () => {
  it('derives every cache name from CACHE_VERSION', () => {
    expect(source).toContain('`rentars-static-${CACHE_VERSION}`');
    expect(source).toContain('`rentars-runtime-${CACHE_VERSION}`');
    expect(source).toContain('`rentars-public-pages-${CACHE_VERSION}`');
    // No unversioned cache name may be opened directly.
    expect(source).not.toContain("'rentars-static'");
    expect(source).not.toContain("'rentars-runtime'");
    expect(source).not.toContain("'rentars-public-pages'");
  });

  it('deletes every cache outside the current versioned set on activate', () => {
    expect(source).toContain('caches.keys()');
    expect(source).toMatch(
      /name !== STATIC_CACHE[\s\S]*?name !== RUNTIME_CACHE[\s\S]*?name !== PUBLIC_PAGE_CACHE/,
    );
    expect(source).toMatch(/\.map\(\(name\) => caches\.delete\(name\)\)/);
    expect(source).toContain('clients.claim()');
  });

  it('aborts the install when precaching fails so the last version survives', () => {
    // The install handler must rethrow the precache failure — swallowing it
    // would activate a worker whose essential assets are missing.
    expect(source).toMatch(
      /addEventListener\('install'[\s\S]*?catch \(err\) \{[\s\S]*?throw err;[\s\S]*?\}\s*\}\)\(\)/,
    );
    expect(source).toContain('cache.addAll(STATIC_ASSETS)');
  });

  it('keeps the private-path network-only policy for booking and dashboard routes', () => {
    const privateBlock = source.match(/PRIVATE_PATH_PREFIXES = \[([\s\S]*?)\];/);
    expect(privateBlock).not.toBeNull();
    expect(privateBlock?.[1]).toContain("'/booking'");
    expect(privateBlock?.[1]).toContain("'/dashboard'");
    expect(source).toContain('isPrivatePath(url.pathname)');
    expect(source).toContain('networkOnly(request)');
  });

  it('still answers the page-level message contract', () => {
    expect(source).toContain("data.type === 'SKIP_WAITING'");
    expect(source).toContain("data.type === 'GET_VERSION'");
    expect(source).toMatch(/'PURGE_USER_CACHES'/);
    expect(source).toContain("'LOGOUT'");
    expect(source).toContain("'ACCOUNT_SWITCH'");
    // Version handshake: the reply carries the forced-reload decision.
    expect(source).toContain('forceReload: Boolean(REQUIRED_MIN_VERSION)');
  });
});
