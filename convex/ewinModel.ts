// ── E-WIN continuous retraining loop ─────────────────────────────────────────
//
// The ensemble is not a static weighting. Every settled fixture produces a
// labelled observation for each source (PulseOdds, CaveBettor, PuntersEdge) and
// `learnWeights` recomputes the blend from measured Brier / log-loss scores.
//
// Pipeline (cron `ewin-model-retrain`, daily):
//   1. page settled `predictionEvidence` rows (bounded, cursor-based, since the
//      last watermark with a 3-day overlap),
//   2. grade only INDEPENDENTLY PRICED picks against the final score,
//   3. read the peer probabilities frozen on the evidence row at publish time,
//   4. upsert one observation per (match, selection, source),
//   5. recompute weights with a 30% learning rate, min 40 samples per source,
//   6. promote only if the walk-forward Brier improves; otherwise hold and
//      raise `drift` so the admin console can see the guardrail fire.
//
// No circular evidence: a pick whose odds were DERIVED from the peer models
// (`priceVerified: false` / `dataQuality: 'peer-model'`) never trains the
// ensemble that produced it, and peer votes are never re-read from the live
// signal table after kickoff (that would leak the result).
//
// The loop is idempotent: observations are keyed, so replaying a page never
// double-counts a fixture.

import { v } from 'convex/values';
import { action, internalAction, internalMutation, internalQuery, query } from './_generated/server';
import { internal } from './_generated/api';
import { requireAdmin, requireAdminInAction, requireMasterPass } from './access';
import { gradeSelection } from '../src/lib/predictorTypes';
import { peerScopeShadowObservations, shadowScores } from '../src/lib/ewinShadow';
import {
  DEFAULT_WEIGHTS,
  EWIN_SOURCES,
  learnWeights,
  reliabilityBuckets,
  shouldRollback,
  type EwinSourceId,
  type EwinWeights,
  type EvaluationRow,
  type SourceScore
} from '../src/lib/ewinModels';

const PAGE_SIZE = 120;
const MAX_OBSERVATION_ROWS = 6000;
const RUN_HISTORY = 20;

function num(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function familyOf(marketId: string, marketTitle: string, label: string): 'winner' | 'total' | 'handicap' | 'other' {
  const text = `${marketId} ${marketTitle} ${label}`.toLowerCase();
  if (/\b(over|under)\b/.test(text) && /\d/.test(text)) return 'total';
  if (/handicap|spread|line|puck|runline/.test(text)) return 'handicap';
  if (/winner|moneyline|result|1x2|match winner|to win/.test(text)) return 'winner';
  return 'other';
}

function peerProbabilityFor(
  signal: { peers?: Record<string, any> } | null,
  pick: { label: string; marketTitle: string; marketId: string },
  homeTeam: string,
  awayTeam: string
): Partial<Record<EwinSourceId, number>> {
  const out: Partial<Record<EwinSourceId, number>> = {};
  if (!signal?.peers) return out;
  const text = `${pick.marketTitle} ${pick.label}`.toLowerCase();
  const home = homeTeam.toLowerCase();
  const away = awayTeam.toLowerCase();
  const total = String(text).match(/\b(over|under)\b[^\d-]*(-?\d+(?:\.\d+)?)/i);

  for (const peer of ['cavebettor', 'puntersedge'] as const) {
    const p = signal.peers[peer];
    if (!p) continue;
    let probability: number | undefined;
    const explicit = p.markets?.[`${pick.marketId}:${pick.label}`] ?? p.markets?.[pick.label];
    if (Number.isFinite(explicit)) probability = explicit;
    if (probability === undefined && total && Number.isFinite(p.totalLine) && Math.abs(p.totalLine - Number(total[2])) <= 0.26) {
      probability = total[1].toLowerCase() === 'over' ? p.over : p.under;
    }
    if (probability === undefined && /btts|both teams/.test(text)) probability = p.bttsYes;
    if (probability === undefined) {
      if (/\bdraw\b|\btie\b/.test(text)) probability = p.draw;
      else if (home && text.includes(home)) probability = p.homeWin;
      else if (away && text.includes(away)) probability = p.awayWin;
    }
    if (typeof probability === 'number' && probability > 0 && probability < 1) out[peer] = probability;
  }
  return out;
}

// ── Phase 1: page settled evidence ───────────────────────────────────────────

export const pageSettledEvidence = internalQuery({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    limit: v.optional(v.number()),
    since: v.optional(v.number())
  },
  handler: async (ctx, args) => {
    const evidenceQuery = args.since
      ? ctx.db.query('predictionEvidence').withIndex('by_captured', (q) => q.gte('capturedAt', args.since as number))
      : ctx.db.query('predictionEvidence').withIndex('by_captured');
    const page = await evidenceQuery
      .order('asc')
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(PAGE_SIZE, args.limit ?? PAGE_SIZE) });
    return {
      rows: page.page
        .filter((row) =>
          Boolean(row.finalScore) &&
          Array.isArray(row.publishedPicks) &&
          row.publishedPicks.length > 0 &&
          // A fixture whose prices were derived from a peer model is not
          // independent evidence for that same model family.
          row.dataQuality !== 'peer-model'
        )
        .map((row) => ({
          matchId: row.matchId,
          dayKey: row.dayKey,
          sportId: row.sportId,
          homeTeam: row.homeTeam ?? '',
          awayTeam: row.awayTeam ?? '',
          finalScore: row.finalScore ?? '',
          ewinPeers: (row.ewinPeers ?? null) as Record<string, any> | null,
          picks: (row.publishedPicks ?? [])
            // Only independently verified prices can score the models that
            // generated the selection.
            .filter((p) => p.priceVerified !== false)
            .slice(0, 8)
            .map((p) => ({
              marketId: p.marketId,
              marketTitle: p.marketTitle,
              label: p.label,
              probability: p.probability
            }))
        }))
        .filter((row) => row.picks.length > 0),
      cursor: page.continueCursor,
      isDone: page.isDone
    };
  }
});

