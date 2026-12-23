import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  generateMetadata,
  buildPropertyJsonLd,
  propertyImageUrls,
} from '@/app/property/[id]/page';

const originalFetch = global.fetch;

function mockPropertyFetch(property: unknown, { slugLookupSucceeds = true } = {}) {
  global.fetch = vi.fn().mockImplementation((url: string) => {
    if (String(url).includes('/by-slug/')) {
      return Promise.resolve({
        ok: slugLookupSucceeds,
        json: async () => property,
      });
    }
    // Legacy UUID lookup endpoint.
    return Promise.resolve({ ok: true, json: async () => property });
  }) as unknown as typeof fetch;
}

const baseProperty = {
  id: 'prop-1',
  slug: 'cozy-loft-paris-a1b2c3',
  title: 'Cozy Loft',
  description: 'A lovely place to stay in the heart of the city.',
  price_per_night: 120,
  location: 'Paris, France',
  images: ['https://images.unsplash.com/photo-1.jpg'],
  owner_id: 'owner-1',
  available: true,
  created_at: new Date().toISOString(),
};

describe('generateMetadata (property page)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('includes title, location, price, and an absolute image URL', async () => {
    mockPropertyFetch(baseProperty);
    const metadata = await generateMetadata({ params: { id: 'cozy-loft-paris-a1b2c3' } });

    expect(metadata.title).toContain('Cozy Loft');
    expect(metadata.title).toContain('Paris, France');
    expect(metadata.description).toContain('$120/night');
    expect(metadata.openGraph?.images?.[0]).toMatchObject({
      url: 'https://images.unsplash.com/photo-1.jpg',
    });
    expect(metadata.twitter).toMatchObject({
      card: 'summary_large_image',
      images: ['https://images.unsplash.com/photo-1.jpg'],
    });
  });

  it('falls back to a site-relative absolute placeholder image when there are no photos', async () => {
    mockPropertyFetch({ ...baseProperty, images: [] });
    const metadata = await generateMetadata({ params: { id: 'cozy-loft-paris-a1b2c3' } });

    const ogImage = metadata.openGraph?.images?.[0] as { url: string };
    expect(ogImage.url).toMatch(/^https?:\/\/.*\/og-fallback\.svg$/);
  });

  it('sanitizes and truncates an overly long or markup-laden description', async () => {
    mockPropertyFetch({
      ...baseProperty,
      description_full: `<p>${'Lorem ipsum dolor sit amet. '.repeat(20)}</p>`,
    });
    const metadata = await generateMetadata({ params: { id: 'cozy-loft-paris-a1b2c3' } });

    expect(metadata.description).not.toContain('<p>');
    expect((metadata.description as string).length).toBeLessThan(200);
  });

  it('#936: never emits exact coordinates or street addresses in metadata', async () => {
    mockPropertyFetch({
      ...baseProperty,
      latitude: 48.856613,
      longitude: 2.352222,
      address: '12 Rue Privée',
    });
    const metadata = await generateMetadata({ params: { id: 'cozy-loft-paris-a1b2c3' } });
    const json = JSON.stringify(metadata);

    expect(json).not.toContain('48.856613');
    expect(json).not.toContain('2.352222');
    expect(json).not.toContain('12 Rue Privée');
  });

  it('#1198: canonical URL is the slug URL even when the request used the legacy UUID path', async () => {
    mockPropertyFetch(baseProperty, { slugLookupSucceeds: false });
    const metadata = await generateMetadata({
      params: { id: 'a1b2c3d4-e89b-12d3-a456-426614174000' },
    });

    expect(metadata.alternates?.canonical).toBe(
      'http://localhost:3001/property/cozy-loft-paris-a1b2c3',
    );
    expect(metadata.openGraph?.url).toBe(
      'http://localhost:3001/property/cozy-loft-paris-a1b2c3',
    );
  });

  it('#1198: serves a noindex payload with no canonical for a missing property', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }) as unknown as typeof fetch;
    const metadata = await generateMetadata({ params: { id: 'does-not-exist' } });

    expect(metadata.robots).toMatchObject({ index: false, follow: false });
    expect(metadata.alternates?.canonical).toBeUndefined();
    expect(metadata.openGraph).toBeUndefined();
  });

  it.each(['draft', 'deleted', 'private'] as const)(
    '#1198: marks %s listings noindex and emits no canonical',
    async (status) => {
      mockPropertyFetch({ ...baseProperty, status });
      const metadata = await generateMetadata({ params: { id: 'cozy-loft-paris-a1b2c3' } });

      expect(metadata.robots).toMatchObject({ index: false, follow: false });
      expect(metadata.alternates?.canonical).toBeUndefined();
      expect(metadata.openGraph).toBeUndefined();
    },
  );
});

