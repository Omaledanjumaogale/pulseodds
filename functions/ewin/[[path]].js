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
//   GET  /ewin/fixtures?sport=x    live peer fixtures (CaveBettor + PuntersEdge)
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
// Live fixture feeds. `/ewin/fixtures` re-serves these from the edge so the AI
// Predictor can populate its schedule even when the Convex day cache is empty.
const FIXTURE_FEEDS = {
  cavebettor: 'https://cavebettor.ewinproject.org/api/fixtures?limit=300',
  puntersedge: 'https://puntersedge.ewinproject.org/api/shared/fixtures'
};
// Per-sport CaveBettor feed: the all-sports board is ranked live → today's
// kick-offs → finished, so a single 300-row cap silently drops tomorrow's
// fixtures (and the later sports entirely). Asking CaveBettor for one sport
// at a time (it aliases `hockey` → `icehockey`) gives every sport its own
// 250-row window across yesterday → +2 days.
function feedUrlFor(peer, sport) {
  if (peer === 'cavebettor' && sport) {
    return `https://cavebettor.ewinproject.org/api/fixtures?sport=${encodeURIComponent(sport)}&limit=250`;
  }
  return FIXTURE_FEEDS[peer];
}
const PEERS = [
  { id: 'cavebettor', name: 'CaveBettor', url: 'https://cavebettor.ewinproject.org', feed: 'https://cavebettor.ewinproject.org/api/fixtures', capability: 'model-led forecasts + odds intelligence' },
  { id: 'puntersedge', name: 'PuntersEdge', url: 'https://puntersedge.ewinproject.org', feed: 'https://puntersedge.ewinproject.org/api/shared/fixtures', capability: 'walk-forward calibrated pricing + value board' }
];
const SITE = 'https://pulseodds.ewinproject.org';
// Hard caps so a peer that suddenly publishes a huge slate cannot turn the
// mobile fixture feed into a multi-megabyte download.
const MAX_FIXTURES_PER_PEER = 280;

// The peers spell sports differently (`iceHockey`, `soccer`, bare `NBA`). The
// predictor's five sport ids are the only contract, so map before filtering.
const SPORT_ALIASES = {
  nba: 'basketball',
  basketball: 'basketball',
  football: 'football',
  soccer: 'football',
  tennis: 'tennis',
  hockey: 'hockey',
  icehockey: 'hockey',
  'ice hockey': 'hockey',
  nhl: 'hockey',
  baseball: 'baseball',
  mlb: 'baseball'
};

/** @param {unknown} raw */
function sportOf(raw) {
  return SPORT_ALIASES[String(raw ?? '').trim().toLowerCase()] ?? '';
}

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

/**
 * Strip CaveBettor's row to the fields the fixture contract consumes. The raw
 * feed is ~440 KB for 200 fixtures (lineups, venues, period splits, h2h); the
 * predictor only needs identity, kickoff, state and model probabilities, so the
 * edge response stays light on mobile data.
 * @param {any} payload
 * @param {string} [sport] predictor sport id ('' = every sport)
 */
function slimCaveBettor(payload, sport = '') {
  const rows = Array.isArray(payload && payload.fixtures) ? payload.fixtures : [];
  const bets = (/** @type {any} */ group) =>
    (Array.isArray(group) ? group : [])
      .slice(0, 8)
      .map((bet) => ({ selection: bet && bet.selection, modelProbability: bet && (bet.modelProbability ?? bet.modelProb) }));
  const kept = rows
    .filter((row) => !sport || sportOf(row && row.fixture && row.fixture.sport) === sport)
    .slice(0, MAX_FIXTURES_PER_PEER);
  return {
    count: kept.length,
    fixtures: kept.map((row) => {
      const fx = (row && row.fixture) || {};
      return {
        fixture: { id: fx.id, sport: fx.sport, kickoff: fx.kickoff, status: fx.status, score: fx.score },
        league: { name: row && row.league && row.league.name },
        home: { name: row && row.home && row.home.name },
        away: { name: row && row.away && row.away.name },
        probabilities: row && row.probabilities,
        confidence: row && row.confidence,
        valueBets: bets(row && row.valueBets),
        recommended: bets(row && row.recommended ? [row.recommended] : [])[0]
      };
    })
  };
}