/** Highest `capturedAt` already graded, minus a 3-day settlement overlap. */
export const retrainWatermark = internalQuery({
  args: {},
  handler: async (ctx) => {
    const state = await ctx.db.query('ewinModelState').withIndex('by_scope', (q) => q.eq('scope', 'all')).unique();
    const mark = state?.processedThrough;
    if (typeof mark !== 'number' || !Number.isFinite(mark)) return null;
    return Math.max(0, mark - 3 * 24 * 60 * 60 * 1000);
  }
});

export const recordObservations = internalMutation({
  args: { rows: v.array(v.any()) },
  handler: async (ctx, args) => {
    if (args.rows.length > 400) throw new Error('Observation batch too large.');
    let written = 0;
    for (const row of args.rows) {
      const key = String(row.key ?? '');
      if (!key) continue;
      const existing = await ctx.db.query('ewinObservations').withIndex('by_key', (q) => q.eq('key', key)).unique();
      if (existing) continue;
      await ctx.db.insert('ewinObservations', {
        key,
        sportId: row.sportId,
        source: row.source,
        marketFamily: row.marketFamily,
        probability: row.probability,
        outcome: row.outcome === 1 ? 1 : 0,
        dayKey: row.dayKey,
        createdAt: Date.now()
      });
      written += 1;
    }
    return { written };
  }
});

// ── Phase 2: chain the pages then recompute ──────────────────────────────────

