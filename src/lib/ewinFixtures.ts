// Live fixture feed for the AI Predictor.
//
// The scheduled cache (`predictorMatches`) is filled by the Convex pipeline.
// When that cache is empty — a fresh deployment, a cold day, or the window the
// user just opened — the predictor would otherwise show an empty schedule even
// though the E-WIN sisters are publishing real fixtures every few minutes.
//
// `functions/ewin/[[path]].js` serves `/ewin/fixtures`: the raw CaveBettor and
// PuntersEdge payloads, edge-cached. This module turns those payloads into
// `PredictorMatch` rows through the same adapters + normaliser the Convex
// bridge uses, so both paths agree on ids, team keys and derived odds.
//
// Nothing here is invented: a row exists only because a sister platform
// published the fixture and its model probability. Prices are derived
// (1 / probability) and stamped `oddsIsReal: false`.

import { translatePeerPayload } from './ewinAdapters';
import { normalisePeerPayload, teamKeyOf, type NormalisedSignal } from './ewinNormalise';
import { buildPeerScope } from './ewinScope';
import type { PredictorMatch, PredictorSportId } from './predictorTypes';

export const LIVE_PEER_IDS = ['cavebettor', 'puntersedge'] as const;
export type LivePeerId = (typeof LIVE_PEER_IDS)[number];

const PREDICTOR_SPORT_IDS: PredictorSportId[] = ['football', 'basketball', 'tennis', 'hockey', 'baseball'];

export interface LivePeerPayloads {
  cavebettor?: unknown;
  puntersedge?: unknown;
  fetchedAt?: number;
  online?: Partial<Record<LivePeerId, boolean>>;
}

export interface LivePeerFeed {
  fixtures: PredictorMatch[];
  fetchedAt: number;
  peers: { id: LivePeerId; online: boolean; count: number }[];
}

function peerStatus(raw: string | undefined): 'upcoming' | 'inplay' | 'finished' {
  const value = String(raw ?? '').toLowerCase();
  if (value === 'finished' || value === 'ft' || value === 'ended' || value === 'final') return 'finished';
  if (value === 'live' || value === 'inplay' || value === 'in-play' || value === 'playing' || value === 'halftime' || value === 'half-time') return 'inplay';
  return 'upcoming';
}

function toMatchRows(
  peer: LivePeerId,
  signals: NormalisedSignal[],
  fetchedAt: number
): PredictorMatch[] {
  const rows: PredictorMatch[] = [];
  for (const signal of signals) {
    if (!PREDICTOR_SPORT_IDS.includes(signal.sportId as PredictorSportId)) continue;
    // Peer rows are only useful once the engine can read a market from them.
    const scope = buildPeerScope(signal.sportId, signal.homeTeam, signal.awayTeam, signal.forecast);
    if (!scope) continue;
    rows.push({
      _id: `live:${peer}:${signal.matchId}`,
      dayKey: signal.dayKey,
      sportId: signal.sportId as PredictorSportId,
      matchId: signal.matchId,
      league: signal.league,
      homeTeam: signal.homeTeam,
      awayTeam: signal.awayTeam,
      startTime: signal.startTime,
      source: peer,
      marketsAvailable: Object.keys(scope.markets),
      scopes: scope,
      status: peerStatus(signal.status),
      ...(signal.finalScore ? { finalScore: signal.finalScore } : {}),
      dataQuality: 'peer-model',
      createdAt: fetchedAt
    });
  }
  return rows;
}

/**
 * Build predictor rows from the live peer payloads. The result is filtered to
 * the requested sport/window when those are supplied, and deduplicated by team
 * key so two peers describing the same fixture yield one card.
 */
export function liveFixturesFromPayloads(
  payloads: LivePeerPayloads,
  opts: { sportId?: PredictorSportId | null; fromDay?: string; toDay?: string } = {}
): LivePeerFeed {
  const fetchedAt = payloads.fetchedAt ?? Date.now();
  const peers: LivePeerFeed['peers'] = [];
  const byTeamKey = new Map<string, PredictorMatch>();

  for (const peer of LIVE_PEER_IDS) {
    const payload = payloads[peer];
    if (payload === undefined || payload === null) {
      peers.push({ id: peer, online: false, count: 0 });
      continue;
    }
    const translated = translatePeerPayload(peer, payload);
    const signals = normalisePeerPayload(translated.fixtures.length ? translated : payload, { now: fetchedAt });
    const rows = toMatchRows(peer, signals, fetchedAt);
    peers.push({ id: peer, online: true, count: rows.length });
    for (const row of rows) {
      const key = teamKeyOf(row.homeTeam, row.awayTeam);
      // CaveBettor carries the richer forecast (totals + markets), so it wins
      // when both peers publish the same fixture.
      if (!byTeamKey.has(key) || peer === 'cavebettor') byTeamKey.set(key, row);
    }
  }

  let fixtures = [...byTeamKey.values()];
  if (opts.sportId) fixtures = fixtures.filter((f) => f.sportId === opts.sportId);
  if (opts.fromDay) fixtures = fixtures.filter((f) => f.dayKey >= opts.fromDay!);
  if (opts.toDay) fixtures = fixtures.filter((f) => f.dayKey <= opts.toDay!);
  fixtures.sort((a, b) => a.startTime - b.startTime || a.matchId.localeCompare(b.matchId));

  return { fixtures, fetchedAt, peers };
}

/**
 * Merge the live feed into the scheduled cache. Stored rows always win: they
 * carry real bookmaker prices and the pipeline's own ids, so a live peer row
 * can only add a fixture the cache does not have yet.
 */
export function mergePredictorMatches(
  stored: PredictorMatch[],
  live: PredictorMatch[]
): PredictorMatch[] {
  if (!live.length) return stored;
  if (!stored.length) return live;
  const seen = new Set<string>();
  for (const row of stored) {
    seen.add(row.matchId);
    seen.add(teamKeyOf(row.homeTeam, row.awayTeam));
  }
  const extra = live.filter((row) => {
    const key = teamKeyOf(row.homeTeam, row.awayTeam);
    if (seen.has(row.matchId) || seen.has(key)) return false;
    seen.add(row.matchId);
    seen.add(key);
    return true;
  });
  return extra.length ? [...stored, ...extra] : stored;
}