/**
 * Strip PuntersEdge's preview to the fields the fixture contract consumes
 * (identity, kickoff, league, one headline model probability). The raw preview
 * carries full boards per fixture; the predictor only needs the headline.
 * @param {any} payload
 * @param {string} [sport] predictor sport id ('' = every sport)
 */
function slimPuntersEdge(payload, sport = '') {
  const root = payload || {};
  const rows = Array.isArray(root)
    ? root
    : [root.previewFixtures, root.projections, root.games, root.fixtures].find(Array.isArray) || [];
  const kept = rows
    .filter((row) => !sport || sportOf(row && row.sport) === sport)
    .slice(0, MAX_FIXTURES_PER_PEER);
  return {
    count: kept.length,
    fixtures: kept.map((row) => {
      const headline = (row && (row.headline ?? row.recommended)) || null;
      return {
        id: row && (row.id ?? row.fixtureId),
        sport: row && row.sport,
        league: row && (row.league ?? row.country),
        home: row && (row.home ?? row.homeTeam),
        away: row && (row.away ?? row.awayTeam),
        kickoff: row && (row.kickoff ?? row.kickoffTime ?? row.startTime),
        ...(headline
          ? {
              headline: {
                selection: headline.selection,
                modelProb: headline.modelProb ?? headline.modelProbability ?? headline.probability
              }
            }
          : {}),
        ...(row && row.confidence !== undefined ? { confidence: row.confidence } : {})
      };
    })
  };
}

/**
 * Read a peer response, transparently un-gzipping PuntersEdge's feed (it is
 * served as `application/gzip` with no content-encoding, so fetch does not
 * decode it for us).
 * @param {Response} response
 */
async function readPeerJson(response) {
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (type.includes('gzip')) {
    if (typeof DecompressionStream !== 'function') throw new Error('gzip feed unsupported in this runtime');
    const bytes = new Uint8Array(await response.arrayBuffer());
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return JSON.parse(await new Response(stream).text());
  }
  const text = await response.text();
  return JSON.parse(text);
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
      fixtures: `${SITE}/ewin/fixtures?sport={football|basketball|tennis|hockey|baseball}`,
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

    if (route === 'fixtures') {
      // Per-sport slicing: `?sport=football` returns only that sport from both
      // peers. Cloudflare caches each query string separately, so the mobile
      // predictor pulls one lean, sport-scoped document instead of the whole
      // slate. Omitting the param keeps the full payload for /live.
      const sport = sportOf(new URL(request.url).searchParams.get('sport'));
      const fetchedAt = Date.now();
      const out = { ok: true, fetchedAt, sport: sport || 'all', cavebettor: null, puntersedge: null, errors: {} };
      await Promise.all(
        Object.entries(FIXTURE_FEEDS).map(async ([peer]) => {
          const url = feedUrlFor(peer, sport);
          try {
            const res = await fetch(url, {
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(9000)
            });
            if (!res.ok) {
              out.errors[peer] = `http ${res.status}`;
              return;
            }
            const body = await readPeerJson(res);
            out[peer] = peer === 'cavebettor' ? slimCaveBettor(body, sport) : slimPuntersEdge(body, sport);
          } catch (error) {
            out.errors[peer] = String((error && error.message) || error).slice(0, 120);
          }
        })
      );
      const ok = Boolean(out.cavebettor || out.puntersedge);
      return json(ok ? 200 : 502, out, ok ? 120 : 0);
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

    return json(404, { ok: false, error: 'Unknown E-WIN route.', routes: ['manifest', 'health', 'live', 'fixtures', 'signals', 'publish'] });
  } catch (error) {
    return json(500, { ok: false, error: String((error && error.message) || error).slice(0, 200) });
  }
}
