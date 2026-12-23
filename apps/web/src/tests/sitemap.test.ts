import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import sitemap from '@/app/sitemap';
import robots from '@/app/robots';

const originalFetch = global.fetch;

function mockProperties(properties: unknown[]) {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => properties,
  }) as unknown as typeof fetch;
}

describe('sitemap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('includes static routes', async () => {
    mockProperties([]);
    const entries = await sitemap();
    const urls = entries.map((e) => e.url);
    expect(urls).toContain('http://localhost:3000/');
    expect(urls).toContain('http://localhost:3000/search');
  });

  it('includes public properties with their slug and lastModified', async () => {
    mockProperties([
      { id: 'p1', slug: 'cozy-loft-paris-a1b2c3', status: 'active', updated_at: '2026-01-01T00:00:00.000Z' },
    ]);
    const entries = await sitemap();
    const propertyEntry = entries.find((e) => e.url.includes('cozy-loft-paris-a1b2c3'));
    expect(propertyEntry).toBeDefined();
    expect(propertyEntry?.url).toBe('http://localhost:3000/property/cozy-loft-paris-a1b2c3');
    expect(propertyEntry?.lastModified).toBe('2026-01-01T00:00:00.000Z');
  });

  it('excludes draft (unpublished) properties', async () => {
    mockProperties([
      { id: 'p1', slug: 'published-listing', status: 'active' },
      { id: 'p2', slug: 'unpublished-listing', status: 'draft' },
    ]);
    const entries = await sitemap();
    const urls = entries.map((e) => e.url);
    expect(urls.some((u) => u.includes('published-listing'))).toBe(true);
    expect(urls.some((u) => u.includes('unpublished-listing'))).toBe(false);
  });

  it('excludes deleted properties', async () => {
    mockProperties([
      { id: 'p1', slug: 'active-listing', status: 'active' },
      { id: 'p2', slug: 'deleted-listing', status: 'deleted' },
    ]);
    const entries = await sitemap();
    const urls = entries.map((e) => e.url);
    expect(urls.some((u) => u.includes('active-listing'))).toBe(true);
    expect(urls.some((u) => u.includes('deleted-listing'))).toBe(false);
  });

  it('excludes private listings', async () => {
    mockProperties([
      { id: 'p1', slug: 'public-listing', status: 'active' },
      { id: 'p2', slug: 'private-listing', status: 'private' },
    ]);
    const entries = await sitemap();
    const urls = entries.map((e) => e.url);
    expect(urls.some((u) => u.includes('public-listing'))).toBe(true);
    expect(urls.some((u) => u.includes('private-listing'))).toBe(false);
  });

  it('#1198: excludes slug-less rows (legacy UUID-only paths) so the sitemap never lists redirect URLs', async () => {
    mockProperties([
      { id: 'legacy-id-123', status: 'active' },
      { id: 'p2', slug: 'slug-listing', status: 'active' },
    ]);
    const entries = await sitemap();
    const urls = entries.map((e) => e.url);
    expect(urls.some((u) => u.endsWith('/property/legacy-id-123'))).toBe(false);
    expect(urls.some((u) => u.includes('slug-listing'))).toBe(true);
  });

  it('#1198: deduplicates rows that share a canonical slug', async () => {
    mockProperties([
      { id: 'p1', slug: 'shared-slug', status: 'active' },
      { id: 'p2', slug: 'shared-slug', status: 'active' },
    ]);
    const entries = await sitemap();
    const shared = entries.filter((e) => e.url.endsWith('/property/shared-slug'));
    expect(shared).toHaveLength(1);
  });

  it('lists only indexable static routes (no /login or /register)', async () => {
    mockProperties([]);
    const entries = await sitemap();
    const urls = entries.map((e) => e.url);
    expect(urls).toContain('http://localhost:3000/terms');
    expect(urls).toContain('http://localhost:3000/privacy');
    expect(urls.some((u) => u.endsWith('/login'))).toBe(false);
    expect(urls.some((u) => u.endsWith('/register'))).toBe(false);
  });

  it('returns only static routes when the backend request fails', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }) as unknown as typeof fetch;
    const entries = await sitemap();
    expect(entries.every((e) => !e.url.includes('/property/'))).toBe(true);
  });
});

describe('robots', () => {
  it('disallows private routes and references the sitemap', () => {
    const result = robots();
    const rule = Array.isArray(result.rules) ? result.rules[0] : result.rules;
    expect(rule?.disallow).toEqual(
      expect.arrayContaining(['/dashboard', '/dashboard/*', '/login', '/register']),
    );
    expect(result.sitemap).toBe('http://localhost:3000/sitemap.xml');
  });

  it('#1198: disallows tokenised account-recovery and preference routes', () => {
    const result = robots();
    const rule = Array.isArray(result.rules) ? result.rules[0] : result.rules;
    expect(rule?.disallow).toEqual(
      expect.arrayContaining([
        '/reset-password',
        '/verify-email',
        '/forgot-password',
        '/preferences',
        '/preferences/*',
        '/admin',
        '/admin/*',
        '/booking',
        '/booking/*',
      ]),
    );
  });
});
