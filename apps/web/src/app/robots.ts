export default function robots() {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000';

  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: [
          // Authenticated surfaces — never index user-specific pages.
          '/dashboard',
          '/dashboard/*',
          '/admin',
          '/admin/*',
          '/booking',
          '/booking/*',
          // Account-recovery and tokenised routes: their URLs carry one-time
          // tokens (reset-password, verify-email) or preference identifiers,
          // so they must never be crawled or cached by search engines.
          '/login',
          '/register',
          '/forgot-password',
          '/reset-password',
          '/verify-email',
          '/preferences',
          '/preferences/*',
        ],
      },
    ],
    sitemap: `${siteUrl}/sitemap.xml`,
  };
}



