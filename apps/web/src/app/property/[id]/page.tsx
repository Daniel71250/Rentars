/**
 * Property detail page — handles both slug-based and UUID-based URLs.
 *
 * URL patterns accepted:
 *   /property/cozy-loft-downtown-paris-a1b2c3   ← canonical slug URL
 *   /property/a1b2c3d4-xxxx-xxxx-xxxx-xxxxxxxxxxxx  ← legacy UUID URL (redirected)
 *
 * Canonicalization logic:
 *   1. Try to fetch the property by the segment value as a slug.
 *   2. If that 404s, fall back to fetching by UUID (legacy links).
 *   3. Once the property is found, if the URL segment does not exactly match
 *      the property's canonical slug → 301 redirect to the slug URL.
 *   4. The <link rel="canonical"> always points to the slug URL.
 */

import type { Metadata } from 'next';
import { notFound, permanentRedirect } from 'next/navigation';
import { cache } from 'react';
import PropertyDetail from '@/components/features/properties/PropertyDetail';
import type { Property } from '@/types/property';

/**
 * Responsive contract for the property detail page (see docs/design-system/responsive.md):
 *   narrow  < 640px   — single column; gallery → calendar → summary stacked; booking CTA
 *                       sticky at the bottom of the viewport; secondary summaries
 *                       (booking summary, map, filters) collapsed into disclosures.
 *   medium  640–1024px — two columns; gallery full width, calendar + summary side by side.
 *   wide    > 1024px  — three columns; gallery, calendar and sticky summary rail.
 *
 * The page shell below enforces `overflow-x-hidden` and `min-w-0` so no child can
 * introduce horizontal scrolling at narrow widths. It also reserves bottom padding
 * on narrow viewports so the sticky booking CTA never covers the last piece of
 * content, and exposes the responsive contract to children via data attributes
 * that the visual-regression stories key off.
 */

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

// Static 1200×630 placeholder used for OG/Twitter previews and JSON-LD image
// when a property has no photos of its own.
const FALLBACK_OG_IMAGE = '/og-fallback.svg';

function getSiteUrl() {
  return process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3001';
}

