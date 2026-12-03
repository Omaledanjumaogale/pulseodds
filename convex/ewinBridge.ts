// ── E-WIN peer bridge ────────────────────────────────────────────────────────
//
// PulseOdds, CaveBettor and PuntersEdge are three apps in one ecosystem. Each
// produces independent forecasts for the same fixtures; this module is the
// shared wire format and the ingestion path that lets PulseOdds fuse them.
//
// Three transports, all optional and fail-open:
//   1. PULL  — `pullPeers` fetches each peer's signal endpoint
//              (EWIN_PEER_CAVEBETTOR_URL / EWIN_PEER_PUNTERSEDGE_URL).
//   2. R2    — the same pull falls back to the shared bucket key
//              `ewin/peers/<peer>/<sport>/<day>.json` (R2_PROXY_* vars).
//   3. PUSH  — peers POST to `/ewin/signals` (convex/http.ts) or call the
//              `pushSignals` action with EWIN_PEER_TOKEN.
//
// Nothing here can break the predictor: an unreachable peer simply contributes
// no rows and the ensemble falls back to the PulseOdds engine alone.

import { v } from 'convex/values';
import { action, internalAction, internalMutation, internalQuery, query } from './_generated/server';
import { internal } from './_generated/api';
import { requireAdminInAction, requireMasterPass } from './access';
import { getJson, putJson } from './blobStore';
import { PREDICTOR_SPORT_IDS } from './schema';
import { buildPeerScope } from '../src/lib/ewinScope';
import { translatePeerPayload } from '../src/lib/ewinAdapters';

declare const process: { env: Record<string, string | undefined> };

export const PEER_IDS = ['cavebettor', 'puntersedge'] as const;
export type PeerId = (typeof PEER_IDS)[number];

const SIGNAL_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_ITEMS = 300;

const sportValidator = PREDICTOR_SPORT_IDS;

// The defaults are the platforms' real public feeds:
//   CaveBettor  /api/fixtures  → fixtures + model probabilities + confidence
//   PuntersEdge /api/preview   → gzip JSON with headline model probabilities
// `EWIN_PEER_*_URL` overrides them when a platform moves its API.
const DEFAULT_PEER_ENDPOINT: Record<PeerId, string> = {
  cavebettor: 'https://cavebettor.ewinproject.org/api/fixtures?limit=80',
  puntersedge: 'https://puntersedge.ewinproject.org/api/preview'
};

function peerEndpoint(peer: PeerId): string {
  const key = peer === 'cavebettor' ? 'EWIN_PEER_CAVEBETTOR_URL' : 'EWIN_PEER_PUNTERSEDGE_URL';
  const configured = (process.env[key] || '').trim();
  return configured || DEFAULT_PEER_ENDPOINT[peer];
}

function peerToken(): string {
  return (process.env.EWIN_PEER_TOKEN || '').trim();
}

export function peerSecretMatches(candidate: string): boolean {
  const expected = peerToken();
  if (!expected || expected.length < 16) return false;
  if (typeof candidate !== 'string') return false;
  // Constant-time-ish compare without early exit on length.
  let diff = expected.length ^ candidate.length;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ (candidate.charCodeAt(i) || 0);
  return diff === 0;
}

// ── Normalisation ────────────────────────────────────────────────────────────

function toProbability(raw: unknown): number | undefined {
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  if (!Number.isFinite(n)) return undefined;
  const p = n > 1 ? n / 100 : n;
  if (p <= 0.005 || p >= 0.995) return undefined;
  return Math.round(p * 10000) / 10000;
}

function num(raw: unknown): number | undefined {
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  return Number.isFinite(n) ? n : undefined;
}

