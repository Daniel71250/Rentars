import { autoDeprecationHeaders } from '@/middleware/deprecation.middleware.js';
import { type Request, type Response, Router } from 'express';
import adminRoutes from './admin.routes.js';
import authRoutes from './auth.routes.js';
import blockRoutes from './block.routes.js';
import bookingRoutes from './booking.routes.js';
import calendarFeedRoutes from './calendarFeed.routes.js';
import clientErrorRoutes from './clientError.routes.js';
import emailWebhookRoutes from './emailWebhook.routes.js';
import exchangeRateRoutes from './exchangeRate.routes.js';
import followRoutes from './follow.routes.js';
import healthRoutes from './health.routes.js';
import readinessRoutes from './readiness.routes.js';
import hostRoutes from './host.routes.js';
import locationRoutes from './location.routes.js';
import messageRoutes from './message.routes.js';
import notificationRoutes from './notification.routes.js';
import paymentRoutes from './payment.routes.js';
import probeRoutes from './probe.routes.js';
import propertyRoutes from './property.routes.js';
import pushRoutes from './push.routes.js';
import reviewRoutes from './review.routes.js';
import savedSearchRoutes from './savedSearch.routes.js';
import policyRoutes from './policy.routes.js';
import privacyRoutes from './privacy.routes.js';
import supportRoutes from './support.routes.js';
import stellarRoutes from './stellar.routes.js';
import messageRoutes from './message.routes.js';

/**
 * Metadata describing how a route module is mounted.
 *
 * This is the single source of truth consumed by the OpenAPI drift check
 * (`scripts/check-openapi-drift.ts`) so the generated spec can be compared
 * against the actual route tree instead of a hand-maintained list.
 */
export interface MountedRouteModule {
  /** Mount prefix relative to the parent router (e.g. `/auth`). */
  prefix: string;
  /** The Express router mounted at `prefix`. */
  router: Router;
  /** API version the module is served under (`v1`, `v2`, or `unversioned`). */
  apiVersion: 'v1' | 'v2' | 'unversioned';
  /** Whether the deprecation header middleware applies to this module. */
  deprecationMiddleware: boolean;
}

const router = Router();

// ── Health Check ──────────────────────────────────────────────────────────────
//
// Lives at /health (no version prefix) so infrastructure probes (load
// balancers, Kubernetes liveness checks) never need to track the API version.
// See ./health.routes.ts for the check implementation.

router.use(healthRoutes);

/** Route modules mounted outside the versioned API surface. */
export const unversionedRouteModules: MountedRouteModule[] = [
  { prefix: '/', router: healthRoutes, apiVersion: 'unversioned', deprecationMiddleware: false },
];

// ── API v1 Routes ─────────────────────────────────────────────────────────────
//
// All public-facing application routes live under /api/v1.
// The autoDeprecationHeaders middleware runs first on every v1 request and
// injects Deprecation/Sunset headers for any endpoint listed in the registry
// (apps/backend/src/middleware/deprecation.middleware.ts).

const apiV1 = Router();

// Inject Deprecation/Sunset headers for registered deprecated endpoints.
apiV1.use(autoDeprecationHeaders);

/**
 * Route modules mounted under /api/v1.
 *
 * Order here is the mount order; the OpenAPI drift check walks this list to
 * verify every public route is documented with the correct method, path,
 * security and response contract.
 */
export const v1RouteModules: MountedRouteModule[] = [
  { prefix: '/auth', router: authRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/admin', router: adminRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/blocks', router: blockRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/client-errors', router: clientErrorRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/bookings', router: bookingRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/calendar', router: calendarFeedRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/email', router: emailWebhookRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/follows', router: followRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/host', router: hostRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/properties', router: propertyRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/locations', router: locationRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/reviews', router: reviewRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/notifications', router: notificationRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/payments', router: paymentRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/push', router: pushRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/probes', router: probeRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/exchange-rates', router: exchangeRateRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/saved-searches', router: savedSearchRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/policy', router: policyRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/privacy', router: privacyRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/support/cases', router: supportRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/stellar', router: stellarRoutes, apiVersion: 'v1', deprecationMiddleware: true },
  { prefix: '/', router: readinessRoutes, apiVersion: 'v1', deprecationMiddleware: true },
];

// Mount all route modules under /api/v1
for (const { prefix, router: routeModule } of v1RouteModules) {
  apiV1.use(prefix, routeModule);
}

router.use('/api/v1', apiV1);

// ── API v2 (future) ───────────────────────────────────────────────────────────
//
// When breaking changes are needed, introduce a new router here and mount it
// at /api/v2.  v1 continues to run alongside it during the deprecation window.
//
// Steps to introduce v2:
//   1. Create apps/backend/src/routes/v2/ with the new route modules.
//   2. Import and mount them on `apiV2` below.
//   3. Mark any superseded v1 endpoints as deprecated in DEPRECATED_ENDPOINTS
//      (deprecation.middleware.ts) with an appropriate Sunset date.
//   4. After the Sunset date has passed and traffic to the v1 endpoint is
//      confirmed to be zero, remove the v1 handler and the registry entry.
//
// See docs/api-versioning.md for the full policy.

const apiV2 = Router();

/**
 * GET /api/v2
 *
 * Placeholder that confirms v2 routing is wired correctly.
 * Replace this with real route modules as v2 endpoints are defined.
 */
apiV2.get('/', (_req: Request, res: Response) => {
  res.json({
    version: 'v2',
    status: 'coming_soon',
    message:
      'API v2 is not yet available. Please continue using /api/v1. ' +
      'See /docs for the versioning policy.',
  });
});

router.use('/api/v2', apiV2);

/** Route modules mounted under /api/v2 (currently only the placeholder). */
export const v2RouteModules: MountedRouteModule[] = [
  { prefix: '/', router: apiV2, apiVersion: 'v2', deprecationMiddleware: false },
];

/**
 * Full mount manifest for the API surface, used by the OpenAPI drift check
 * and spec generator. Each entry records the absolute mount path, the API
 * version and whether deprecation headers are applied.
 */
export const routeMountManifest: Array<{
  mountPath: string;
  apiVersion: MountedRouteModule['apiVersion'];
  deprecationMiddleware: boolean;
}> = [
  ...unversionedRouteModules.map((m) => ({
    mountPath: m.prefix,
    apiVersion: m.apiVersion,
    deprecationMiddleware: m.deprecationMiddleware,
  })),
  ...v1RouteModules.map((m) => ({
    mountPath: `/api/v1${m.prefix === '/' ? '' : m.prefix}`,
    apiVersion: m.apiVersion,
    deprecationMiddleware: m.deprecationMiddleware,
  })),
  ...v2RouteModules.map((m) => ({
    mountPath: `/api/v2${m.prefix === '/' ? '' : m.prefix}`,
    apiVersion: m.apiVersion,
    deprecationMiddleware: m.deprecationMiddleware,
  })),
];

export default router;
