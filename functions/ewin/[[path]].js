// Cloudflare Pages Function — the public E-WIN link between PulseOdds,
// CaveBettor and PuntersEdge.
//
// Why a Pages Function and not Convex: cross-origin browser reads and peer
// pushes should not consume Convex function calls or expose deployment vars.
// The R2 bucket is already bound here (`BLOB`), so the public live bridge is a
// thin, cached, read-mostly shim over it.
//
// Routes
//   GET  /ewin/manifest            public descriptor (apps, deep links, model)
//   GET  /ewin/health              public health (peer config, snapshot age)
//   GET  /ewin/live                public live snapshot (publisher-curated)
//   GET  /ewin/signals/<sport>/<day>  INTERNAL peer signals (Bearer token)
//   POST /ewin/publish             publish a live snapshot (Bearer token)
//
// Pages env
//   BLOB             R2 binding (bucket pulseodds-blobs)
//   EWIN_PEER_TOKEN  shared secret with the Convex deployment
//
// The public routes never read a Convex deployment or a peer's private data:
// `live` is exactly what a publisher chose to publish, and `signals` requires
// the shared token.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

const PUBLISHED_KEY = 'ewin/live/latest.json';
const MAX_BODY_BYTES = 900 * 1024;
const PEERS = [
  { id: 'cavebettor', name: 'CaveBettor', url: 'https://cavebettor.ewinproject.org', feed: 'https://cavebettor.ewinproject.org/api/fixtures', capability: 'model-led forecasts + odds intelligence' },
  { id: 'puntersedge', name: 'PuntersEdge', url: 'https://puntersedge.ewinproject.org', feed: 'https://puntersedge.ewinproject.org/api/preview', capability: 'walk-forward calibrated pricing + value board' }
];
const SITE = 'https://pulseodds.ewinproject.org';

/** @param {number} status @param {unknown} payload @param {number} [maxAge] */
function json(status, payload, maxAge = 0) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': maxAge > 0 ? `public, max-age=${maxAge}, stale-while-revalidate=60` : 'no-store',
      ...CORS
    }
  });
}

/** @param {unknown} actual @param {unknown} expected */
function secretsMatch(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** @param {Request} request */
function bearer(request) {
  const header = request.headers.get('Authorization') || '';
  return header.replace(/^Bearer\s+/i, '').trim();
}

/** @param {any} params */
function pathParts(params) {
  const raw = Array.isArray(params?.path) ? params.path.join('/') : String(params?.path ?? '');
  return raw.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
}

function manifest() {
  return {
    version: 1,
    appId: 'pulseodds',
    name: 'PulseOdds',
    category: 'sports-intelligence',
    url: SITE,
    role: 'ensemble host',
    description:
      'PulseOdds fuses its deterministic de-vig engine with cavebettor and PuntersEdge forecasts into one calibrated probability per selection.',
    endpoints: {
      manifest: `${SITE}/ewin/manifest`,
      health: `${SITE}/ewin/health`,
      live: `${SITE}/ewin/live`,
      signals: `${SITE}/ewin/signals/{sport}/{day}`,
      push: 'https://gallant-minnow-735.eu-west-1.convex.site/ewin/signals',
      predictor: `${SITE}/predictor`
    },
    peers: PEERS.map(({ id, name, url, feed, capability }) => ({ id, name, url, feed, capability })),
    capabilities: ['ensemble-forecast', 'cross-app-signals', 'brier-calibration', 'continuous-retraining', 'live-fixtures'],
    updatedAt: new Date().toISOString()
  };
}

/** @param {{ request: Request, env: any, params: any }} context */
export async function onRequest({ request, env, params }) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const parts = pathParts(params);
  const route = parts[0] || '';
  const bucket = env && env.BLOB;
  const configuredToken = env && env.EWIN_PEER_TOKEN;

  try {
    if (route === 'manifest') {
      return json(200, manifest(), 300);
    }

    if (route === 'health') {
      let snapshotAgeMs = null;
      if (bucket) {
        const head = await bucket.head(PUBLISHED_KEY);
        if (head) snapshotAgeMs = Date.now() - new Date(head.uploaded).getTime();
      }
      const peers = await Promise.all(
        PEERS.map(async (peer) => {
          const url = (env && env[`EWIN_PEER_${peer.id.toUpperCase()}_URL`]) || peer.feed;
          let status = 'unknown';
          try {
            const res = await fetch(url, { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
            status = res.ok ? 'online' : `http ${res.status}`;
          } catch {
            status = 'unreachable';
          }
          return { id: peer.id, status, feed: url };
        })
      );
      return json(
        200,
        {
          ok: true,
          r2: Boolean(bucket),
          peerTokenConfigured: Boolean(configuredToken),
          snapshotAgeMs,
          peers
        },
        30
      );
    }

    if (route === 'live') {
      if (!bucket) return json(503, { ok: false, error: 'R2 binding BLOB is not configured.' });
      const object = await bucket.get(PUBLISHED_KEY);
      if (!object) return json(404, { ok: false, error: 'No live snapshot has been published yet.' }, 15);
      const body = await object.text();
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=60, stale-while-revalidate=120',
          ...CORS
        }
      });
    }

    // Everything below requires the shared secret.
    if (!configuredToken) return json(503, { ok: false, error: 'EWIN_PEER_TOKEN secret is not configured.' });
    if (!secretsMatch(bearer(request), configuredToken)) {
      return json(401, { ok: false, error: 'Unauthorized.' });
    }
    if (!bucket) return json(503, { ok: false, error: 'R2 binding BLOB is not configured.' });

    if (route === 'signals' && request.method === 'GET') {
      const sport = String(parts[1] || '').replace(/[^a-z-]/g, '');
      const day = String(parts[2] || 'latest').replace(/[^0-9a-z-]/g, '');
      if (!sport) return json(400, { ok: false, error: 'Sport is required.' });
      const out = [];
      for (const peer of PEERS) {
        const object = await bucket.get(`ewin/peers/${peer.id}/${sport}/${day}.json`);
        if (!object) continue;
        out.push({ peer: peer.id, payload: await object.json().catch(() => null) });
      }
      return json(200, { ok: true, sport, day, peers: out });
    }

    if (route === 'publish' && request.method === 'POST') {
      const declared = Number(request.headers.get('Content-Length') || 0);
      if (declared > MAX_BODY_BYTES) return json(413, { ok: false, error: 'Payload too large.' });
      const body = await request.text();
      if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) {
        return json(413, { ok: false, error: 'Payload too large.' });
      }
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        return json(400, { ok: false, error: 'Invalid JSON.' });
      }
      const payload = JSON.stringify({ ...parsed, publishedAt: new Date().toISOString(), publisher: parsed?.publisher ?? 'pulseodds' });
      await bucket.put(PUBLISHED_KEY, payload, {
        httpMetadata: { contentType: 'application/json', cacheControl: 'public, max-age=60' }
      });
      return json(200, { ok: true, bytes: payload.length });
    }

    return json(404, { ok: false, error: 'Unknown E-WIN route.', routes: ['manifest', 'health', 'live', 'signals', 'publish'] });
  } catch (error) {
    return json(500, { ok: false, error: String((error && error.message) || error).slice(0, 200) });
  }
}