/** Guarantees an absolute URL so social crawlers (which don't resolve relative paths) can fetch the image. */
export function toAbsoluteUrl(url: string | undefined, siteUrl: string): string | undefined {
  if (!url) return undefined;
  if (/^https?:\/\//i.test(url)) return url;
  return `${siteUrl}${url.startsWith('/') ? '' : '/'}${url}`;
}

/**
 * Absolute, crawler-fetchable image URLs for a property.
 *
 * Tolerates both canonical image objects (`{ url }`) and legacy plain-string
 * rows so older API payloads and fixtures keep working. Always falls back to
 * the static OG placeholder so crawlers never see an empty/relative image.
 */
export function propertyImageUrls(
  property: { images?: Array<string | { url?: string }> | null },
  siteUrl: string,
): string[] {
  const urls = (property.images ?? [])
    .map((img) => (typeof img === 'string' ? img : img?.url))
    .filter((u): u is string => typeof u === 'string' && u.length > 0)
    .map((u) => toAbsoluteUrl(u, siteUrl))
    .filter((u): u is string => typeof u === 'string');

  return urls.length > 0 ? urls : [`${siteUrl}${FALLBACK_OG_IMAGE}`];
}

/** Listing is indexable only when it is published and not privacy-restricted. */
function isIndexable(property: FullProperty): boolean {
  return Boolean(property && property.status !== 'draft' && property.status !== 'deleted' && property.status !== 'private');
}

/** Strips markup and truncates on a word boundary so meta descriptions stay within crawler limits. */
function sanitizeDescription(text: string, maxLength = 140): string {
  const plain = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (plain.length <= maxLength) return plain;
  return `${plain.slice(0, maxLength).trimEnd()}…`;
}

// ─── Data fetching ────────────────────────────────────────────────────────────

type FullProperty = Property & {
  amenities?: string[];
  description_full?: string;
  host_name?: string;
  host_id?: string;
  host_image?: string;
  reviews?: Array<{ id: string; author: string; rating: number; comment: string; date: string }>;
  average_rating?: number;
  review_count?: number;
  blocked_dates?: string[];
  latitude?: number;
  longitude?: number;
  city?: string;
  country?: string;
  address?: string;
  // House rules
  pets_allowed?: boolean;
  smoking_allowed?: boolean;
  events_allowed?: boolean;
  quiet_hours_start?: string | null;
  quiet_hours_end?: string | null;
  additional_rules?: string | null;
};

/**
 * Resolve a URL segment to a property.
 *
 * Strategy:
 *  1. Try the segment as a slug (GET /api/v1/properties/by-slug/:slug).
 *  2. If that fails, try as a UUID (GET /api/v1/properties/:id).
 *
 * Returns null if neither lookup succeeds.
 *
 * Wrapped in React `cache` so generateMetadata and the page component share a
 * single fetch per request instead of duplicating backend lookups.
 */
const resolveProperty = cache(async (segment: string): Promise<FullProperty | null> => {
  // Attempt slug lookup first
  const slugRes = await fetch(
    `${API_URL}/api/v1/properties/by-slug/${encodeURIComponent(segment)}`,
    { cache: 'no-store' },
  );
  if (slugRes.ok) {
    return (await slugRes.json()) as FullProperty;
  }

  // Fallback: UUID lookup (legacy links / direct id references)
  const idRes = await fetch(
    `${API_URL}/api/v1/properties/${encodeURIComponent(segment)}`,
    { cache: 'no-store' },
  );
  if (idRes.ok) {
    return (await idRes.json()) as FullProperty;
  }

  return null;
});

// ─── Metadata ─────────────────────────────────────────────────────────────────

export async function generateMetadata({
  params,
}: {
  params: { id: string };
}): Promise<Metadata> {
  const property = await resolveProperty(params.id);
  const siteUrl  = getSiteUrl();

  // Draft, deleted, and private properties must never be indexed: emit a
  // robots noindex directive and no canonical/OG signals at all.
  if (!property || !isIndexable(property)) {
    return {
      title: 'Property — Rentars',
      robots: { index: false, follow: false },
    };
  }

  // Canonical URL always uses the slug when available
  const canonicalSlug = property.slug ?? property.id;
  const canonicalUrl  = `${siteUrl}/property/${canonicalSlug}`;

  const title = `${property.title}${property.location ? ` in ${property.location}` : ''} — Rentars`;

  const rawDescription =
    property.description_full || property.description || 'Book your stay on Rentars.';
  const priceLine =
    typeof property.price_per_night === 'number' ? `$${property.price_per_night}/night` : undefined;
  const description = [sanitizeDescription(rawDescription), priceLine].filter(Boolean).join(' · ');

  // Always an absolute URL (property photo or the static OG placeholder).
  const ogImage = propertyImageUrls(property, siteUrl)[0];

  return {
    title,
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      title,
      description,
      url: canonicalUrl,
      images: [{ url: ogImage, width: 1200, height: 630, alt: title }],
      locale: 'en_US',
      type: 'website',
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [ogImage],
    },
  };
}

// ── Structured data (JSON-LD) ─────────────────────────────────────────────────

/**
 * Builds the schema.org JSON-LD block for a property page.
 *
 * Exported so metadata tests can assert structured-data accuracy without
 * rendering the full server component. Only public-safe fields are emitted:
 * no street addresses, no exact coordinates (approximations only), absolute
 * image URLs, and offer availability derived from the public `available` flag.
 */
/**
 * Structural input for {@link buildPropertyJsonLd} — the public-safe subset of
 * the property payload the structured data is generated from. Kept minimal so
 * tests can assert on focused fixtures and so no private field can sneak in.
 */