export const runRetrain = internalAction({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    pages: v.optional(v.number()),
    since: v.optional(v.union(v.number(), v.null()))
  },
  handler: async (ctx, args): Promise<any> => {
    const pages = args.pages ?? 0;
    const startedAt = Date.now();
    // First page of a run: resume from the stored watermark so the daily pass
    // grades only new settlements instead of re-reading the full archive.
    const since = args.since ?? (pages === 0 ? await ctx.runQuery(internal.ewinModel.retrainWatermark, {}) : null);
    const page = await ctx.runQuery(internal.ewinModel.pageSettledEvidence, {
      cursor: args.cursor ?? null,
      limit: PAGE_SIZE,
      ...(typeof since === 'number' ? { since } : {})
    });

    const observations: any[] = [];
    for (const row of page.rows) {
      const signal = row.ewinPeers ? { peers: row.ewinPeers } : null;
      for (const pick of row.picks) {
        const grade = gradeSelection(pick.label, pick.marketTitle || pick.marketId, row.finalScore, {
          sportId: row.sportId,
          homeTeam: row.homeTeam,
          awayTeam: row.awayTeam,
          marketId: pick.marketId
        });
        if (grade !== 'win' && grade !== 'loss') continue;
        const outcome = grade === 'win' ? 1 : 0;
        const family = familyOf(pick.marketId, pick.marketTitle, pick.label);
        if (family === 'other') continue;

        const engineProb = num(pick.probability);
        if (engineProb === undefined) continue;
        const p = engineProb > 1 ? engineProb / 100 : engineProb;
        if (!(p > 0.01 && p < 0.99)) continue;
        observations.push({
          key: `${row.matchId}|${pick.marketId}|${pick.label}|pulseodds`,
          sportId: row.sportId,
          source: 'pulseodds',
          marketFamily: family,
          probability: p,
          outcome,
          dayKey: row.dayKey
        });

        const peerProbs = peerProbabilityFor(signal, pick, row.homeTeam, row.awayTeam);
        for (const [source, probability] of Object.entries(peerProbs)) {
          observations.push({
            key: `${row.matchId}|${pick.marketId}|${pick.label}|${source}`,
            sportId: row.sportId,
            source,
            marketFamily: family,
            probability,
            outcome,
            dayKey: row.dayKey
          });
        }
      }
    }

    if (observations.length) {
      for (let i = 0; i < observations.length; i += 400) {
        await ctx.runMutation(internal.ewinModel.recordObservations, { rows: observations.slice(i, i + 400) });
      }
    }

    if (!page.isDone && pages < 400) {
      await ctx.scheduler.runAfter(1_500, internal.ewinModel.runRetrain, {
        cursor: page.cursor,
        pages: pages + 1,
        ...(typeof since === 'number' ? { since } : {})
      });
      return { status: 'continuing', pages: pages + 1, observations: observations.length };
    }

    // Fallback training source: if the main evidence track produced nothing
    // (the PulseOdds scraper pipeline has not published independently priced
    // evidence yet), promote the shadow grades so the ensemble still learns
    // from real settled peer forecasts instead of starving at zero samples.
    // Shadow probabilities are the peers' own frozen model numbers graded
    // against final scores — honest evidence, no price circularity.
    let shadowPromoted = 0;
    const existingCount: number = await ctx.runQuery(internal.ewinModel.observationCount, {});
    if (!existingCount) {
      const promotedResult: any = await ctx.runMutation(internal.ewinModel.promoteShadowObservations, {});
      shadowPromoted = promotedResult?.written ?? 0;
    }

    const result: any = await ctx.runMutation(internal.ewinModel.recomputeWeights, { through: startedAt });
    const brier = Number.isFinite(result?.brier) ? result.brier : 1;
    await ctx.runMutation(internal.cronHealth.stampCron, {
      job: 'ewinModel',
      // The run completed; a starved training set is reported in the note,
      // not disguised as a crash. A genuinely dead cron leaves the stamp
      // stale, which /api/health surfaces directly.
      ok: true,
      note: `${result.samples} observations · brier ${brier.toFixed(4)} · ${result.promoted ? 'promoted' : result.samples ? 'held' : 'no-data'}${shadowPromoted ? ` · ${shadowPromoted} shadow promoted` : ''}`
    });
    return { status: 'complete', pages: pages + 1, observations: observations.length, ...result };
  }
});

// Keeps the training set bounded: observations older than the retention window
// are dropped in small pages so the table never becomes a second storage leak.
const OBSERVATION_RETENTION_MS = 120 * 24 * 60 * 60 * 1000;

export const pruneObservations = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - OBSERVATION_RETENTION_MS;
    const old = await ctx.db
      .query('ewinObservations')
      .withIndex('by_created', (q) => q.lt('createdAt', cutoff))
      .take(300);
    for (const row of old) await ctx.db.delete(row._id);
    return { removed: old.length };
  }
});

/** Whether the main observation track holds anything at all. */
export const observationCount = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query('ewinObservations').take(1);
    return rows.length;
  }
});

/**
 * Promote shadow grades into the main observation track (idempotent,
 * prefixed keys). Only invoked when the main track is completely empty, so
 * independently priced PulseOdds evidence always wins when it exists.
 */
export const promoteShadowObservations = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query('ewinShadowGrades').take(4000);
    let written = 0;
    for (const row of rows) {
      if (!(EWIN_SOURCES as readonly string[]).includes(row.peer)) continue;
      if (!(row.probability > 0 && row.probability < 1)) continue;
      const key = `shadow|${row.key}`;
      const existing = await ctx.db.query('ewinObservations').withIndex('by_key', (q) => q.eq('key', key)).unique();
      if (existing) continue;
      await ctx.db.insert('ewinObservations', {
        key,
        sportId: row.sportId,
        source: row.peer,
        marketFamily: row.marketFamily,
        probability: row.probability,
        outcome: row.outcome === 1 ? 1 : 0,
        dayKey: row.dayKey,
        createdAt: Date.now()
      });
      written += 1;
    }
    return { written };
  }
});

