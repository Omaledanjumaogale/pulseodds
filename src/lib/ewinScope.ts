// Peer-scope builder — turns a sister-platform forecast into the market scope
// the PulseOdds engine already understands.
//
// When CaveBettor or PuntersEdge publishes a fixture with model probabilities,
// PulseOdds can populate its schedule from that feed even before its own scrape
// reaches the fixture. The engine reads decimal odds, so the peer probability is
// converted to fair odds (1 / p); the scope is stamped `oddsIsReal: false` so no
// pick is ever presented as a verified bookmaker price.
//
// This module is pure and shared by the Convex bridge (`convex/ewinBridge.ts`)
// and unit tests.

export type PeerScopeSport = 'football' | 'basketball' | 'tennis' | 'hockey' | 'baseball';

export interface PeerScopeForecast {
  homeWin?: number;
  draw?: number;
  awayWin?: number;
  totalLine?: number;
  over?: number;
  under?: number;
  bttsYes?: number;
  confidence?: number;
  capturedAt?: number;
  modelVersion?: string;
}

export interface PeerScopeMarket {
  id: string;
  kind: 'ou' | 'handicap' | 'winner' | 'threeway' | 'yesno' | 'correctScore';
  title: string;
  primary?: boolean;
  pairs?: { line: number; over: number | null; under: number | null }[];
  odds?: Record<string, number>;
}

export interface PeerScope {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  markets: Record<string, PeerScopeMarket>;
  _meta: {
    oddsIsReal: false;
    derivedFrom: 'peer-model';
    capturedAt: number;
    modelVersion?: string;
  };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

function asProbability(raw: unknown): number | undefined {
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  if (!Number.isFinite(n)) return undefined;
  const p = n > 1 && n < 100 ? n / 100 : n;
  if (!(p > 0.01 && p < 0.99)) return undefined;
  return p;
}

/** Fair decimal odds from a probability, or null when unusable. */
export function oddsFromProbability(raw: unknown): number | null {
  const p = asProbability(raw);
  if (p === undefined) return null;
  const odds = 1 / p;
  if (!Number.isFinite(odds) || odds <= 1 || odds > 50) return null;
  return round2(odds);
}

function twoWay(a?: number, b?: number): Record<string, number> | null {
  const pa = asProbability(a);
  const pb = asProbability(b);
  if (pa === undefined && pb === undefined) return null;
  const home = pa ?? 1 - (pb as number);
  const away = pb ?? 1 - home;
  const oa = oddsFromProbability(home);
  const ob = oddsFromProbability(away);
  if (oa === null || ob === null) return null;
  return { a: oa, b: ob };
}

function threeWay(f: PeerScopeForecast): Record<string, number> | null {
  const home = asProbability(f.homeWin);
  const draw = asProbability(f.draw);
  const away = asProbability(f.awayWin);
  if (home === undefined && away === undefined) return null;
  let h = home ?? 0.35;
  let d = draw ?? undefined;
  let a = away ?? 0.35;
  if (d === undefined) d = Math.max(0.05, 1 - h - a);
  const sum = h + d + a;
  if (!(sum > 0)) return null;
  h /= sum;
  d /= sum;
  a /= sum;
  const oh = oddsFromProbability(h);
  const od = oddsFromProbability(d);
  const oa = oddsFromProbability(a);
  if (oh === null || od === null || oa === null) return null;
  return { home: oh, draw: od, away: oa };
}

function totalPair(f: PeerScopeForecast, fallbackLine: number): { line: number; over: number | null; under: number | null } | null {
  const over = asProbability(f.over);
  const under = asProbability(f.under);
  if (over === undefined && under === undefined) return null;
  const line = Number.isFinite(f.totalLine) ? (f.totalLine as number) : fallbackLine;
  return {
    line,
    over: over === undefined ? null : oddsFromProbability(over),
    under: under === undefined ? null : oddsFromProbability(under)
  };
}

/**
 * Build the engine scope for one peer fixture.
 *
 * Returns null when the forecast carries no usable probability — a fixture with
 * no model number would only add noise to the schedule.
 */
export function buildPeerScope(
  sportId: string,
  homeTeam: string,
  awayTeam: string,
  forecast: PeerScopeForecast
): PeerScope | null {
  const markets: Record<string, PeerScopeMarket> = {};
  const capturedAt = Number.isFinite(forecast.capturedAt) ? (forecast.capturedAt as number) : Date.now();

  if (sportId === 'football') {
    const result = threeWay(forecast);
    if (result) markets.result = { id: 'result', kind: 'threeway', title: '1X2 Result', primary: true, odds: result };
    const btts = twoWay(forecast.bttsYes);
    if (btts) markets.btts = { id: 'btts', kind: 'yesno', title: 'BTTS / Goal Goal', odds: { yes: btts.a, no: btts.b } };
    const total = totalPair(forecast, 2.5);
    if (total) markets.mainTotal = { id: 'mainTotal', kind: 'ou', title: 'Match Total Goals', primary: true, pairs: [total] };
  } else if (sportId === 'hockey') {
    const result = threeWay(forecast);
    if (result) markets.result = { id: 'result', kind: 'threeway', title: 'Regulation Result', primary: true, odds: result };
    const moneyline = twoWay(forecast.homeWin, forecast.awayWin);
    if (moneyline) markets.moneyline = { id: 'moneyline', kind: 'winner', title: 'Moneyline (incl. OT)', primary: true, odds: moneyline };
    const total = totalPair(forecast, 5.5);
    if (total) markets.mainTotal = { id: 'mainTotal', kind: 'ou', title: 'Puck Line Total', primary: true, pairs: [total] };
  } else if (sportId === 'baseball') {
    const winner = twoWay(forecast.homeWin, forecast.awayWin);
    if (winner) markets.winner = { id: 'winner', kind: 'winner', title: 'Moneyline Winner', primary: true, odds: winner };
    const total = totalPair(forecast, 8.5);
    if (total) markets.gameTotal = { id: 'gameTotal', kind: 'ou', title: 'Game Total Runs', primary: true, pairs: [total] };
  } else {
    // basketball / tennis — moneyline + total
    const winner = twoWay(forecast.homeWin, forecast.awayWin);
    if (winner) markets.winner = { id: 'winner', kind: 'winner', title: 'Moneyline Winner', primary: true, odds: winner };
    const total = totalPair(forecast, sportId === 'tennis' ? 22.5 : 219.5);
    if (total) markets.mainTotal = { id: 'mainTotal', kind: 'ou', title: sportId === 'tennis' ? 'Total Games' : 'Game Total Points', primary: true, pairs: [total] };
  }

  if (!Object.keys(markets).length) return null;

  return {
    id: 'ft',
    title: 'Full Time',
    teamA: homeTeam,
    teamB: awayTeam,
    markets,
    _meta: {
      oddsIsReal: false,
      derivedFrom: 'peer-model',
      capturedAt,
      ...(forecast.modelVersion ? { modelVersion: forecast.modelVersion } : {})
    }
  };
}