export interface JsonLdProperty {
  title?: string;
  description?: string;
  description_full?: string;
  images?: Array<string | { url?: string }> | null;
  city?: string;
  country?: string;
  location?: string;
  price_per_night?: number;
  available?: boolean;
  average_rating?: number;
  review_count?: number;
  reviews?: Array<unknown>;
}

export function buildPropertyJsonLd(
  property: JsonLdProperty,
  canonicalUrl: string,
  siteUrl: string,
): Record<string, unknown> {
  const images = propertyImageUrls(property, siteUrl);
  const reviewCount = property.review_count ?? property.reviews?.length ?? 0;
  const record = property as unknown as Record<string, unknown>;

  return {
    '@context': 'https://schema.org',
    '@type':    'LodgingBusiness',
    name:        property.title,
    description: property.description_full || property.description || 'Accommodation on Rentars',
    image:       images,
    url:         canonicalUrl,
    address: {
      '@type':          'PostalAddress',
      // Street-level addresses are private: metadata is public HTML and is
      // cached by crawlers, so only city/country may be published.
      addressLocality:  property.city || property.location,
      addressCountry:   property.country,
    },
    // #936: never publish exact coordinates in HTML metadata. Only the
    // approved approximation from the public API may be emitted.
    ...(typeof record.approximate_latitude === 'number' &&
    typeof record.approximate_longitude === 'number'
      ? {
          geo: {
            '@type':    'GeoCoordinates',
            latitude:   record.approximate_latitude,
            longitude:  record.approximate_longitude,
          },
        }
      : {}),
    ...(typeof property.price_per_night === 'number'
      ? {
          priceRange: `$${property.price_per_night}`,
          offers: {
            '@type':        'Offer',
            price:          property.price_per_night,
            priceCurrency:  'USD',
            availability:
              property.available === false
                ? 'https://schema.org/SoldOut'
                : 'https://schema.org/InStock',
            url: canonicalUrl,
          },
        }
      : {}),
    ...(typeof property.average_rating === 'number' && reviewCount > 0
      ? {
          aggregateRating: {
            '@type':     'AggregateRating',
            ratingValue: property.average_rating,
            reviewCount,
          },
        }
      : {}),
  };
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function PropertyPage({
  params,
}: {
  params: { id: string };
}) {
  const property = await resolveProperty(params.id);

  // Draft, deleted, and private listings resolve to 404 on the public site:
  // crawlers must never see their content, canonical, or structured data.
  if (!property || !isIndexable(property)) {
    notFound();
  }

  const siteUrl = getSiteUrl();
  const canonicalSlug = property.slug ?? property.id;

  // ── Canonical redirect ──────────────────────────────────────────────────────
  // If the URL segment is a UUID or a stale slug, redirect permanently (301) to
  // the canonical slug URL. A permanent redirect consolidates search engine
  // equity on a single URL; a temporary one would keep duplicates indexed.
  if (params.id !== canonicalSlug) {
    permanentRedirect(`/property/${canonicalSlug}`);
  }

  const canonicalUrl = `${siteUrl}/property/${canonicalSlug}`;
  const ldJsonLd = buildPropertyJsonLd(property, canonicalUrl, siteUrl);

  return (
    <div
      className="w-full min-w-0 overflow-x-hidden pb-24 sm:pb-0"
      data-responsive-page="property-detail"
      data-responsive-breakpoints="narrow:640,medium:1024"
    >
      <script
        type="application/ld+json"
        // eslint-disable-next-line react/no-danger
        dangerouslySetInnerHTML={{ __html: JSON.stringify(ldJsonLd) }}
      />
      {/*
        PropertyDetail owns the responsive layout:
          - narrow:  stacked gallery/calendar/summary, sticky booking CTA,
                     secondary summaries inside ResponsiveDisclosure.
          - medium:  two-column grid.
          - wide:    three-column grid with a sticky summary rail.
        It must never exceed the viewport width (no horizontal scrolling).
        The `pb-24 sm:pb-0` shell padding keeps the sticky narrow-viewport
        booking CTA from covering the final content block.
      */}
      <PropertyDetail property={property} />
    </div>
  );
}