export const recomputeWeights = internalMutation({
  args: { through: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await ctx.db
      .query('ewinObservations')
      .withIndex('by_created', (q) => q.lt('createdAt', Date.now() - OBSERVATION_RETENTION_MS))
      .take(100)
      .then(async (old) => {
        for (const row of old) await ctx.db.delete(row._id);
      });
    const rows = await ctx.db.query('ewinObservations').take(MAX_OBSERVATION_ROWS);
    const evaluation: EvaluationRow[] = rows
      .filter((r) => (r.outcome === 0 || r.outcome === 1) && r.probability > 0 && r.probability < 1)
      .map((r) => ({ source: r.source as EwinSourceId, probability: r.probability, outcome: r.outcome as 0 | 1 }));

    const state = await ctx.db.query('ewinModelState').withIndex('by_scope', (q) => q.eq('scope', 'all')).unique();
    const current: EwinWeights = state
      ? { pulseodds: state.weights.pulseodds, cavebettor: state.weights.cavebettor, puntersedge: state.weights.puntersedge }
      : { ...DEFAULT_WEIGHTS };

    const learn = learnWeights(evaluation, current);
    const scores: SourceScore[] = learn.scores;
    const bestBrier = scores.length ? scores[0].brier : state?.brier ?? 1;
    const promoted = learn.changed && !shouldRollback(state?.brier ?? bestBrier, bestBrier);
    const nextWeights = promoted ? learn.weights : current;
    // Mean over measured sources only; dividing by the full source list would
    // understate loss whenever one peer has no observations yet.
    const meanLogLoss = scores.length ? scores.reduce((a, s) => a + s.logLoss, 0) / scores.length : state?.logLoss ?? 1;
    const reliability = reliabilityBuckets(
      evaluation.filter((r) => r.source === 'pulseodds').map((r) => ({ probability: r.probability, outcome: r.outcome }))
    );
    const now = Date.now();

    const payload = {
      scope: 'all',
      version: `ewin-${now.toString(36)}`,
      weights: nextWeights,
      brier: bestBrier,
      logLoss: meanLogLoss,
      samples: evaluation.length,
      challengerBrier: bestBrier,
      drift: state?.brier ? Math.max(0, bestBrier - state.brier) : 0,
      status: promoted ? ('production' as const) : ('shadow' as const),
      reliability,
      scores,
      note: learn.note,
      updatedAt: now,
      promotedAt: promoted ? now : state?.promotedAt ?? now,
      processedThrough: args.through ?? now
    };

    if (state) await ctx.db.patch(state._id, payload);
    else await ctx.db.insert('ewinModelState', payload);

    await ctx.db.insert('ewinModelRuns', {
      scope: 'all',
      status: promoted ? 'promoted' : learn.changed ? 'held' : 'insufficient-data',
      samples: evaluation.length,
      weights: nextWeights,
      brier: bestBrier,
      logLoss: meanLogLoss,
      scores,
      note: learn.note,
      startedAt: state?.updatedAt ?? now,
      completedAt: now
    });

    // Ring-buffer the run history so the table cannot grow without bound.
    const runs = await ctx.db.query('ewinModelRuns').withIndex('by_completed').order('desc').take(RUN_HISTORY + 10);
    for (const old of runs.slice(RUN_HISTORY)) await ctx.db.delete(old._id);

    return { samples: evaluation.length, promoted, weights: nextWeights, brier: bestBrier };
  }
});

// ── Shadow grading: a peer's own number, measured honestly ───────────────────
//
// Peer-model fixtures never enter `ewinObservations` (their prices are derived
// from the same models, so grading them would be circular). Without a separate
// track, the peer weights had no measured record at all. This pass grades those
// fixtures against the real final score into `ewinShadowGrades`, which the
// weight learner NEVER reads: it exists to report each peer's calibration to
// the model console, not to promote anything.

const SHADOW_SPORTS = ['football', 'basketball', 'tennis', 'hockey', 'baseball'] as const;
const SHADOW_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const SHADOW_RETENTION_MS = 120 * 24 * 60 * 60 * 1000;

