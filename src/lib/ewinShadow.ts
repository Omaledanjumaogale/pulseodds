// Shadow grading for peer-model fixtures.
//
// Peer rows are deliberately excluded from the ensemble's training evidence:
// their prices are DERIVED from the same peer models, so grading them would let
// a model certify itself (circular evidence). That exclusion left the peer
// weights with no measured track record at all.
//
// This module closes that gap honestly. A peer-model fixture is graded against
// the real final score and the observations land in a SEPARATE shadow store
// (`ewinShadowGrades`) that the weight learner never reads. The shadow track
// therefore answers "how calibrated is CaveBettor's own number?" without ever
// feeding that answer back into the blend that consumes it.
//
// Pure and shared with unit tests; the Convex mutation only persists the rows.

import { gradeSelection } from './predictorTypes';
import type { PeerScope, PeerScopeMarket, PeerScopeSport } from './ewinScope';

export type ShadowMarketFamily = 'winner' | 'total';

export interface ShadowObservation {
  /** `matchId|market|selection|peer` — makes re-grading a fixture idempotent. */
  key: string;
  peer: string;
  sportId: PeerScopeSport;
  marketFamily: ShadowMarketFamily;
  probability: number;
  outcome: 0 | 1;
  dayKey: string;
}

export interface ShadowInput {
  peer: string;
  matchId: string;
  sportId: PeerScopeSport;
  dayKey: string;
  homeTeam: string;
  awayTeam: string;
  finalScore: string;
  scope: PeerScope | null | undefined;
}

/** Fair odds → probability, matching how `buildPeerScope` stored the price. */
function probabilityOf(odds: unknown): number | undefined {
  const n = typeof odds === 'number' ? odds : Number(odds);
  if (!Number.isFinite(n) || n <= 1) return undefined;
  const p = 1 / n;
  if (!(p > 0.01 && p < 0.99)) return undefined;
  return Math.round(p * 10000) / 10000;
}

function selectionsOf(
  market: PeerScopeMarket,
  homeTeam: string,
  awayTeam: string
): { label: string; odds: unknown; family: ShadowMarketFamily }[] {
  if (market.kind === 'winner' && market.odds) {
    return [
      { label: homeTeam, odds: market.odds.a, family: 'winner' },
      { label: awayTeam, odds: market.odds.b, family: 'winner' }
    ];
  }
  if (market.kind === 'threeway' && market.odds) {
    return [
      { label: homeTeam, odds: market.odds.home, family: 'winner' },
      { label: 'Draw', odds: market.odds.draw, family: 'winner' },
      { label: awayTeam, odds: market.odds.away, family: 'winner' }
    ];
  }
  if (market.kind === 'ou' && Array.isArray(market.pairs)) {
    return market.pairs.flatMap((pair) => [
      { label: `Over ${pair.line}`, odds: pair.over, family: 'total' as const },
      { label: `Under ${pair.line}`, odds: pair.under, family: 'total' as const }
    ]);
  }
  return [];
}

/**
 * Grade every independently readable market in a peer scope against the final
 * score. Selections the grader cannot settle (tennis totals, pushes, missing
 * scorelines) are dropped rather than counted as losses.
 */
export function peerScopeShadowObservations(input: ShadowInput): ShadowObservation[] {
  const { peer, matchId, sportId, dayKey, homeTeam, awayTeam, finalScore, scope } = input;
  if (!peer || !matchId || !finalScore || !scope || !scope.markets) return [];
  const markets = Object.values(scope.markets);
  const out: ShadowObservation[] = [];

  for (const market of markets) {
    for (const selection of selectionsOf(market, homeTeam, awayTeam)) {
      const probability = probabilityOf(selection.odds);
      if (probability === undefined) continue;
      const grade = gradeSelection(selection.label, market.title, finalScore, {
        sportId,
        homeTeam,
        awayTeam,
        marketId: market.id
      });
      if (grade !== 'win' && grade !== 'loss') continue;
      out.push({
        key: `${matchId}|${market.id}|${selection.label}|${peer}`,
        peer,
        sportId,
        marketFamily: selection.family,
        probability,
        outcome: grade === 'win' ? 1 : 0,
        dayKey
      });
    }
  }
  return out;
}

export interface ShadowScore {
  peer: string;
  samples: number;
  wins: number;
  winRatePct: number | null;
  brier: number | null;
  logLoss: number | null;
}

/**
 * Summarise shadow observations per peer. This is a *report*, never an input to
 * `learnWeights` — the blend keeps learning only from independent evidence.
 */
export function shadowScores(rows: { peer: string; probability: number; outcome: number }[]): ShadowScore[] {
  const buckets = new Map<string, { n: number; wins: number; brier: number; logLoss: number }>();
  for (const row of rows) {
    if (!(row.probability > 0 && row.probability < 1)) continue;
    if (row.outcome !== 0 && row.outcome !== 1) continue;
    const b = buckets.get(row.peer) ?? { n: 0, wins: 0, brier: 0, logLoss: 0 };
    const p = row.probability;
    b.n += 1;
    b.wins += row.outcome;
    b.brier += (p - row.outcome) ** 2;
    b.logLoss += -(row.outcome * Math.log(p) + (1 - row.outcome) * Math.log(1 - p));
    buckets.set(row.peer, b);
  }
  return [...buckets.entries()]
    .map(([peer, b]) => ({
      peer,
      samples: b.n,
      wins: b.wins,
      winRatePct: b.n ? Math.round((b.wins / b.n) * 1000) / 10 : null,
      brier: b.n ? Math.round((b.brier / b.n) * 10000) / 10000 : null,
      logLoss: b.n ? Math.round((b.logLoss / b.n) * 10000) / 10000 : null
    }))
    .sort((a, b) => a.peer.localeCompare(b.peer));
}
