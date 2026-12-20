import type { Request, Response } from 'express';
import { propertySchema, updatePropertySchema } from '@/validators/property.validator.js';
import type { ZodError } from 'zod';
import crypto from 'node:crypto';
import { recordPropertyView, getPropertyViewStats, getPropertyViewCount } from '@/services/propertyView.service.js';
import { isBot } from '@/utils/botDetection.js';

import {
  createProperty,
  deleteProperty,
  getAllProperties,
  getPropertyById,
  getPropertyBySlug,
  searchProperties,
  updateProperty,
  advancedSearch,
  duplicateProperty,
  getFeaturedProperties,
  setFeatured,
  clearFeatured,
  getPropertyVersionHistory,
  rollbackToVersion,
  FEATURED_CAP,
  type AdvancedSearchFilters,
  type Property,
} from '@/services/property.service.js';
import { trackSearch, getSearchSuggestions, getTrendingSearches, trackSuggestionEvent } from '@/services/searchAnalytics.service.js';
import { computeZeroResultSuggestions, getPriceHistogram } from '@/services/propertySearch.service.js';
import { supabase } from '@/config/supabase.js';
import { redactExactCoordinates, resolveLocationTier, markExactLocation } from '@/utils/locationPrivacy.js';
import type { AuthRequest } from '@/middleware/auth.middleware.js';
import { sendError, sendValidationError, type FieldErrors } from '@/utils/apiError.js';

// ─── Location-privacy helpers ─────────────────────────────────────────────────

/**
 * Apply location privacy to a single property.
 *
 * Precision tiers (see locationPrivacy.ts for full policy):
 *  - host    : property owner, platform admin, or moderator → exact coordinates
 *  - booking : tenant with Pending/Confirmed booking → exact coordinates
 *  - public  : everyone else → approximate coordinates (~500 m grid)
 */
async function applyLocationPrivacy(
  property: Property,
  viewerUserId: string | undefined,
  viewerRole: string | undefined,
): Promise<Record<string, unknown>> {
  const tier = await resolveLocationTier(
    property.id,
    property.owner_id,
    viewerUserId,
    viewerRole,
    supabase,
  );

  if (tier === 'host' || tier === 'booking') {
    return markExactLocation(property) as unknown as Record<string, unknown>;
  }

  return redactExactCoordinates(property as Property & { latitude?: number; longitude?: number }) as unknown as Record<string, unknown>;
}

/**
 * Apply location privacy to an array of properties.
 * For public list endpoints we always redact (no per-item check needed).
 */
function applyLocationPrivacyToList(properties: Property[]): Record<string, unknown>[] {
  return properties.map((p) =>
    redactPublicLocationResponse(p, { tier: 'public' }) as unknown as Record<string, unknown>,
  );
}

// ─── Controllers ──────────────────────────────────────────────────────────────

export async function getProperties(req: Request, res: Response): Promise<void> {
  const { city, country, min_price, max_price, bedrooms, min_bathrooms, property_type, status } = req.query;
  const pagination = (req as Request & { parsedPagination?: { page: number; pageSize: number } }).parsedPagination;
  const hasFilters = city || country || min_price || max_price || bedrooms || min_bathrooms || property_type || status;

  if (hasFilters) {
    // Parse and validate price bounds (#420)
    const parsedMinPrice = min_price !== undefined ? Number(min_price) : undefined;
    const parsedMaxPrice = max_price !== undefined ? Number(max_price) : undefined;

    if (parsedMinPrice !== undefined && (!Number.isFinite(parsedMinPrice) || parsedMinPrice < 0)) {
      sendValidationError(req, res, { min_price: ['min_price must be a non-negative number'] });
      return;
    }
    if (parsedMaxPrice !== undefined && (!Number.isFinite(parsedMaxPrice) || parsedMaxPrice < 0)) {
      sendValidationError(req, res, { max_price: ['max_price must be a non-negative number'] });
      return;
    }
    if (
      parsedMinPrice !== undefined &&
      parsedMaxPrice !== undefined &&
      parsedMinPrice > parsedMaxPrice
    ) {
      sendValidationError(req, res, { min_price: ['min_price must be less than or equal to max_price'] });
      return;
    }

    const result = await searchProperties({
      city: city as string | undefined,
      country: country as string | undefined,
      min_price: parsedMinPrice,
      max_price: parsedMaxPrice,
      bedrooms: bedrooms ? Number(bedrooms) : undefined,
      min_bathrooms: min_bathrooms ? Number(min_bathrooms) : undefined,
      property_type: property_type as string | undefined,
      status: status as string | undefined,
      page: pagination?.page ?? 1,
      pageSize: pagination?.pageSize ?? 20,
    });

    if (!result.success) {
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to search properties');
      return;
    }

    res.json({ ...result.data, data: applyLocationPrivacyToList(result.data.data) });
    return;
  }

  const result = await getAllProperties(pagination?.page ?? 1, pagination?.pageSize ?? 20);
  if (!result.success) {
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to load properties');
    return;
  }

  res.json({ ...result.data, data: applyLocationPrivacyToList(result.data.data) });
}

