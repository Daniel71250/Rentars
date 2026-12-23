/**
 * Route-level bundle/startup budget helpers (#1199).
 *
 * Pure, framework-agnostic module: it computes and evaluates per-route JS
 * sizes from Next.js build manifests without touching Next.js itself, so it
 * can be imported both by scripts/check-bundle-size.ts (report + CI gate)
 * and by Vitest (src/tests/bundle-budget.test.ts).
 *
 * Attribution model (intentionally simple):
 *   A route's actual size is the summed byte size of the JS chunks the build
 *   manifests attribute to that route. Shared/framework chunks are listed by
 *   the manifests on every route that references them, so they are counted
 *   once per referencing route — an upper bound, never an undercount. CSS
 *   entries are excluded (a separate budget) and files missing from disk are
 *   skipped so a partial build cannot crash the report.
 */

export interface RouteManifests {
  /** `.next/build-manifest.json` — `pages` map of route → emitted files. */
  pages?: Record<string, string[]>;
  /** `.next/app-build-manifest.json` — App Router map of route → emitted files. */
  app?: Record<string, string[]>;
}

export interface RouteBudget {
  route: string;
  metrics: {
    bundleSize: { js: string };
    [key: string]: unknown;
  };
}

export interface RouteBudgetResult {
  route: string;
  actualKb: number;
  budgetKb: number;
  exceeded: boolean;
}

/**
 * Parse a budget size string into kilobytes.
 * Accepts `<n>kb` / `<n>mb` (case-insensitive) and bare numbers (kb).
 * Throws on anything else so a malformed budget fails loudly.
 */
export function parseSize(size: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(kb|mb)?$/i.exec(size.trim());
  if (!match) {
    throw new Error(`Invalid size format: ${size}`);
  }
  const value = Number.parseFloat(match[1]);
  const unit = (match[2] ?? 'kb').toLowerCase();
  return unit === 'mb' ? value * 1024 : value;
}

/** True when a manifest entry should be counted toward a route's JS bytes. */
function isCountedJsEntry(entry: string): boolean {
  if (entry.endsWith('.css')) return false;
  // Only JS-ish assets belong to the JS budget; ignore source maps and
  // anything else the manifests may list alongside route chunks.
  return /\.(js|mjs|cjs)$/.test(entry) || entry.startsWith('static/chunks/');
}

/**
 * Map each manifest route to the summed byte size of its JS chunks.
 *
 * `fileBytes` receives the manifest-relative entry (e.g.
 * `static/chunks/pages/index.js`) and returns its size in bytes; return a
 * negative number (or throw) for a missing file and it is skipped.
 */
export function routeJsBytes(
  manifests: RouteManifests,
  fileBytes: (entry: string) => number,
): Record<string, number> {
  const actuals: Record<string, number> = {};

  const manifestMaps = [manifests.pages, manifests.app];
  for (const manifestMap of manifestMaps) {
    if (!manifestMap) continue;
    for (const [route, entries] of Object.entries(manifestMap)) {
      if (!Array.isArray(entries)) continue;
      let total = actuals[route] ?? 0;
      for (const entry of entries) {
        if (typeof entry !== 'string' || !isCountedJsEntry(entry)) continue;
        let size: number;
        try {
          size = fileBytes(entry);
        } catch {
          continue;
        }
        if (!Number.isFinite(size) || size < 0) continue;
        total += size;
      }
      actuals[route] = total;
    }
  }

  return actuals;
}

/**
 * Compare per-route actual byte sizes against the JS budgets.
 *
 * `actuals` holds raw byte sizes per route (see routeJsBytes). Routes without
 * a measured actual are reported as 0kb rather than skipped, so a missing
 * manifest entry shows up in the report instead of silently passing.
 */
export function evaluateBudgets(
  actuals: Record<string, number>,
  budgets: Array<{ route: string; metrics: { bundleSize: { js: string } } }>,
): RouteBudgetResult[] {
  return budgets.map((budget) => {
    const budgetKb = parseSize(budget.metrics.bundleSize.js);
    const actualKb = (actuals[budget.route] ?? 0) / 1024;
    return {
      route: budget.route,
      actualKb: Math.round(actualKb * 10) / 10,
      budgetKb,
      exceeded: actualKb > budgetKb,
    };
  });
}

export default { parseSize, routeJsBytes, evaluateBudgets };