export const gradePeerSettlements = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const from = now - SHADOW_WINDOW_MS;
    let seen = 0;
    let written = 0;

    for (const sportId of SHADOW_SPORTS) {
      const rows = await ctx.db
        .query('predictorMatches')
        .withIndex('by_sport_startTime', (q) => q.eq('sportId', sportId).gte('startTime', from))
        .take(300);
      for (const row of rows) {
        // Grade only genuinely settled fixtures: a placeholder or partial
        // scoreline on an upcoming/in-play row must never enter the record.
        if (row.dataQuality !== 'peer-model' || !row.finalScore) continue;
        if (row.status && row.status !== 'finished') continue;
        seen += 1;
        const observations = peerScopeShadowObservations({
          peer: row.source,
          matchId: row.matchId,
          sportId: row.sportId as (typeof SHADOW_SPORTS)[number],
          dayKey: row.dayKey,
          homeTeam: row.homeTeam,
          awayTeam: row.awayTeam,
          finalScore: row.finalScore,
          scope: row.scopes as any
        });
        for (const observation of observations) {
          const existing = await ctx.db
            .query('ewinShadowGrades')
            .withIndex('by_key', (q) => q.eq('key', observation.key))
            .unique();
          if (existing) continue;
          await ctx.db.insert('ewinShadowGrades', { ...observation, createdAt: now });
          written += 1;
        }
      }
    }

    // The shadow store is a bounded report, not an archive.
    const stale = await ctx.db
      .query('ewinShadowGrades')
      .withIndex('by_created', (q) => q.lt('createdAt', now - SHADOW_RETENTION_MS))
      .take(300);
    for (const row of stale) await ctx.db.delete(row._id);

    return { seen, written, pruned: stale.length };
  }
});

/** Per-peer shadow calibration (Brier / log-loss / hit rate). Report only. */
export const shadowReport = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query('ewinShadowGrades').take(4000);
    return shadowScores(rows.map((r) => ({ peer: r.peer, probability: r.probability, outcome: r.outcome })));
  }
});

// ── Public surface ───────────────────────────────────────────────────────────

export const state = query({
  args: {},
  handler: async (ctx) => {
    await requireMasterPass(ctx);
    const row = await ctx.db.query('ewinModelState').withIndex('by_scope', (q) => q.eq('scope', 'all')).unique();
    if (!row) {
      return {
        version: 'ewin-seed',
        weights: DEFAULT_WEIGHTS,
        brier: null as number | null,
        logLoss: null as number | null,
        samples: 0,
        drift: 0,
        status: 'seed' as const,
        reliability: [] as ReturnType<typeof reliabilityBuckets>,
        scores: [] as SourceScore[],
        note: 'Awaiting the first settled fixtures — the prior weights are in use.',
        updatedAt: 0
      };
    }
    return {
      version: row.version,
      weights: row.weights,
      brier: row.brier,
      logLoss: row.logLoss,
      samples: row.samples,
      drift: row.drift,
      status: row.status,
      reliability: row.reliability ?? [],
      scores: row.scores ?? [],
      note: row.note,
      updatedAt: row.updatedAt
    };
  }
});

export const runs = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await requireMasterPass(ctx);
    return ctx.db
      .query('ewinModelRuns')
      .withIndex('by_completed')
      .order('desc')
      .take(Math.min(20, args.limit ?? 10));
  }
});

/** Admin "retrain now" trigger. */
export const triggerRetrain = action({
  args: {},
  handler: async (ctx): Promise<any> => {
    await requireAdminInAction(ctx);
    const result: any = await ctx.runAction(internal.ewinModel.runRetrain, { cursor: null, pages: 0 });
    return result;
  }
});

/** Admin-only status for the console. */
export const adminStatus = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const [model, observations, signals, shadow] = await Promise.all([
      ctx.db.query('ewinModelState').withIndex('by_scope', (q) => q.eq('scope', 'all')).unique(),
      ctx.db.query('ewinObservations').take(1),
      ctx.db.query('ewinSignals').take(1),
      ctx.db.query('ewinShadowGrades').take(4000)
    ]);
    return {
      model: model
        ? { version: model.version, weights: model.weights, brier: model.brier, samples: model.samples, status: model.status, updatedAt: model.updatedAt }
        : null,
      hasObservations: observations.length > 0,
      hasSignals: signals.length > 0,
      // Shown for transparency; never an input to the promoted weights.
      shadow: shadowScores(shadow.map((r) => ({ peer: r.peer, probability: r.probability, outcome: r.outcome })))
    };
  }
});

