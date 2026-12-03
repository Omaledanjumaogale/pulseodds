// Client-side bridge for the AI Predictor. Wraps the Convex predictor API and
// reuses the existing `analyzeScope` engine + `filterHighConfidence` to compute
// live probabilities from the cached scopes (no engine duplication).

import { api, queryConvex, callConvex, actionConvex, getSessionId } from './convexClient';
import { watTodayKey, watDayKeyFor } from './watTime';
import { analyzeScope, filterHighConfidence, type Analysis, type ScopeState, type SportId } from './engine';
import { DEFAULT_CONFIDENCE_FLOOR, type PredictorDay, type PredictorMatch, type PredictorRun, type PredictorSportId } from './predictorTypes';
import { liveFixturesFromPayloads, type LivePeerFeed } from './ewinFixtures';

export function todayKey(): string {
  return watTodayKey();
}

export function dayKeyFor(offsetDays: number, base?: Date): string {
  return watDayKeyFor(offsetDays, base ?? new Date());
}

export function dayKeyToLabel(key: string): string {
  const [y, m, d] = key.split('-').map(Number);
  if (!y || !m || !d) return key;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

// Start/end of a UTC dayKey in epoch ms.
export function dayBounds(key: string): { from: number; to: number } {
  const [y, m, d] = key.split('-').map(Number);
  const from = Date.UTC(y || 0, (m || 1) - 1, d || 1);
  return { from, to: from + 24 * 60 * 60 * 1000 - 1 };
}

export function predictorSportToSportId(sportId: PredictorSportId): SportId {
  return sportId as SportId;
}

export async function fetchPredictorMatchesInRange(
  sportId: PredictorSportId,
  fromDay: string,
  toDay: string
): Promise<PredictorMatch[]> {
  return queryConvex<PredictorMatch[]>(api.predictor.listMatchesInRange, { sportId, fromDay, toDay });
}

/**
 * Live fixture feed served by the site's own Pages Function (`/ewin/fixtures`),
 * which edge-caches the CaveBettor and PuntersEdge payloads. Used to fill the
 * schedule immediately instead of waiting for the next Convex cache cycle.
 * Rejects on network/HTTP failure so the caller can fall back silently.
 *
 * The feed is requested per sport (`?sport=`) so a phone downloads only the
 * slate it is about to render instead of every peer fixture, and Cloudflare
 * caches each sport's document separately.
 */
export async function fetchLiveFixtures(
  sportId: PredictorSportId,
  fromDay: string,
  toDay: string
): Promise<LivePeerFeed> {
  const res = await fetch(`/ewin/fixtures?sport=${encodeURIComponent(sportId)}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(12_000)
  });
  if (!res.ok) throw new Error(`live feed http ${res.status}`);
  const payload = await res.json();
  return liveFixturesFromPayloads(payload, { sportId, fromDay, toDay });
}

export async function fetchPredictorDaysInRange(
  sportId: PredictorSportId,
  fromDay: string,
  toDay: string
): Promise<PredictorDay[]> {
  return queryConvex<PredictorDay[]>(api.predictor.listDaysInRange, { sportId, fromDay, toDay });
}

export async function fetchPredictorDay(sportId: PredictorSportId, dayKey: string): Promise<PredictorDay | null> {
  return queryConvex<PredictorDay | null>(api.predictor.getDay, { sportId, dayKey });
}

export async function fetchPredictorMatches(sportId: PredictorSportId, dayKey: string): Promise<PredictorMatch[]> {
  return queryConvex<PredictorMatch[]>(api.predictor.listMatches, { sportId, dayKey });
}

export async function fetchPredictorVerdict(dayKey: string, matchId: string): Promise<{
  aiReport?: any;
  greatMindsDebate?: any;
  dailyPnlSummary?: any;
  llmUsed?: boolean;
  llmProvider?: string;
} | null> {
  return queryConvex(api.predictor.getVerdict, { dayKey, matchId });
}

// saveDailyPnlSummary was moved server-side (internalMutation): the PnL
// settlement engine in convex/scores.ts is the only writer, so the client
// wrapper was removed (P0: unauthenticated premium writes are no longer
// possible).

export async function fetchActiveRun(sportId: PredictorSportId, dayKey: string): Promise<PredictorRun | null> {
  return queryConvex<PredictorRun | null>(api.predictor.getActiveRun, { sportId, dayKey });
}

export async function startPredictorRefresh(
  sportId: PredictorSportId,
  dayKey: string,
  incremental = false
): Promise<{ runId: string; alreadyRunning: boolean }> {
  return callConvex<{ runId: string; alreadyRunning: boolean }>(api.predictor.startRefresh, { sportId, dayKey, incremental });
}

export async function updateMatchResult(
  matchId: string,
  dayKey: string,
  finalScore: string,
  status: 'upcoming' | 'inplay' | 'finished' = 'finished'
): Promise<{ dayKey: string; matchId: string; finalScore: string; status: string }> {
  return callConvex(api.predictor.updateMatchResult, { matchId, dayKey, finalScore, status });
}

export async function bootstrapTodayAllSports(): Promise<{ seeded: number; message: string }> {
  return actionConvex<{ seeded: number; message: string }>(api.predictor.bootstrapToday, {});
}

// Schedule a server-side score sync so finished matches get their final
// scorelines + verdict grades without waiting for the next 5-minute cron tick.
// includePastDays also settles the previous 7 days (the multi-day Finished tab).
export async function triggerScoreSync(opts: { dayKey?: string; includePastDays?: boolean } = {}): Promise<{ ok: boolean; message: string }> {
  return callConvex<{ ok: boolean; message: string }>(api.scores.triggerScoreSync, opts);
}

export function emptyAnalysis(): Analysis {
  return {
    headline: 'Unavailable',
    chips: [],
    profiles: [],
    picks: [],
    metrics: [],
    masterLedger: null,
    masterRankings: []
  };
}

// Coerce an arbitrary persisted scope into something the engine can traverse
// without throwing. The predictor only ever stores CachedScope-shaped scopes,
// but stale/corrupt rows must degrade gracefully instead of producing a 500.
function sanitizeScope(raw: unknown): ScopeState {
  if (!raw || typeof raw !== 'object') return { id: '', title: '', teamA: '', teamB: '', markets: {} };
  const s = raw as Record<string, unknown>;
  const markets = (s.markets && typeof s.markets === 'object' ? s.markets : {}) as Record<string, unknown>;
  return {
    id: typeof s.id === 'string' ? s.id : '',
    title: typeof s.title === 'string' ? s.title : '',
    teamA: typeof s.teamA === 'string' ? s.teamA : '',
    teamB: typeof s.teamB === 'string' ? s.teamB : '',
    leaguePreset: typeof s.leaguePreset === 'string' ? s.leaguePreset : undefined,
    markets
  } as ScopeState;
}

// Run the existing deterministic engine over a cached scope and keep only
// selections that clear the confidence floor (Amara Obi's filter).
export function analyzeCachedMatch(match: PredictorMatch, floor = DEFAULT_CONFIDENCE_FLOOR): {
  analysis: Analysis;
  qualifying: ReturnType<typeof filterHighConfidence>;
} {
  const scope = sanitizeScope(match.scopes);
  let analysis: Analysis;
  try {
    analysis = analyzeScope(predictorSportToSportId(match.sportId), scope);
  } catch {
    analysis = emptyAnalysis();
  }
  const qualifying = filterHighConfidence(analysis, floor);
  return { analysis, qualifying };
}

// ── Realtime presence (native heartbeat) ───────────────────────────────────────
// Non-throwing helper: heartbeat the current session on an interval. The online
// count is read via the live presence.list WebSocket subscription in the UI
// (no polling reads).

export async function heartbeatPresence(sportId: string): Promise<void> {
  try {
    await callConvex(api.presence.update, { owner: getSessionId(), sportId });
  } catch (_) {
    /* non-fatal — presence is best-effort */
  }
}
