#!/usr/bin/env node
/**
 * Bundle size checker — compares Next.js build output against performance budgets.
 *
 * Usage:
 *   yarn build && yarn bundle:check   (or: node scripts/check-bundle-size.ts)
 *
 * Per-route JS sizes come from .next/build-manifest.json (Pages Router) and
 * .next/app-build-manifest.json (App Router); shared/framework chunks listed
 * on every referencing route are therefore counted per route — an upper
 * bound. The per-route table is printed and written to bundle-report.json.
 *
 * Exit codes:
 *   0 — no build output present, or every route is within budget;
 *   1 — a budget is exceeded AND BUNDLE_BUDGET_ENFORCE=1 (CI gate).
 *       Without the env var, excess is reported as a warning only.
 */

import fs from 'fs';
import path from 'path';
import {
  parseSize,
  routeJsBytes,
  evaluateBudgets,
  type RouteBudget,
  type RouteBudgetResult,
  type RouteManifests,
} from '../src/lib/bundleBudget';

interface BudgetConfig {
  budgets: RouteBudget[];
  [key: string]: unknown;
}

function readJsonFile(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

/**
 * The App Router manifest maps route → files but also carries bookkeeping
 * keys (e.g. `sortedPages`); keep only route → string[] entries.
 */
function appManifestRoutes(raw: Record<string, unknown>): Record<string, string[]> {
  const routes: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      routes[key] = value.filter((entry): entry is string => typeof entry === 'string');
    }
  }
  return routes;
}

function formatKb(kb: number): string {
  return `${kb.toFixed(1)}kb`;
}

function checkBundleSize(): void {
  const root = process.cwd();
  const budgetPath = path.join(root, 'performance-budgets.json');
  const pagesManifestPath = path.join(root, '.next/build-manifest.json');
  const appManifestPath = path.join(root, '.next/app-build-manifest.json');

  if (!fs.existsSync(budgetPath)) {
    console.error('❌ performance-budgets.json not found');
    process.exitCode = 1;
    return;
  }

  if (!fs.existsSync(pagesManifestPath) && !fs.existsSync(appManifestPath)) {
    // No build output (lint/type pipelines, fresh clones) — nothing to check.
    console.log('ℹ️  No .next build output exists — bundle budgets were not evaluated.');
    return;
  }

  const config = readJsonFile(budgetPath) as unknown as BudgetConfig;
  const budgets = Array.isArray(config.budgets) ? config.budgets : [];

  const manifests: RouteManifests = {};
  if (fs.existsSync(pagesManifestPath)) {
    const pagesManifest = readJsonFile(pagesManifestPath);
    const pages = pagesManifest.pages;
    if (pages && typeof pages === 'object') {
      manifests.pages = appManifestRoutes(pages as Record<string, unknown>);
    }
  }
  if (fs.existsSync(appManifestPath)) {
    manifests.app = appManifestRoutes(readJsonFile(appManifestPath));
  }

  const fileBytes = (entry: string): number => {
    try {
      const stats = fs.statSync(path.join(root, '.next', entry));
      return stats.isFile() ? stats.size : -1;
    } catch {
      return -1;
    }
  };

  const actuals = routeJsBytes(manifests, fileBytes);
  const results: RouteBudgetResult[] = evaluateBudgets(actuals, budgets);

  console.log('\n📦 Bundle Size Budget Check\n');
  console.log('━'.repeat(80));
  console.log(
    `${'route'.padEnd(24)}${'actual (js)'.padStart(14)}${'budget (js)'.padStart(14)}   status`,
  );
  console.log('─'.repeat(80));

  for (const result of results) {
    const status = result.exceeded ? '❌ exceeded' : '✅ within budget';
    console.log(
      `${result.route.padEnd(24)}${formatKb(result.actualKb).padStart(14)}${formatKb(
        result.budgetKb,
      ).padStart(14)}   ${status}`,
    );
  }

  console.log('─'.repeat(80));

  // Machine-readable report for CI artefacts and trend dashboards.
  const report = {
    generatedAt: new Date().toISOString(),
    enforcement: process.env.BUNDLE_BUDGET_ENFORCE === '1' ? 'enforce' : 'warn',
    attribution:
      'Per-route JS bytes from .next/build-manifest.json + .next/app-build-manifest.json; shared chunks counted per referencing route (upper bound).',
    routes: results,
  };
  try {
    fs.writeFileSync(path.join(root, 'bundle-report.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log('\n📝 Per-route table written to bundle-report.json');
  } catch (err) {
    console.warn('⚠️  Failed to write bundle-report.json:', err);
  }

  const exceededRoutes = results.filter((result) => result.exceeded);
  if (exceededRoutes.length === 0) {
    console.log('\n✅ All route bundles within budget');
    return;
  }

  console.log(
    `\n⚠️  ${exceededRoutes.length} route(s) exceed their JS budget (upper-bound attribution):`,
  );
  for (const route of exceededRoutes) {
    console.log(
      `   ${route.route}: ${formatKb(route.actualKb)} actual vs ${formatKb(route.budgetKb)} budget`,
    );
  }

  if (process.env.BUNDLE_BUDGET_ENFORCE === '1') {
    console.log('\n❌ BUNDLE_BUDGET_ENFORCE=1 — failing the build');
    process.exitCode = 1;
  } else {
    console.log('\nℹ️  Warning only — set BUNDLE_BUDGET_ENFORCE=1 to fail CI on excess');
  }
}

// Run when executed directly (not when imported by tests).
const invokedDirectly = Boolean(
  process.argv[1] && process.argv[1].includes('check-bundle-size'),
);
if (invokedDirectly) {
  checkBundleSize();
}

export { parseSize, checkBundleSize };