// ─── Featured ─────────────────────────────────────────────────────────────────

export async function getFeatured(req: Request, res: Response): Promise<void> {
  const result = await getFeaturedProperties(FEATURED_CAP);
  if (!result.success) {
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to load featured properties');
    return;
  }
  res.json(applyLocationPrivacyToList(result.data));
}

// ─── Single property ──────────────────────────────────────────────────────────

export async function getProperty(req: Request, res: Response): Promise<void> {
  const authReq = req as AuthRequest;
  const viewerUserId = authReq.userId;
  const viewerRole = authReq.user?.role;

  const result = await getPropertyById(req.params.id);
  if (!result.success) {
    sendError(req, res, 404, 'PROPERTY_NOT_FOUND', 'Property not found');
    return;
  }

  const masked = await applyLocationPrivacy(result.data, viewerUserId, viewerRole);
  res.json(masked);
}

/**
 * GET /api/v1/properties/by-slug/:slug
 *
 * Look up a property by its human-readable URL slug.
 * Returns the full property object (with location privacy applied).
 *
 * The frontend uses this endpoint to resolve slug-based URLs to a property,
 * and the response includes the canonical slug so the client can redirect
 * if the URL slug is stale.
 */
export async function getPropertyBySlugHandler(req: Request, res: Response): Promise<void> {
  const authReq = req as AuthRequest;
  const viewerUserId = authReq.userId;
  const viewerRole = authReq.user?.role;
  const { slug } = req.params;

  if (!slug) {
    sendValidationError(req, res, { slug: ['Slug is required'] });
    return;
  }

  const result = await getPropertyBySlug(slug);
  if (!result.success) {
    sendError(req, res, 404, 'PROPERTY_NOT_FOUND', 'Property not found');
    return;
  }

  const masked = await applyLocationPrivacy(result.data, viewerUserId, viewerRole);
  res.json(masked);
}

export async function createPropertyHandler(req: AuthRequest, res: Response): Promise<void> {
  // The same rules the web form enforces at each step. A direct API call must not bypass them (#920).
  const parsed = propertySchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(req, res, zodFieldErrors(parsed.error));
    return;
  }
  const result = await createProperty({ ...req.body, ...parsed.data });
  if (!result.success) {
    sendError(req, res, 400, 'PROPERTY_CREATE_FAILED', 'Unable to create property');
    return;
  }
  // Owner always gets exact coordinates on their own property
  res.status(201).json(result.data);
}

export async function updatePropertyHandler(req: AuthRequest, res: Response): Promise<void> {
  const parsed = updatePropertySchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(req, res, zodFieldErrors(parsed.error));
    return;
  }
  const result = await updateProperty(req.params.id, { ...req.body, ...parsed.data }, req.userId);
  if (!result.success) {
    sendError(req, res, 400, 'PROPERTY_UPDATE_FAILED', 'Unable to update property');
    return;
  }
  res.json(result.data);
}

/**
 * DELETE /api/v1/properties/:id
 *
 * Soft-deletes a listing. Only the owner or an administrator may do so, and a
 * listing with unfinished reservations is refused with 409
 * PROPERTY_HAS_ACTIVE_BOOKINGS. See docs/listing-lifecycle.md.
 */