export function normName(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function teamKeyOf(home: string, away: string): string {
  return `${normName(home)}|${normName(away)}`;
}

export function watDayKeyFrom(ms: number): string {
  return new Date(ms + 3_600_000).toISOString().slice(0, 10);
}

const SPORT_ALIASES: Record<string, string> = {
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

export interface NormalisedSignal {
  sportId: string;
  dayKey: string;
  matchId: string;
  teamKey: string;
  homeTeam: string;
  awayTeam: string;
  league: string;
  startTime: number;
  forecast: {
    homeWin?: number;
    draw?: number;
    awayWin?: number;
    totalLine?: number;
    over?: number;
    under?: number;
    bttsYes?: number;
    confidence?: number;
    capturedAt: number;
    modelVersion?: string;
    markets?: Record<string, number>;
  };
}

function findTotal(probabilities: Record<string, unknown>): { line?: number; over?: number; under?: number } {
  const directLine = num(probabilities.totalLine ?? probabilities.line);
  const over = toProbability(probabilities.over ?? probabilities.overProb ?? probabilities.overProbability);
  const under = toProbability(probabilities.under ?? probabilities.underProb ?? probabilities.underProbability);
  return { line: directLine, over, under };
}

/**
 * Convert whatever a peer publishes into the shared signal shape.
 * Accepts `{fixtures:[…]}`, `{predictions:[…]}`, `{signals:[…]}` or a bare array.
 * Every field is optional and independently validated; unusable rows are
 * dropped instead of throwing.
 */
export function normalisePeerPayload(
  payload: unknown,
  opts: { defaultSport?: string; defaultDay?: string; now?: number } = {}
): NormalisedSignal[] {
  const now = opts.now ?? Date.now();
  const root = payload as any;
  const list: any[] = Array.isArray(root)
    ? root
    : Array.isArray(root?.signals)
      ? root.signals
      : Array.isArray(root?.fixtures)
        ? root.fixtures
        : Array.isArray(root?.predictions)
          ? root.predictions
          : [];
  const out: NormalisedSignal[] = [];
  for (const item of list.slice(0, MAX_ITEMS)) {
    if (!item || typeof item !== 'object') continue;
    const sportRaw = String(item.sportId ?? item.sport ?? opts.defaultSport ?? '').toLowerCase();
    const sportId = SPORT_ALIASES[sportRaw];
    if (!sportId) continue;
    const homeTeam = String(item.homeTeam ?? item.home ?? item.homeName ?? item.home_name ?? '').trim();
    const awayTeam = String(item.awayTeam ?? item.away ?? item.awayName ?? item.away_name ?? '').trim();
    if (!homeTeam || !awayTeam) continue;

    const kickoffRaw = item.startTime ?? item.kickoff ?? item.kickoffTime ?? item.commence_time;
    let startTime = num(kickoffRaw) ?? (typeof kickoffRaw === 'string' ? Date.parse(kickoffRaw) : NaN);
    if (!Number.isFinite(startTime)) startTime = now;
    if (startTime < 1e12) startTime *= 1000; // seconds → ms

    const dayKey = typeof item.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.dayKey)
      ? item.dayKey
      : opts.defaultDay ?? watDayKeyFrom(startTime);

    const probs = (item.probabilities ?? item.prob ?? {}) as Record<string, unknown>;
    const totals = findTotal(probs);
    const markets: Record<string, number> = {};
    if (Array.isArray(item.markets)) {
      for (const group of item.markets) {
        const selections = Array.isArray(group?.selections) ? group.selections : [];
        for (const sel of selections) {
          const label = String(sel?.selection ?? sel?.label ?? '').trim();
          const prob = toProbability(sel?.modelProb ?? sel?.probability ?? sel?.prob);
          if (label && prob !== undefined) markets[label] = prob;
        }
      }
    }

    const forecast = {
      homeWin: toProbability(probs.homeWin ?? probs.home ?? item.homeWin ?? item.homeProbability),
      draw: toProbability(probs.draw ?? probs.tie ?? item.draw),
      awayWin: toProbability(probs.awayWin ?? probs.away ?? item.awayWin ?? item.awayProbability),
      totalLine: totals.line,
      over: totals.over,
      under: totals.under,
      bttsYes: toProbability(probs.bttsYes ?? probs.btts ?? markets['Both Teams To Score']),
      confidence: toProbability(item.confidence ?? probs.confidence),
      capturedAt: num(item.capturedAt ?? item.updatedAt) ?? now,
      modelVersion: typeof item.modelVersion === 'string' ? item.modelVersion : undefined,
      ...(Object.keys(markets).length ? { markets } : {})
    };

    // A row with no usable probability is noise.
    if (
      forecast.homeWin === undefined &&
      forecast.draw === undefined &&
      forecast.awayWin === undefined &&
      forecast.over === undefined &&
      !Object.keys(markets).length
    ) {
      continue;
    }

    const matchId = String(item.matchId ?? item.fixtureId ?? item.id ?? item.key ?? '').trim() ||
      `${sportId}-${normName(homeTeam).replace(/ /g, '-')}-${normName(awayTeam).replace(/ /g, '-')}-${dayKey}`;

    out.push({
      sportId,
      dayKey,
      matchId,
      teamKey: teamKeyOf(homeTeam, awayTeam),
      homeTeam,
      awayTeam,
      league: String(item.league ?? item.tournament ?? item.competition ?? '').trim(),
      startTime,
      forecast
    });
  }
  return out;
}

// ── Internal writes ──────────────────────────────────────────────────────────

export const ingestBatch = internalMutation({
  args: {
    peer: v.string(),
    source: v.string(),
    items: v.array(v.any())
  },
  handler: async (ctx, args) => {
    const peer = args.peer.toLowerCase();
    if (!(PEER_IDS as readonly string[]).includes(peer)) throw new Error(`Unknown peer: ${peer}`);
    if (args.items.length > MAX_ITEMS) throw new Error(`Batch too large (max ${MAX_ITEMS})`);
    const now = Date.now();
    let written = 0;

    for (const raw of args.items) {
      const item = raw as NormalisedSignal;
      if (!item?.sportId || !item?.matchId) continue;
      const existing = await ctx.db
        .query('ewinSignals')
        .withIndex('by_peer_match', (q) =>
          q.eq('peer', peer).eq('sportId', item.sportId as any).eq('dayKey', item.dayKey).eq('matchId', item.matchId)
        )
        .first();
      const doc = {
        peer,
        source: args.source,
        sportId: item.sportId as any,
        dayKey: item.dayKey,
        matchId: item.matchId,
        teamKey: item.teamKey,
        homeTeam: item.homeTeam,
        awayTeam: item.awayTeam,
        league: item.league ?? '',
        startTime: item.startTime,
        forecast: item.forecast,
        modelVersion: item.forecast?.modelVersion,
        updatedAt: now,
        expiresAt: now + SIGNAL_TTL_MS
      };
      if (existing) await ctx.db.patch(existing._id, doc);
      else await ctx.db.insert('ewinSignals', doc);
      written += 1;
    }

    const state = await ctx.db.query('ewinPeerState').withIndex('by_peer', (q) => q.eq('peer', peer)).unique();
    const patch = {
      peer,
      status: written > 0 ? 'online' : 'empty',
      lastSyncAt: now,
      lastSource: args.source,
      lastCount: written,
      lastError: undefined as string | undefined,
      updatedAt: now
    };
    if (state) await ctx.db.patch(state._id, patch);
    else await ctx.db.insert('ewinPeerState', { ...patch, consecutiveFailures: 0 });

    return { peer, written };
  }
});

export const markPeerFailure = internalMutation({
  args: { peer: v.string(), error: v.string() },
  handler: async (ctx, args) => {
    const peer = args.peer.toLowerCase();
    const now = Date.now();
    const state = await ctx.db.query('ewinPeerState').withIndex('by_peer', (q) => q.eq('peer', peer)).unique();
    const note = args.error.slice(0, 200);
    if (state) {
      await ctx.db.patch(state._id, {
        status: 'error',
        lastError: note,
        consecutiveFailures: (state.consecutiveFailures ?? 0) + 1,
        updatedAt: now
      });
    } else {
      await ctx.db.insert('ewinPeerState', {
        peer,
        status: 'error',
        lastError: note,
        consecutiveFailures: 1,
        lastSyncAt: 0,
        updatedAt: now
      });
    }
    return null;
  }
});

export const sweepExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const expired = await ctx.db
      .query('ewinSignals')
      .withIndex('by_expires', (q) => q.lt('expiresAt', now))
      .take(200);
    for (const row of expired) await ctx.db.delete(row._id);

    // Peer-only fixtures never enter the PulseOdds settlement path, so nothing
    // else would ever retire them. Keep two days of history for the schedule
    // and drop the rest before the table grows without bound.
    const fixtureCutoff = now - 48 * 60 * 60 * 1000;
    let fixturesRemoved = 0;
    for (const sportId of PEER_SPORT_IDS) {
      const stale = await ctx.db
        .query('predictorMatches')
        .withIndex('by_sport_startTime', (q) => q.eq('sportId', sportId).lt('startTime', fixtureCutoff))
        .take(120);
      for (const row of stale) {
        if (row.dataQuality !== 'peer-model') continue;
        await ctx.db.delete(row._id);
        fixturesRemoved += 1;
      }
    }
    return { removed: expired.length, fixturesRemoved };
  }
});

