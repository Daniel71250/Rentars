import type { MetadataRoute } from 'next';
import { propertyPath } from '@/types/property';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

function getSiteUrl() {
  return process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000';
}

// Google's sitemap protocol caps a single file at 50,000 URLs. We stay well
// under that so the file never breaches the limit, even for large inventories.
const MAX_ENTRIES = 45000;

// Only publicly indexable routes belong here. Auth pages (/login, /register)
// are robots-disallowed, so listing them in the sitemap would send search
// engines conflicting signals.
const STATIC_ROUTES = ['/', '/search', '/list', '/terms', '/privacy'];

type PropertyRow = {
  id: string;
  slug?: string;
  status?: string;
  updated_at?: string;
};

/**
 * Public, non-draft property rows from the backend.
 * Draft, deleted, and private listings are unpublished and must never be indexed.
 *
 * Rows without a canonical slug are skipped as well: their only public URL is a
 * legacy UUID path that 301-redirects to the slug URL, so including them would
 * publish duplicate sitemap entries pointing at the same canonical page.
 */
export async function getPublicProperties(): Promise<PropertyRow[]> {
  const res = await fetch(`${API_URL}/api/v1/properties`, { cache: 'no-store' });
  if (!res.ok) return [];

  const data = (await res.json()) as unknown;
  if (!Array.isArray(data)) return [];

  const seenSlugs = new Set<string>();

  return (data as PropertyRow[]).filter((p) => {
    if (!p?.id || p.status !== 'active' || !p.slug) return false;
    // Deduplicate slug collisions so a sitemap never lists the same canonical
    // URL twice (search engines treat duplicates as noise, not extra coverage).
    if (seenSlugs.has(p.slug)) return false;
    seenSlugs.add(p.slug);
    return true;
  });
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const siteUrl = getSiteUrl();

  const staticEntries: MetadataRoute.Sitemap = STATIC_ROUTES.map((route) => ({
    url: `${siteUrl}${route}`,
  }));

  const properties = await getPublicProperties();
  const propertyEntries: MetadataRoute.Sitemap = properties
    .slice(0, Math.max(0, MAX_ENTRIES - staticEntries.length))
    .map((p) => ({
      url: `${siteUrl}${propertyPath(p)}`,
      ...(p.updated_at ? { lastModified: p.updated_at } : {}),
    }));

  return [...staticEntries, ...propertyEntries];
}