export async function deletePropertyHandler(req: AuthRequest, res: Response): Promise<void> {
  const actorId = req.userId ?? req.user?.id;
  if (!actorId) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  const result = await deleteProperty(req.params.id, {
    id: actorId,
    role: req.user?.role,
  });
  if (!result.success) {
    const status = result.statusCode ?? 400;
    const code = result.code ?? (status === 404 ? 'PROPERTY_NOT_FOUND' : status === 403 ? 'FORBIDDEN' : 'PROPERTY_DELETE_FAILED');
    const message =
      status === 404
        ? 'Property not found'
        : status === 403
          ? 'You do not have permission to delete this property'
          : status === 409
            ? 'Property cannot be deleted while it has active bookings'
            : 'Unable to delete property';
    sendError(req, res, status, code, message);
    return;
  }
  res.status(204).send();
}

// ─── Bounds Search ───────────────────────────────────────────────────────────

/**
 * GET /api/v1/properties/search/bounds
 *
 * Returns properties whose coordinates fall within a map viewport bounding box.
 * Used by the map view to populate markers as the user pans or zooms.
 *
 * Query params: north, south, east, west (all required, decimal degrees)
 * Coordinates in the response are always redacted — map markers must use the
 * approximate_latitude / approximate_longitude fields from the privacy layer.
 */
/** Maximum viewport area (square degrees) accepted by a map query. */
const MAX_VIEWPORT_AREA_SQ_DEG = 100;

/** Quantise bounds so sub-pixel pans share one cache entry / result set. */
function quantizeBound(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export async function boundsSearchHandler(req: Request, res: Response): Promise<void> {
  const { north, south, east, west } = req.query;

  const parsedNorth = Number(north);
  const parsedSouth = Number(south);
  const parsedEast  = Number(east);
  const parsedWest  = Number(west);

  if (
    !Number.isFinite(parsedNorth) || !Number.isFinite(parsedSouth) ||
    !Number.isFinite(parsedEast)  || !Number.isFinite(parsedWest)
  ) {
    sendValidationError(req, res, {
      north: ['north, south, east, and west query params are required and must be numbers'],
    });
    return;
  }

  if (
    parsedSouth < -90 || parsedNorth > 90 ||
    parsedWest < -180 || parsedEast > 180 ||
    parsedWest >= parsedEast
  ) {
    sendValidationError(req, res, {
      bounds: ['Invalid viewport: latitude must be within [-90, 90], longitude within [-180, 180], and west must be less than east'],
    });
    return;
  }
  if (parsedSouth >= parsedNorth) {
    sendValidationError(req, res, { south: ['south must be less than north'] });
    return;
  }
  if ((parsedNorth - parsedSouth) * (parsedEast - parsedWest) > MAX_VIEWPORT_AREA_SQ_DEG) {
    sendValidationError(req, res, { bounds: ['Viewport is too large — zoom in before searching this area'] });
    return;
  }

  const bounds = {
    north: quantizeBound(parsedNorth),
    south: quantizeBound(parsedSouth),
    east: quantizeBound(parsedEast),
    west: quantizeBound(parsedWest),
  };

  // Viewport queries must honour the active filters, otherwise markers and the
  // visible list disagree whenever the user pans. These are the same validated
  // filters accepted by /search/advanced, plus the validated bounds.
  const rawTypes = req.query.property_types;
  const property_types = rawTypes
    ? (Array.isArray(rawTypes) ? (rawTypes as string[]) : [String(rawTypes)])
    : undefined;
  const VALID_TYPES = ['Apartment','House','Villa','Condo','Studio','Room','Townhouse','Cabin','Loft','Boat'];
  if (property_types?.some((t) => !VALID_TYPES.includes(t))) {
    sendValidationError(req, res, { property_types: ['Invalid property_types in viewport search'] });
    return;
  }
  const numericFilters: Record<string, number | undefined> = {};
  for (const key of ['min_price', 'max_price', 'bedrooms', 'min_bathrooms', 'guests'] as const) {
    const raw = req.query[key];
    if (raw !== undefined) {
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) {
        sendValidationError(req, res, { [key]: [`${key} must be a non-negative number`] });
        return;
      }
      numericFilters[key] = value;
    }
  }
  const amenities = req.query.amenities
    ? (Array.isArray(req.query.amenities)
        ? (req.query.amenities as string[]).map(String)
        : [String(req.query.amenities)])
    : undefined;

  const filters: AdvancedSearchFilters = {
    bounds,
    min_price: numericFilters.min_price,
    max_price: numericFilters.max_price,
    bedrooms: numericFilters.bedrooms,
    min_bathrooms: numericFilters.min_bathrooms,
    guests: numericFilters.guests,
    property_types,
    amenities,
    checkIn: req.query.checkIn as string | undefined,
    checkOut: req.query.checkOut as string | undefined,
    sortBy: req.query.sortBy as AdvancedSearchFilters['sortBy'],
    page: 1,
    limit: 200,
  };

  const result = await advancedSearch(filters);

  if (!result.success || !result.data) {
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to search properties');
    return;
  }

  // Map markers are public — always redact exact coordinates.
  const redacted = result.data.data.map((p) =>
    redactPublicLocationResponse(p, { tier: 'public' }) as unknown as Record<string, unknown>,
  );

  // Echo the exact query so callers never pair these markers with results
  // from a different viewport/filter combination.
  res.json({ data: redacted, count: redacted.length, bounds, filters });
}