// ── Pull transport ───────────────────────────────────────────────────────────

/** Read a peer response, transparently un-gzipping PuntersEdge's feed. */
async function readPeerJson(res: Response): Promise<unknown> {
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (!type.includes('gzip')) {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const DS: any = (globalThis as any).DecompressionStream;
  if (!DS) throw new Error('gzip feed unsupported in this runtime');
  const stream = new Blob([bytes]).stream().pipeThrough(new DS('gzip'));
  return JSON.parse(await new Response(stream).text());
}

async function fetchPeerPayload(peer: PeerId, sportId?: string, dayKey?: string): Promise<{ payload: unknown; source: string }> {
  const token = peerToken();
  const errors: string[] = [];

  // 1. Peer HTTP feed (their public E-WIN endpoint).
  try {
    const url = new URL(peerEndpoint(peer));
    if (sportId) url.searchParams.set('sport', sportId);
    if (dayKey) url.searchParams.set('day', dayKey);
    const res = await fetch(url.toString(), {
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(12_000)
    });
    if (res.ok) {
      const body = await readPeerJson(res);
      // Translate the platform's native shape into the shared fixture shape;
      // fall back to the raw body so a peer can also publish our own format.
      const translated = translatePeerPayload(peer, body);
      return { payload: translated.fixtures.length ? translated : body, source: 'http' };
    }
    errors.push(`http ${res.status}`);
  } catch (error: any) {
    errors.push(`http: ${String(error?.message || error).slice(0, 80)}`);
  }

  // 2. Shared R2 snapshot written by the peer's collector.
  const key = `ewin/peers/${peer}/${sportId ?? 'all'}/${dayKey ?? 'latest'}.json`;
  const blob = await getJson(key);
  if (blob) return { payload: blob, source: 'r2' };
  errors.push('r2: empty');

  throw new Error(errors.join(' · '));
}

export const pullPeers = internalAction({
  args: { sportId: v.optional(v.string()), dayKey: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const results: { peer: string; source?: string; written?: number; fixtures?: number; error?: string }[] = [];
    for (const peer of PEER_IDS) {
      try {
        const { payload, source } = await fetchPeerPayload(peer, args.sportId, args.dayKey);
        const items = normalisePeerPayload(payload, {
          defaultSport: args.sportId,
          defaultDay: args.dayKey
        });
        if (!items.length) {
          await ctx.runMutation(internal.ewinBridge.markPeerFailure, { peer, error: 'no usable fixtures in payload' });
          results.push({ peer, source, written: 0, error: 'no usable fixtures' });
          continue;
        }
        const res = await ctx.runMutation(internal.ewinBridge.ingestBatch, { peer, source, items });
        // Populate the predictor schedule from the same feed: a peer that
        // publishes real fixtures should leave the AI Predictor populated even
        // when PulseOdds' own scrape for that sport came back empty.
        let fixtures = 0;
        try {
          const seeded = await seedPredictorFromPeer(ctx, peer, items);
          fixtures = seeded.fixtures;
        } catch (error: any) {
          console.warn('[ewinBridge] fixture seed skipped:', String(error?.message || error).slice(0, 140));
        }
        results.push({ peer, source, written: res.written, fixtures });
      } catch (error: any) {
        const message = String(error?.message || error).slice(0, 200);
        await ctx.runMutation(internal.ewinBridge.markPeerFailure, { peer, error: message });
        results.push({ peer, error: message });
      }
    }
    // Publish the live snapshot so /ewin/live and peer apps stay in step with
    // the same fixtures the predictor just refreshed.
    try {
      await ctx.runAction(internal.ewinBridge.publishSnapshot, {});
    } catch (error: any) {
      console.warn('[ewinBridge] snapshot publish skipped:', String(error?.message || error).slice(0, 120));
    }

    const ok = results.some((r) => (r.written ?? 0) > 0);
    await ctx.runMutation(internal.cronHealth.stampCron, {
      job: 'ewinPeers',
      ok,
      note: results
        .map((r) => `${r.peer}:${r.written ?? r.error ?? 'skip'}${r.fixtures ? `+${r.fixtures}fx` : ''}`)
        .join(' · ')
        .slice(0, 200)
    });
    return { pulledAt: Date.now(), results };
  }
});

// ── Push transport ───────────────────────────────────────────────────────────

export const pushSignals = action({
  args: { peer: v.string(), token: v.string(), payload: v.any() },
  handler: async (ctx, args): Promise<{ accepted: number }> => {
    if (!peerSecretMatches(args.token)) throw new Error('Unauthorized peer push.');
    const peer = args.peer.toLowerCase();
    if (!(PEER_IDS as readonly string[]).includes(peer)) throw new Error('Unknown peer.');
    const items = normalisePeerPayload(args.payload);
    if (!items.length) return { accepted: 0 };
    const res = await ctx.runMutation(internal.ewinBridge.ingestBatch, { peer, source: 'push', items });
    return { accepted: res.written };
  }
});

// ── Fixtures: the siblings populate the predictor schedule ──────────────────
//
// A peer signal is not just a forecast — it is a fixture PulseOdds may not have
// scraped yet. When a peer publishes CaveBettor/PuntersEdge probabilities for a
// match the predictor has no row for, this writes the fixture into
// `predictorMatches` with a scope built from those probabilities (fair odds,
// `oddsIsReal: false`). The existing predictor pipeline is never overwritten:
// rows already stored for the same teams are left untouched.

const PEER_SPORT_IDS = ['football', 'basketball', 'tennis', 'hockey', 'baseball'] as const;
const PEER_FIXTURE_LIMIT = 60;

export const upsertPeerFixtures = internalMutation({
  args: { peer: v.string(), items: v.array(v.any()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const peer = args.peer.toLowerCase();
    if (!(PEER_IDS as readonly string[]).includes(peer)) throw new Error(`Unknown peer: ${peer}`);
    const limit = Math.min(PEER_FIXTURE_LIMIT, Math.max(1, args.limit ?? PEER_FIXTURE_LIMIT));
    const now = Date.now();
    const inserted: {
      sportId: (typeof PEER_SPORT_IDS)[number];
      dayKey: string;
      matchId: string;
      homeTeam: string;
      awayTeam: string;
      startTime: number;
    }[] = [];

    for (const raw of args.items.slice(0, limit)) {
      const item = raw as NormalisedSignal;
      if (!item || !(PEER_SPORT_IDS as readonly string[]).includes(item.sportId)) continue;
      if (!item.homeTeam || !item.awayTeam) continue;
      const scope = buildPeerScope(item.sportId, item.homeTeam, item.awayTeam, item.forecast);
      if (!scope) continue;

      const existing = await ctx.db
        .query('predictorMatches')
        .withIndex('by_sport_day_team', (q) =>
          q
            .eq('sportId', item.sportId as any)
            .eq('dayKey', item.dayKey)
            .eq('homeTeam', item.homeTeam)
            .eq('awayTeam', item.awayTeam)
        )
        .first();
      if (existing) continue;

      await ctx.db.insert('predictorMatches', {
        dayKey: item.dayKey,
        sportId: item.sportId as any,
        matchId: item.matchId,
        league: item.league || '',
        homeTeam: item.homeTeam,
        awayTeam: item.awayTeam,
        startTime: item.startTime,
        source: peer,
        sourceUrl: peerEndpoint(peer as PeerId),
        marketsAvailable: Object.keys(scope.markets),
        scopes: scope,
        dataQuality: 'peer-model',
        status: 'upcoming' as const,
        createdAt: now
      });
      inserted.push({
        sportId: item.sportId as (typeof PEER_SPORT_IDS)[number],
        dayKey: item.dayKey,
        matchId: item.matchId,
        homeTeam: item.homeTeam,
        awayTeam: item.awayTeam,
        startTime: item.startTime
      });
    }
    return { peer, inserted };
  }
});

function peerVerdictReport(peer: string, homeTeam: string, awayTeam: string, league: string) {
  return {
    verdictSummary: `${homeTeam} vs ${awayTeam}${league ? ` (${league})` : ''} — fixture and probabilities supplied by the E-WIN ${peer} bridge. The PulseOdds engine re-expressed the peer model numbers as fair odds and ranked the selections below.`,
    valueAssessment: `Probabilities are ${peer} model output, not a verified bookmaker price. Compare them with live prices before acting.`,
    riskWarning: 'Peer-model fixture: odds are derived (1 / probability), so the displayed price is fair value — not a quote you can take.',
    tacticalRecommendation: 'Use these ranked selections as model reference and re-verify prices with your bookmaker.',
    crossCheckAnalysis: 'The E-WIN consensus strip on this card fuses all available model votes and reports their measured agreement.',
    crossCheckSteps: [
      `Step 1: ${peer} published this fixture and its model probabilities.`,
      'Step 2: PulseOdds converted each probability to fair decimal odds.',
      'Step 3: The deterministic engine ranked every market in the scope.',
      'Step 4: Fused with the other E-WIN model votes where available.'
    ],
    top3Selections: [],
    punterEdge: 'Sample the peer model at live prices; only stake where your bookmaker beats the fair price.',
    bookmakerBiasNote: 'No bookmaker margin is embedded in a derived price.',
    stakeAdvice: 'Stake only after checking a real price and your own bankroll limits.'
  };
}

/**
 * Turn the fixtures a peer just published into predictor rows, deterministic
 * verdicts and a populated day. Called from `pullPeers` so a working peer feed
 * means the predictor schedule is populated even when PulseOdds' own scrape for
 * that sport returned nothing.
 */
async function seedPredictorFromPeer(
  ctx: any,
  peer: string,
  items: any[]
): Promise<{ fixtures: number }> {
  const res = await ctx.runMutation(internal.ewinBridge.upsertPeerFixtures, {
    peer,
    items,
    limit: PEER_FIXTURE_LIMIT
  });
  const inserted: any[] = res?.inserted ?? [];
  if (!inserted.length) return { fixtures: 0 };

  const groups = new Map<string, any[]>();
  for (const row of inserted) {
    const key = `${row.sportId}|${row.dayKey}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  for (const [key, rows] of groups) {
    const [sportId, dayKey] = key.split('|');
    try {
      await ctx.runMutation(internal.predictor.insertVerdicts, {
        sportId: sportId as any,
        dayKey,
        verdicts: rows.map((row) => ({
          matchId: row.matchId,
          agentsRun: ['E-WIN peer bridge', `${peer} model`],
          citations: [peerEndpoint(peer as PeerId)],
          floor: 0,
          scopeSummary: `${row.homeTeam} vs ${row.awayTeam} — populated from the ${peer} feed.`,
          llmUsed: false,
          llmProvider: 'peer-model',
          aiReport: peerVerdictReport(peer, row.homeTeam, row.awayTeam, '')
        }))
      });
    } catch (error: any) {
      console.warn('[ewinBridge] peer verdict seed skipped:', String(error?.message || error).slice(0, 140));
    }
    try {
      await ctx.runMutation(internal.predictor.upsertDay, {
        sportId: sportId as any,
        dayKey,
        status: 'ready',
        sourcesUsed: ['ewin-peers', peer],
        message: `${rows.length} fixtures merged from the E-WIN ${peer} bridge.`
      });
    } catch (error: any) {
      console.warn('[ewinBridge] peer day seed skipped:', String(error?.message || error).slice(0, 140));
    }
  }

  return { fixtures: inserted.length };
}

/** Admin/ops trigger: pull both peers now and populate the schedule. */
export const seedFromPeers = action({
  args: {},
  handler: async (ctx): Promise<any> => {
    await requireAdminInAction(ctx);
    return ctx.runAction(internal.ewinBridge.pullPeers, {});
  }
});

// ── Reads (premium-gated) ────────────────────────────────────────────────────

/** One merged signal per (matchId) for a sport/day, with the peer rows folded in. */
export const listSignals = query({
  args: { sportId: sportValidator, dayKey: v.string() },
  handler: async (ctx, args) => {
    await requireMasterPass(ctx);
    const rows = await ctx.db
      .query('ewinSignals')
      .withIndex('by_sport_day', (q) => q.eq('sportId', args.sportId).eq('dayKey', args.dayKey))
      .take(600);

    const merged = new Map<string, any>();
    for (const row of rows) {
      // The same fixture can arrive with different peer match ids. Team identity
      // is the stable key, so two peers voting on one match always merge.
      const key = row.teamKey || row.matchId;
      const current = merged.get(key) ?? {
        sportId: row.sportId,
        dayKey: row.dayKey,
        matchId: row.matchId,
        teamKey: row.teamKey,
        homeTeam: row.homeTeam,
        awayTeam: row.awayTeam,
        peers: {},
        updatedAt: 0,
        weightVersion: undefined
      };
      current.peers[row.peer] = row.forecast;
      current.updatedAt = Math.max(current.updatedAt, row.updatedAt);
      merged.set(key, current);
    }
    return [...merged.values()];
  }
});

export const listSignalsRange = query({
  args: { sportId: sportValidator, fromDay: v.string(), toDay: v.string() },
  handler: async (ctx, args) => {
    await requireMasterPass(ctx);
    const rows = await ctx.db
      .query('ewinSignals')
      .withIndex('by_sport_day', (q) => q.eq('sportId', args.sportId).gte('dayKey', args.fromDay).lte('dayKey', args.toDay))
      .take(1200);
    const merged = new Map<string, any>();
    for (const row of rows) {
      const key = row.teamKey || row.matchId;
      const current = merged.get(key) ?? {
        sportId: row.sportId,
        dayKey: row.dayKey,
        matchId: row.matchId,
        teamKey: row.teamKey,
        homeTeam: row.homeTeam,
        awayTeam: row.awayTeam,
        peers: {},
        updatedAt: 0
      };
      current.peers[row.peer] = row.forecast;
      current.updatedAt = Math.max(current.updatedAt, row.updatedAt);
      merged.set(key, current);
    }
    return [...merged.values()];
  }
});

export const peerStatus = query({
  args: {},
  handler: async (ctx) => {
    await requireMasterPass(ctx);
    const states = await ctx.db.query('ewinPeerState').take(10);
    return states.map((s) => ({
      peer: s.peer,
      status: s.status,
      lastSyncAt: s.lastSyncAt,
      lastSource: s.lastSource,
      lastCount: s.lastCount,
      lastError: s.lastError,
      consecutiveFailures: s.consecutiveFailures ?? 0
    }));
  }
});

// ── Live snapshot publisher ─────────────────────────────────────────────────
// `functions/ewin/[[path]].js` serves `/ewin/live` from R2. This action writes
// that object after each sync so peer apps and the public /live page have real
// fixtures (never invented ones) plus the promoted model version.
export const snapshotSource = internalQuery({
  args: {},
  handler: async (ctx) => {
    const model = await ctx.db.query('ewinModelState').withIndex('by_scope', (q) => q.eq('scope', 'all')).unique();
    const sports = ['football', 'basketball', 'tennis', 'hockey', 'baseball'] as const;
    const from = Date.now() - 3 * 60 * 60 * 1000;
    const fixtures: any[] = [];
    for (const sportId of sports) {
      const rows = await ctx.db
        .query('predictorMatches')
        .withIndex('by_sport_startTime', (q) => q.eq('sportId', sportId).gte('startTime', from))
        .order('asc')
        .take(14);
      for (const row of rows) {
        fixtures.push({
          sportId,
          league: row.league,
          homeTeam: row.homeTeam,
          awayTeam: row.awayTeam,
          startTime: row.startTime,
          status: row.status ?? 'upcoming'
        });
      }
    }
    return {
      model: model
        ? {
            version: model.version,
            weights: model.weights,
            brier: model.brier,
            samples: model.samples,
            status: model.status
          }
        : null,
      fixtures
    };
  }
});

export const publishSnapshot = internalAction({
  args: {},
  handler: async (ctx): Promise<{ ok: boolean; fixtures: number; error?: string }> => {
    const source: any = await ctx.runQuery(internal.ewinBridge.snapshotSource, {});
    const payload = {
      publisher: 'pulseodds',
      generatedAt: Date.now(),
      model: source?.model ?? null,
      fixtures: (source?.fixtures ?? []).slice(0, 80)
    };
    const result = await putJson('ewin/live/latest.json', payload);
    return { ok: result.ok, fixtures: payload.fixtures.length, error: result.error };
  }
});

/** Internal status used by the retrain loop and health checks. */
export const statusInternal = internalQuery({
  args: {},
  handler: async (ctx) => {
    const [states, sample] = await Promise.all([
      ctx.db.query('ewinPeerState').take(10),
      ctx.db.query('ewinSignals').take(1)
    ]);
    return {
      peers: states.map((s) => ({ peer: s.peer, status: s.status, lastSyncAt: s.lastSyncAt, lastCount: s.lastCount })),
      hasSignals: sample.length > 0
    };
  }
});
