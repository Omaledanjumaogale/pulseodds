// src/routes/rss.xml/+server.ts
// RSS 2.0 feed. The manual sport screeners were retired, so the feed lists the
// AI Predictor, its per-sport views and the E-WIN live bridge.

import type { RequestHandler } from '@sveltejs/kit';

export const prerender = true;

const SITE_URL = 'https://pulseodds.ewinproject.org';

interface FeedItem {
  title: string;
  link: string;
  description: string;
  category: string;
}

export const GET: RequestHandler = async () => {
  const now = new Date().toUTCString();

  const items: FeedItem[] = [
    {
      title: 'PulseOdds AI Predictor — E-WIN consensus picks',
      link: `${SITE_URL}/predictor`,
      description:
        'One calibrated probability per selection, fused from the PulseOdds de-vig engine, CaveBettor forecasts and PuntersEdge calibrated pricing, with a confidence tier and measured model agreement.',
      category: 'AI Predictor'
    },
    {
      title: 'E-WIN live bridge — connected models and real fixtures',
      link: `${SITE_URL}/live`,
      description:
        'Live peer health, the promoted ensemble weights, their measured Brier score and the fixtures shared across the E-WIN ecosystem.',
      category: 'Data'
    },
    {
      title: 'How the ensemble retrains',
      link: `${SITE_URL}/predictor`,
      description:
        'Every settled fixture becomes a labelled observation. Weights are recomputed from Brier and log-loss scores, promoted at a 30% learning rate and rolled back when a model drifts.',
      category: 'Method'
    }
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>PulseOdds — AI Predictor</title>
    <link>${SITE_URL}/predictor</link>
    <description>Calibrated sports predictions from the E-WIN model ensemble.</description>
    <language>en-NG</language>
    <lastBuildDate>${now}</lastBuildDate>
    <atom:link href="${SITE_URL}/rss.xml" rel="self" type="application/rss+xml" />
${items
  .map(
    (item) => `    <item>
      <title>${item.title}</title>
      <link>${item.link}</link>
      <guid isPermaLink="true">${item.link}</guid>
      <category>${item.category}</category>
      <description>${item.description}</description>
    </item>`
  )
  .join('\n')}
  </channel>
</rss>`;

  return new Response(xml, {
    headers: {
      'Content-Type': 'application/rss+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Robots-Tag': 'noindex'
    }
  });
};