// ─── Advanced Search ──────────────────────────────────────────────────────────

export async function advancedSearchHandler(req: Request, res: Response): Promise<void> {
  // Parse property_types: supports ?property_types=Apartment&property_types=House
  const rawTypes = req.query.property_types;
  const property_types: string[] | undefined = rawTypes
    ? (Array.isArray(rawTypes) ? (rawTypes as string[]) : [rawTypes as string])
    : undefined;

  // Validate property_types if provided
  const VALID_TYPES = ['Apartment','House','Villa','Condo','Studio','Room','Townhouse','Cabin','Loft','Boat'];
  if (property_types) {
    const invalid = property_types.filter((t) => !VALID_TYPES.includes(t));
    if (invalid.length > 0) {
      sendValidationError(req, res, {
        property_types: [`Invalid property_types: ${invalid.join(', ')}. Valid values: ${VALID_TYPES.join(', ')}`],
      });
      return;
    }
  }

  // Validate min_bathrooms
  const min_bathrooms_raw = req.query.min_bathrooms ? Number(req.query.min_bathrooms) : undefined;
  if (min_bathrooms_raw !== undefined && (isNaN(min_bathrooms_raw) || min_bathrooms_raw < 0)) {
    sendValidationError(req, res, { min_bathrooms: ['min_bathrooms must be a non-negative number'] });
    return;
  }

  // Validate guests (#944): the same guest-count range enforced at listing
  // creation, quote, and booking creation. Zero, negative, non-integer, and
  // non-numeric values fail explicitly instead of being coerced to a default.
  const guests_raw = req.query.guests !== undefined ? Number(req.query.guests) : undefined;
  if (
    guests_raw !== undefined &&
    (!Number.isInteger(guests_raw) || guests_raw < MIN_GUESTS || guests_raw > MAX_GUESTS)
  ) {
    sendValidationError(
      req,
      res,
      { guests: [`guests must be an integer between ${MIN_GUESTS} and ${MAX_GUESTS}`] },
      'INVALID_GUEST_COUNT',
    );
    return;
  }

  const filters: AdvancedSearchFilters = {
    query: req.query.q as string,
    city: req.query.city as string,
    country: req.query.country as string,
    min_price: req.query.min_price ? Number(req.query.min_price) : undefined,
    max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
    bedrooms: req.query.bedrooms ? Number(req.query.bedrooms) : undefined,
    min_bathrooms: min_bathrooms_raw,
    property_types,
    guests: guests_raw,
    amenities: req.query.amenities
      ? Array.isArray(req.query.amenities)
        ? (req.query.amenities as string[])
        : [req.query.amenities as string]
      : undefined,
    latitude: req.query.latitude ? Number(req.query.latitude) : undefined,
    longitude: req.query.longitude ? Number(req.query.longitude) : undefined,
    radius_km: req.query.radius_km ? Number(req.query.radius_km) : undefined,
    checkIn: req.query.checkIn as string,
    checkOut: req.query.checkOut as string,
    sortBy: req.query.sortBy as AdvancedSearchFilters['sortBy'],
    page: req.query.page ? Number(req.query.page) : 1,
    limit: req.query.limit ? Number(req.query.limit) : 20,
  };

  // Cursors are bound to the filter snapshot and sort mode. Invalid or stale
  // cursors are a client error, never a silently different result page.
  const cursorParam = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
  const filterFingerprint = searchFilterFingerprint(filters as unknown as Record<string, unknown>);
  const cursorValidation = validateSearchCursor(cursorParam, filters.sortBy, filterFingerprint);
  if (!cursorValidation.ok) {
    sendValidationError(req, res, { cursor: [cursorValidation.error] }, 'INVALID_SEARCH_CURSOR');
    return;
  }

  const result = await advancedSearch(filters);
  if (!result.success) {
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to search properties');
    return;
  }

  const lastRow = result.data.data[result.data.data.length - 1] as unknown as Record<string, unknown> | undefined;
  const nextCursor = lastRow
    ? searchCursorAfterRow(lastRow, filters.sortBy, filterFingerprint)
    : null;

  const viewerId = (req as AuthRequest).userId;
  const { data: resultData, total, page: resultPage, limit: resultLimit, hasMore } = result.data;

  await trackSearch(filters.query || '', resultData.length, viewerId, filters);

  // Compute histogram server-side (price filter excluded) — run in parallel with redaction
  const [histogramResult] = await Promise.all([
    getPriceHistogram(filters).catch(() => null),
  ]);

  // Search results are always public — redact coordinates
  const redacted = resultData.map((p) =>
    redactPublicLocationResponse(p, { tier: 'public' }) as unknown as Record<string, unknown>,
  );

  if (redacted.length === 0) {
    const suggestions = await computeZeroResultSuggestions(filters);
    if (suggestions.length > 0) {
      trackSuggestionEvent('offered', suggestions.map((s) => s.type).join(','), filters.query, viewerId).catch(() => {});
    }
    res.json({ data: redacted, count: 0, page: filters.page, nextCursor, histogram: histogramResult, _suggestions: suggestions });
    return;
  }

  res.json({ data: redacted, count: redacted.length, page: filters.page, nextCursor, histogram: histogramResult });
}

