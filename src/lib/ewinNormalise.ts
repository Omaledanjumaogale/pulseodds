// Shared normalisation for E-WIN peer payloads.
//
// This module is pure (no Convex, no browser APIs) so the SAME code validates a
// peer payload everywhere it arrives:
//   • Convex  — `convex/ewinBridge.ts` ingests pulled/pushed signals.
//   • Browser — `src/lib/ewinFixtures.ts` turns the live peer feed into
//               predictor rows when the day cache has not been filled yet.
//
// Accepts `{fixtures:[…]}`, `{predictions:[…]}`, `{signals:[…]}` or a bare
// array. Every field is independently validated; unusable rows are dropped
// instead of throwing, because a single malformed peer row must never take the
// predictor down.

export const PEER_SIGNAL_MAX_ITEMS = 300;

export interface NormalisedSignalForecast {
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
}

export interface NormalisedSignal {
  sportId: string;
  dayKey: string;
  matchId: string;
  teamKey: string;
  homeTeam: string;
  awayTeam: string;
  league: string;
  startTime: number;
  status?: string;
  finalScore?: string;
  forecast: NormalisedSignalForecast;
}

export function toProbability(raw: unknown): number | undefined {
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  if (!Number.isFinite(n)) return undefined;
  const p = n > 1 ? n / 100 : n;
  if (p <= 0.005 || p >= 0.995) return undefined;
  return Math.round(p * 10000) / 10000;
}

export function num(raw: unknown): number | undefined {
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

export const SPORT_ALIASES: Record<string, string> = {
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

function findTotal(probabilities: Record<string, unknown>): { line?: number; over?: number; under?: number } {
  const directLine = num(probabilities.totalLine ?? probabilities.line);
  const over = toProbability(probabilities.over ?? probabilities.overProb ?? probabilities.overProbability);
  const under = toProbability(probabilities.under ?? probabilities.underProb ?? probabilities.underProbability);
  return { line: directLine, over, under };
}

function scoreString(raw: unknown): string | undefined {
  if (typeof raw === 'string' && /^\d+\s*[-:]\s*\d+$/.test(raw.trim())) return raw.trim();
  const score = raw as any;
  if (score && Number.isFinite(Number(score.home)) && Number.isFinite(Number(score.away))) {
    return `${Number(score.home)}-${Number(score.away)}`;
  }
  return undefined;
}

/**
 * Convert whatever a peer publishes into the shared signal shape.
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
  for (const item of list.slice(0, PEER_SIGNAL_MAX_ITEMS)) {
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

    const dayKey =
      typeof item.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.dayKey)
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

    const forecast: NormalisedSignalForecast = {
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

    const matchId =
      String(item.matchId ?? item.fixtureId ?? item.id ?? item.key ?? '').trim() ||
      `${sportId}-${normName(homeTeam).replace(/ /g, '-')}-${normName(awayTeam).replace(/ /g, '-')}-${dayKey}`;

    const status = String(item.status ?? '').trim().toLowerCase() || undefined;
    // Score hygiene: peers publish a {home:0, away:0} placeholder on scheduled
    // fixtures. Attaching it as `finalScore` made every upcoming match
    // classify as Finished downstream (statusOfMatch, shadow grading). Only a
    // finished score counts as final; live partial scores ride along for the
    // in-play badge, and status-less rows infer settlement from the clock.
    const rawScore = scoreString(item.finalScore ?? item.score);
    const UPCOMING_LIKE = ['scheduled', 'upcoming', 'pending', 'notstarted', 'not-started', 'prematch', 'pre-match'];
    const scoreIsFinal =
      !!rawScore &&
      (status
        ? !UPCOMING_LIKE.includes(status)
        : startTime > 0 && startTime < now - 3 * 60 * 60 * 1000);

    out.push({
      sportId,
      dayKey,
      matchId,
      teamKey: teamKeyOf(homeTeam, awayTeam),
      homeTeam,
      awayTeam,
      league: String(item.league ?? item.tournament ?? item.competition ?? '').trim(),
      startTime,
      ...(status ? { status } : {}),
      ...(scoreIsFinal && rawScore ? { finalScore: rawScore } : {}),
      forecast
    });
  }
  return out;
}
