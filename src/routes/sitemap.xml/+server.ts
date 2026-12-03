// src/routes/sitemap.xml/+server.ts
// Dynamic sitemap generator. Returns valid XML with Content-Type: application/xml.
// The manual sport screeners were retired, so only the AI Predictor, the E-WIN
// live bridge and the public landing pages are indexable.

import type { RequestHandler } from '@sveltejs/kit';

export const prerender = true;

const SITE_URL = 'https://pulseodds.ewinproject.org';

interface SitemapEntry {
  url: string;
  lastmod: string;
  changefreq: 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never';
  priority: string;
}

function formatDate(date: Date): string {
  return date.toISOString().split('T')[0];
}

function buildSitemapXML(entries: SitemapEntry[]): string {
  const urls = entries
    .map(
      (e) => `
  <url>
    <loc>${e.url}</loc>
    <lastmod>${e.lastmod}</lastmod>
    <changefreq>${e.changefreq}</changefreq>
    <priority>${e.priority}</priority>
  </url>`
    )
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
        xsi:schemaLocation="http://www.sitemaps.org/schemas/sitemap/0.9
        http://www.sitemaps.org/schemas/sitemap/0.9/sitemap.xsd">
${urls}
</urlset>`;
}

export const GET: RequestHandler = async () => {
  const today = formatDate(new Date());

  const entries: SitemapEntry[] = [
    { url: `${SITE_URL}/`, lastmod: today, changefreq: 'weekly', priority: '1.0' },
    { url: `${SITE_URL}/predictor`, lastmod: today, changefreq: 'hourly', priority: '0.9' },
    { url: `${SITE_URL}/predictor/football`, lastmod: today, changefreq: 'daily', priority: '0.8' },
    { url: `${SITE_URL}/predictor/basketball`, lastmod: today, changefreq: 'daily', priority: '0.8' },
    { url: `${SITE_URL}/predictor/tennis`, lastmod: today, changefreq: 'daily', priority: '0.8' },
    { url: `${SITE_URL}/predictor/hockey`, lastmod: today, changefreq: 'daily', priority: '0.8' },
    { url: `${SITE_URL}/predictor/baseball`, lastmod: today, changefreq: 'daily', priority: '0.8' },
    { url: `${SITE_URL}/live`, lastmod: today, changefreq: 'hourly', priority: '0.8' }
    // NOTE: /auth, /checkout and /admin are intentionally excluded (private).
  ];

  return new Response(buildSitemapXML(entries), {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, stale-while-revalidate=600',
      'X-Robots-Tag': 'noindex'
    }
  });
};