export async function searchSuggestionsHandler(req: Request, res: Response): Promise<void> {
  const prefix = req.query.q as string;
  const limit = req.query.limit ? Number(req.query.limit) : 10;

  const result = await getSearchSuggestions(prefix, limit);
  if (!result.success) {
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to load search suggestions');
    return;
  }
  res.json(result.data);
}

export async function trendingSearchesHandler(req: Request, res: Response): Promise<void> {
  const result = await getTrendingSearches(10);
  if (!result.success) {
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to load trending searches');
    return;
  }
  res.json(result.data);
}

/**
 * POST /api/v1/properties/search/suggestion-accepted
 *
 * Called by the UI when a user clicks a zero-result relaxed-filter suggestion.
 * Body: { suggestion_type, original_query? }
 */
export async function trackSuggestionAcceptedHandler(req: Request, res: Response): Promise<void> {
  const { suggestion_type, original_query } = req.body ?? {};
  if (!suggestion_type || typeof suggestion_type !== 'string') {
    sendValidationError(req, res, { suggestion_type: ['suggestion_type is required'] });
    return;
  }
  const viewerId = (req as AuthRequest).userId;
  trackSuggestionEvent('accepted', suggestion_type, original_query, viewerId).catch(() => {});
  res.status(204).send();
}

// ─── Availability ─────────────────────────────────────────────────────────────

// ─── Duplicate ────────────────────────────────────────────────────────────────

