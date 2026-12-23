/**
 * Bundle budget tests (#1199).
 *
 * Covers the pure helpers (parseSize units, per-route JS summation with fake
 * manifests/sizes, budget evaluation) plus the source-level lazy-loading
 * contract: Navbar defers its wallet affordances via next/dynamic and none of
 * the Stellar-facing modules import '@stellar/stellar-sdk' eagerly anymore.
 *
 * When a real Next.js build output exists (.next/build-manifest.json), the
 * live per-route table is computed and logged — budgets being exceeded never
 * fails this suite; the CI gate is BUNDLE_BUDGET_ENFORCE=1 in
 * scripts/check-bundle-size.ts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { parseSize, routeJsBytes, evaluateBudgets } from '@/lib/bundleBudget';

function repoRelative(...parts: string[]): string {
  return path.join(process.cwd(), ...parts);
}

function readSource(relativePath: string): string {
  return fs.readFileSync(repoRelative('src', relativePath), 'utf8');
}

describe('parseSize', () => {
  it('parses kb units', () => {
    expect(parseSize('250kb')).toBe(250);
    expect(parseSize('0.5kb')).toBeCloseTo(0.5);
  });

  it('parses mb units into kb', () => {
    expect(parseSize('1mb')).toBe(1024);
    expect(parseSize('1.5mb')).toBeCloseTo(1536);
  });

  it('is case-insensitive and tolerates surrounding spaces', () => {
    expect(parseSize('400KB')).toBe(400);
    expect(parseSize(' 2 Mb ')).toBe(2048);
  });

  it('rejects malformed size strings', () => {
    expect(() => parseSize('large')).toThrow();
    expect(() => parseSize('')).toThrow();
  });
});

describe('routeJsBytes', () => {
  const sizes: Record<string, number> = {
    'static/chunks/framework.js': 100 * 1024,
    'static/chunks/pages/index.js': 50 * 1024,
    'static/chunks/pages/search.js': 150 * 1024,
    'static/chunks/app/page.js': 40 * 1024,
    'static/css/app.css': 999 * 1024, // must be ignored
    'static/chunks/missing.js': -1, // must be skipped
  };
  const fileBytes = (entry: string): number => sizes[entry] ?? -1;

  it('sums a route’s JS chunks from the pages manifest', () => {
    const actuals = routeJsBytes(
      {
        pages: {
          '/': ['static/chunks/framework.js', 'static/chunks/pages/index.js'],
          '/search': ['static/chunks/framework.js', 'static/chunks/pages/search.js'],
        },
      },
      fileBytes,
    );

    expect(actuals['/']).toBe(150 * 1024);
    expect(actuals['/search']).toBe(250 * 1024);
  });

  it('merges pages and app manifests per route and ignores css/missing files', () => {
    const actuals = routeJsBytes(
      {
        pages: {
          '/': [
            'static/chunks/framework.js',
            'static/chunks/pages/index.js',
            'static/css/app.css',
            'static/chunks/missing.js',
          ],
        },
        app: {
          '/': ['static/chunks/app/page.js'],
          '/booking': ['static/chunks/pages/search.js', 'static/css/app.css'],
        },
      },
      fileBytes,
    );

    expect(actuals['/']).toBe(190 * 1024);
    expect(actuals['/booking']).toBe(150 * 1024);
    expect(Object.keys(actuals).sort()).toEqual(['/', '/booking']);
  });

  it('returns an empty map for empty manifests', () => {
    expect(routeJsBytes({}, fileBytes)).toEqual({});
    expect(routeJsBytes({ pages: {}, app: {} }, fileBytes)).toEqual({});
  });
});

describe('evaluateBudgets', () => {
  const budgets = [
    { route: '/', metrics: { bundleSize: { js: '250kb' } } },
    { route: '/search', metrics: { bundleSize: { js: '400kb' } } },
    { route: '/booking', metrics: { bundleSize: { js: '450kb' } } },
  ];

  it('flags a route whose actual size exceeds its budget', () => {
    const results = evaluateBudgets(
      {
        '/': 200 * 1024, // within
        '/search': 500 * 1024, // exceeded
      },
      budgets,
    );

    const byRoute = Object.fromEntries(results.map((r) => [r.route, r]));
    expect(byRoute['/'].exceeded).toBe(false);
    expect(byRoute['/'].budgetKb).toBe(250);
    expect(byRoute['/'].actualKb).toBeCloseTo(200, 0);
    expect(byRoute['/search'].exceeded).toBe(true);
    expect(byRoute['/search'].actualKb).toBeGreaterThan(byRoute['/search'].budgetKb);
  });

  it('reports unmeasured routes as 0kb rather than skipping them', () => {
    const results = evaluateBudgets({}, budgets);
    const booking = results.find((r) => r.route === '/booking');
    expect(booking).toBeDefined();
    expect(booking?.actualKb).toBe(0);
    expect(booking?.exceeded).toBe(false);
  });
});

describe('live build output (guarded)', () => {
  it('logs the per-route table when .next exists without failing on excess', () => {
    const buildManifestPath = repoRelative('.next/build-manifest.json');
    if (!fs.existsSync(buildManifestPath)) {
      return; // No build output in this environment — nothing to evaluate.
    }

    const manifests = JSON.parse(fs.readFileSync(buildManifestPath, 'utf8'));
    const fileBytes = (entry: string): number => {
      try {
        const stats = fs.statSync(repoRelative('.next', entry));
        return stats.isFile() ? stats.size : -1;
      } catch {
        return -1;
      }
    };

    const actuals = routeJsBytes(
      { pages: manifests.pages ?? {}, app: manifests.app ?? {} },
      fileBytes,
    );
    const budgetsPath = repoRelative('performance-budgets.json');
    const budgets = fs.existsSync(budgetsPath)
      ? (JSON.parse(fs.readFileSync(budgetsPath, 'utf8')).budgets ?? [])
      : [];

    const results = evaluateBudgets(actuals, budgets);
    const table = results
      .map(
        (r) =>
          `${r.route}: actual ${r.actualKb.toFixed(1)}kb / budget ${r.budgetKb}kb${
            r.exceeded ? ' (exceeded)' : ''
          }`,
      )
      .join('\n');
    // Visible in the Vitest output for baseline capture; never fails CI here.
    console.log(`[bundle-budget] live route table:\n${table}`);
    expect(Array.isArray(results)).toBe(true);
  });
});

describe('initial-route lazy-loading contract (#1199)', () => {
  it('Navbar defers its wallet affordances via next/dynamic', () => {
    const navbar = readSource('components/layout/Navbar.tsx');
    expect(navbar).toContain("from 'next/dynamic'");
    expect(navbar).toMatch(/dynamic\(/);
    expect(navbar).toContain('ssr: false');
    expect(navbar).toContain("import('@/components/wallet/WalletConnectButton')");
    expect(navbar).toContain("import('@/components/wallet/WalletStatusBadge')");
    // No eager wallet/barrel imports remain.
    expect(navbar).not.toContain("from '@/components/wallet'");
    expect(navbar).not.toMatch(/import \{ WalletConnectButton \}/);
  });

  it('keeps the Stellar SDK out of the eager module graph', () => {
    const lazyModules = [
      'lib/stellar.ts',
      'lib/stellar-transactions.ts',
      'services/wallet.service.ts',
      'hooks/useEscrowTransaction.ts',
    ];
    for (const relativePath of lazyModules) {
      const source = readSource(relativePath);
      expect(source).not.toMatch(
        /import \* as StellarSdk from '@stellar\/stellar-sdk';/,
      );
      expect(source).toContain("import('@stellar/stellar-sdk')");
    }
  });
});