describe('#1198: property structured data (JSON-LD)', () => {
  const siteUrl = 'https://rentars.app';

  it('emits absolute image URLs, canonical url, and public-safe address only', () => {
    const property = {
      ...baseProperty,
      images: [{ url: '/storage/v1/object/public/photos/loft.jpg' }],
      city: 'Paris',
      country: 'FR',
      address: '12 Rue Privée',
      latitude: 48.856613,
      longitude: 2.352222,
    };
    const ld = buildPropertyJsonLd(property, `${siteUrl}/property/${property.slug}`, siteUrl);
    const json = JSON.stringify(ld);

    expect(ld.url).toBe(`${siteUrl}/property/cozy-loft-paris-a1b2c3`);
    expect(ld.image).toEqual(['https://rentars.app/storage/v1/object/public/photos/loft.jpg']);
    expect(ld.address).toMatchObject({ '@type': 'PostalAddress', addressLocality: 'Paris' });
    expect(json).not.toContain('streetAddress');
    expect(json).not.toContain('12 Rue Privée');
    expect(json).not.toContain('48.856613');
  });

  it('uses the approved approximate coordinates, never the exact ones', () => {
    const property = {
      ...baseProperty,
      approximate_latitude: 48.85,
      approximate_longitude: 2.35,
      latitude: 48.856613,
      longitude: 2.352222,
    };
    const ld = buildPropertyJsonLd(property, `${siteUrl}/property/x`, siteUrl);
    const json = JSON.stringify(ld);

    expect(ld.geo).toMatchObject({ latitude: 48.85, longitude: 2.35 });
    expect(json).not.toContain('48.856613');
    expect(json).not.toContain('2.352222');
  });

  it('marks unavailable listings SoldOut and available ones InStock', () => {
    const canonical = `${siteUrl}/property/x`;
    const soldOut = buildPropertyJsonLd(
      { ...baseProperty, available: false },
      canonical,
      siteUrl,
    );
    const inStock = buildPropertyJsonLd({ ...baseProperty, available: true }, canonical, siteUrl);

    expect(soldOut.offers).toMatchObject({ availability: 'https://schema.org/SoldOut' });
    expect(inStock.offers).toMatchObject({ availability: 'https://schema.org/InStock' });
  });

  it('omits aggregateRating when there are no published reviews', () => {
    const ld = buildPropertyJsonLd(
      { ...baseProperty, average_rating: 4.2, review_count: 0 },
      `${siteUrl}/property/x`,
      siteUrl,
    );
    expect(ld.aggregateRating).toBeUndefined();
  });

  it('falls back to the static OG placeholder image when photos are missing', () => {
    const ld = buildPropertyJsonLd(
      { ...baseProperty, images: [] },
      `${siteUrl}/property/x`,
      siteUrl,
    );
    expect(ld.image).toEqual([`${siteUrl}/og-fallback.svg`]);
  });
});

describe('#1198: propertyImageUrls helper', () => {
  const siteUrl = 'https://rentars.app';

  it('accepts canonical image objects', () => {
    const urls = propertyImageUrls({ images: [{ url: 'https://cdn.example/a.jpg' }] }, siteUrl);
    expect(urls).toEqual(['https://cdn.example/a.jpg']);
  });

  it('accepts legacy plain-string image rows', () => {
    const urls = propertyImageUrls({ images: ['https://cdn.example/a.jpg'] }, siteUrl);
    expect(urls).toEqual(['https://cdn.example/a.jpg']);
  });

  it('absolutises site-relative image paths and skips malformed entries', () => {
    const urls = propertyImageUrls(
      { images: [{ url: '/img/a.jpg' }, { url: undefined }, 'https://cdn.example/b.jpg'] },
      siteUrl,
    );
    expect(urls).toEqual(['https://rentars.app/img/a.jpg', 'https://cdn.example/b.jpg']);
  });

  it('returns the fallback placeholder when no usable photo exists', () => {
    expect(propertyImageUrls({ images: [] }, siteUrl)).toEqual([`${siteUrl}/og-fallback.svg`]);
    expect(propertyImageUrls({}, siteUrl)).toEqual([`${siteUrl}/og-fallback.svg`]);
  });
});