export async function duplicatePropertyHandler(req: AuthRequest, res: Response): Promise<void> {
  const requesterId = req.userId;
  if (!requesterId) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  const copyImages = req.query.copyImages === 'true';
  const result = await duplicateProperty(req.params.id, requesterId, { copyImages });

  if (!result.success) {
    const status = result.error?.startsWith('Forbidden')
      ? 403
      : result.error === 'Property not found'
        ? 404
        : 400;
    const code = status === 403 ? 'FORBIDDEN' : status === 404 ? 'PROPERTY_NOT_FOUND' : 'PROPERTY_DUPLICATE_FAILED';
    const message =
      status === 403
        ? 'You do not have permission to duplicate this property'
        : status === 404
          ? 'Property not found'
          : 'Unable to duplicate property';
    sendError(req, res, status, code, message);
    return;
  }

  res.status(201).json(result.data);
}

// ─── Property view tracking ───────────────────────────────────────────────────

/**
 * POST /api/v1/properties/:id/view
 *
 * Records a deduplicated property view. Called by the frontend when the
 * property detail page loads.  No auth required — anonymous views are
 * tracked via a fingerprint derived from the request.
 */
export async function recordViewHandler(req: Request, res: Response): Promise<void> {
  const userAgent = req.headers['user-agent'];

  // Silently succeed for bots — no need to return an error
  if (isBot(userAgent)) {
    res.status(204).send();
    return;
  }

  const authUser = (req as Request & { user?: { id: string } }).user;
  const userId   = authUser?.id;

  // Anonymous fingerprint: hash of IP + UA (no PII stored directly)
  const ip  = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim()
              ?? req.socket?.remoteAddress
              ?? 'unknown';
  const fingerprint = !userId
    ? crypto.createHash('sha256').update(`${ip}:${userAgent ?? ''}`).digest('hex').slice(0, 16)
    : undefined;

  // ipHash stored for analytics — hash the IP separately
  const ipHash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16);

  const result = await recordPropertyView({
    propertyId:  req.params.id,
    userId,
    fingerprint,
    userAgent,
    ipHash,
  });

  if (!result.success) {
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to record property view');
    return;
  }

  res.status(204).send();
}

/**
 * GET /api/v1/properties/:id/views
 *
 * Returns the view count and daily breakdown for the property.
 * Only accessible by the property's owner (host).
 */
export async function getViewStatsHandler(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;
  if (!authUser) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  // Ownership check
  const propResult = await getPropertyById(req.params.id);
  if (!propResult.success || !propResult.data) {
    sendError(req, res, 404, 'PROPERTY_NOT_FOUND', 'Property not found');
    return;
  }
  if (propResult.data.owner_id !== authUser.id) {
    sendError(req, res, 403, 'FORBIDDEN', 'Only the property owner can view stats');
    return;
  }

  const days   = req.query.days ? Number(req.query.days) : 30;
  const result = await getPropertyViewStats(req.params.id, days);

  if (!result.success) {
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to load property view stats');
    return;
  }

  // Also include the denormalized total from the property row
  const countResult = await getPropertyViewCount(req.params.id);
  const totalFromProperty = countResult.success ? countResult.data?.viewCount : undefined;

  res.json({ ...result.data, totalFromProperty });
}

// ─── Occupancy heatmap ────────────────────────────────────────────────────────

import { getOccupancyHeatmap } from '@/services/occupancy.service.js';
import { MIN_GUESTS, MAX_GUESTS } from '@/validators/guestCount.js';

function zodFieldErrors(error: ZodError): FieldErrors {
  const fields: FieldErrors = {};
  for (const issue of error.issues) {
    const key = issue.path.join('.') || '_';
    (fields[key] ??= []).push(issue.message);
  }
  return fields;
}

/**
 * GET /api/v1/properties/:id/occupancy-heatmap
 *
 * Returns daily booked/blocked/available status over a selectable horizon.
 * Host-only: only the property owner may call this.
 *
 * Query params:
 *   from  - ISO date (YYYY-MM-DD), defaults to today
 *   to    - ISO date (YYYY-MM-DD), defaults to 3 months from today
 */
export async function getOccupancyHeatmapHandler(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;
  if (!authUser) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  // Ownership check
  const propResult = await getPropertyById(req.params.id);
  if (!propResult.success || !propResult.data) {
    sendError(req, res, 404, 'PROPERTY_NOT_FOUND', 'Property not found');
    return;
  }
  if (propResult.data.owner_id !== authUser.id) {
    sendError(req, res, 403, 'FORBIDDEN', 'Only the property owner can view occupancy data');
    return;
  }

  // Default horizon: today → +90 days
  const todayStr = new Date().toISOString().slice(0, 10);
  const defaultTo = (() => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + 90);
    return d.toISOString().slice(0, 10);
  })();

  const from = (req.query.from as string | undefined) ?? todayStr;
  const to   = (req.query.to   as string | undefined) ?? defaultTo;

  const result = await getOccupancyHeatmap(req.params.id, from, to);

  if (!result.success) {
    const isClientError = result.error?.includes('required') || result.error?.includes('Invalid');
    if (isClientError) {
      sendValidationError(req, res, { range: [result.error ?? 'Invalid date range'] }, 'INVALID_DATE_RANGE');
      return;
    }
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to load occupancy data');
    return;
  }

  res.json(result.data);
}

// ─── Draft Management ─────────────────────────────────────────────────────────

export async function createDraftHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  const { title } = req.body;
  if (!title || typeof title !== 'string') {
    sendValidationError(req, res, { title: ['Title is required'] });
    return;
  }

  const { createDraftProperty } = await import('../services/property.service.js');
  const result = await createDraftProperty(userId, title);

  if (!result.success) {
    sendError(req, res, 400, 'DRAFT_CREATE_FAILED', 'Unable to create draft');
    return;
  }

  res.status(201).json(result.data);
}

export async function getHostDraftsHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  const { getHostDrafts, getDraftCompletionStatus } = await import('../services/property.service.js');
  const result = await getHostDrafts(userId);

  if (!result.success) {
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to load drafts');
    return;
  }

  const draftsWithStatus = result.data.map((draft) => ({
    ...draft,
    completion: getDraftCompletionStatus(draft),
  }));

  res.json(draftsWithStatus);
}

export async function publishDraftHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  const { publishDraft } = await import('../services/property.service.js');
  const result = await publishDraft(userId, req.params.id);

  if (!result.success) {
    const status = result.statusCode ?? 400;
    const code =
      status === 404 ? 'PROPERTY_NOT_FOUND' : status === 403 ? 'FORBIDDEN' : status === 409 ? 'CONFLICT' : 'DRAFT_PUBLISH_FAILED';
    const message =
      status === 404
        ? 'Property not found'
        : status === 403
          ? 'You do not have permission to publish this draft'
          : status === 409
            ? 'Draft cannot be published in its current state'
            : 'Unable to publish draft';
    sendError(req, res, status, code, message);
    return;
  }

  res.json(result.data);
}

/**
 * GET /api/v1/properties/:id/draft
 *
 * Resume an unfinished listing. Owner-only.
 */
export async function getDraftHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  const { getDraftProperty } = await import('../services/property.service.js');
  const result = await getDraftProperty(userId, req.params.id as string);

  if (!result.success) {
    const status = result.statusCode ?? 400;
    const code = status === 404 ? 'PROPERTY_NOT_FOUND' : status === 403 ? 'FORBIDDEN' : 'DRAFT_FETCH_FAILED';
    const message =
      status === 404
        ? 'Property not found'
        : status === 403
          ? 'You do not have permission to view this draft'
          : 'Unable to load draft';
    sendError(req, res, status, code, message);
    return;
  }

  res.json(result.data);
}

/**
 * PATCH /api/v1/properties/:id/draft
 *
 * Autosave draft fields. Send `expected_updated_at` (the `updated_at` from the
 * last read) to get a 409 with the current draft instead of overwriting a newer edit.
 */
export async function updateDraftHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  const { expected_updated_at, ...patch } = (req.body ?? {}) as Record<string, unknown> & {
    expected_updated_at?: unknown;
  };

  if (expected_updated_at !== undefined && typeof expected_updated_at !== 'string') {
    sendValidationError(req, res, { expected_updated_at: ['expected_updated_at must be an ISO timestamp string'] });
    return;
  }

  const { updateDraftProperty } = await import('../services/property.service.js');
  const result = await updateDraftProperty(
    userId,
    req.params.id as string,
    patch,
    expected_updated_at as string | undefined,
  );

  if (!result.success) {
    const status = result.statusCode ?? 400;
    const code = result.conflict
      ? 'DRAFT_CONFLICT'
      : status === 404
        ? 'PROPERTY_NOT_FOUND'
        : status === 403
          ? 'FORBIDDEN'
          : 'DRAFT_UPDATE_FAILED';
    const message = result.conflict
      ? 'Draft was modified by another request'
      : status === 404
        ? 'Property not found'
        : status === 403
          ? 'You do not have permission to update this draft'
          : 'Unable to update draft';
    sendError(req, res, status, code, message, result.conflict ? { details: { current: result.data } } : undefined);
    return;
  }

  res.json(result.data);
}

// ─── Version history ──────────────────────────────────────────────────────────

/**
 * GET /api/v1/properties/:id/versions
 *
 * Returns the version history for a property, newest first.
 * Only the property owner and platform admins may access this.
 */
export async function getPropertyVersionsHandler(req: AuthRequest, res: Response): Promise<void> {
  const viewerId = req.userId;
  if (!viewerId) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  const propertyResult = await getPropertyById(req.params.id);
  if (!propertyResult.success || !propertyResult.data) {
    sendError(req, res, 404, 'PROPERTY_NOT_FOUND', 'Property not found');
    return;
  }

  const isOwner = propertyResult.data.owner_id === viewerId;
  const isAdmin = ['admin', 'moderator'].includes((req as AuthRequest & { user?: { role?: string } }).user?.role ?? '');

  if (!isOwner && !isAdmin) {
    sendError(req, res, 403, 'FORBIDDEN', 'Only the property owner or an admin may view version history');
    return;
  }

  const limit = req.query.limit ? Math.min(Number(req.query.limit), 100) : 50;
  const result = await getPropertyVersionHistory(req.params.id, limit);

  if (!result.success) {
    sendError(req, res, 500, 'INTERNAL_ERROR', 'Unable to load version history');
    return;
  }

  res.json(result.data);
}

/**
 * GET /api/v1/properties/:id/publish-readiness
 *
 * Returns the publish readiness status for a draft property. Owner-only.
 * Response: { ready: boolean; missingFields: string[]; imageCount: number }
 */
export async function getPublishReadinessHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    sendError(req, res, 401, 'AUTH_REQUIRED', 'Authentication required');
    return;
  }

  const propertyId = req.params.id as string;

  const { supabase: supabaseClient } = await import('../config/supabase.js');

  // Verify ownership
  const { data: property, error: propError } = await supabaseClient
    .from('properties')
    .select('*')
    .eq('id', propertyId)
    .eq('owner_id', userId)
    .maybeSingle();

  if (propError || !property) {
    res.status(404).json({ error: 'Property not found' });
    return;
  }

  const { count: imageCount } = await supabaseClient
    .from('property_images')
    .select('id', { count: 'exact', head: true })
    .eq('property_id', propertyId)
    .in('moderation_status', ['pending', 'approved']);

  const { getPublishReadiness } = await import('../services/property.service.js');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const readiness = getPublishReadiness(property as any, imageCount ?? 0);

  res.json({
    ready: readiness.ready,
    missingFields: readiness.missingFields,
    imageCount: imageCount ?? 0,
  });
}

/**
 * POST /api/v1/properties/:id/versions/:versionId/rollback
 *
 * Restore a property to a prior version.  Creates a new version record rather
 * than mutating history.  Only the property owner may roll back.
 */
export async function rollbackPropertyVersionHandler(req: AuthRequest, res: Response): Promise<void> {
  const actorId = req.userId;
  if (!actorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await rollbackToVersion(req.params.id, req.params.versionId, actorId);

  if (!result.success) {
    const statusCode = result.statusCode ?? (result.error?.startsWith('Forbidden') ? 403 : 400);
    res.status(statusCode).json({ error: result.error });
    return;
  }

  res.json(result.data);
}
