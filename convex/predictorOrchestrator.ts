// Orchestrator action — the single entry point the SMOA pipeline (Eze Ugo) runs
// inside. Persists every progress tick, upserts the day cache, replaces stored
// matches and writes agent verdicts.

import { action, internalAction, internalMutation, mutation } from './_generated/server';
import { internal } from './_generated/api';
import { v } from 'convex/values';
import { requireAdmin } from './access';
import { logAuditEvent } from './auditLog';
import { runSmoaPipeline } from './agents/smoa';
import { amaraFilter, type NormalizeResult } from './agents/specialists';
import { dailyCap, watDayKeyFor, watTodayKey } from './scrapers/sources';
import { FILTER_CONFIDENCE_FLOOR } from './scrapers/normalize';
import { generatePredictorVerdict, type VerdictOutcome } from './llm';
import { evaluateMatchWithJev } from './agents/jevEvaluator';
import { evaluateJevPolicy, policySteering, type JevPolicyDecision } from './agents/jevPolicy';
import { evaluateWithJev } from './jev';
import { isFootballMatch, matchBelongsToSport, validateFixture } from './predictor';
import { plausiblePair } from './scrapers/fixtures';
import { assessDataQuality, hasRealOdds } from './scrapers/dataQuality';
import { actionCacheKey } from './actionCache';
import { requireMasterPassInAction } from './access';

const sportId = v.union(
  v.literal('football'),
  v.literal('basketball'),
  v.literal('tennis'),
  v.literal('hockey'),
  v.literal('baseball')
);

const refreshArgs = {
  sportId,
  dayKey: v.string(),
  runId: v.optional(v.string()),
  floor: v.optional(v.number()),
  cap: v.optional(v.number()),
  // Tomorrow-seeded runs pass seedOnly: they cache fixtures + reference
  // verdicts but SKIP the LLM pipeline, so a scheduled tomorrow refresh can
  // never collide with the today refresh and blow the action timeout (which
  // made Convex retry it in a loop). The midnight cron re-runs tomorrow's day
  // with full verdicts when it becomes today.
  seedOnly: v.optional(v.boolean())
};

// Runs `fn` over `arr` with at most `limit` promises in flight. Kept matches
// can be numerous, so we bound parallel LLM calls to stay under the timeout.
async function mapLimit<T, R>(arr: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(arr.length);
  let idx = 0;
  const workers = new Array(Math.min(limit, arr.length)).fill(0).map(async () => {
    while (idx < arr.length) {
      const i = idx++;
      results[i] = await fn(arr[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function executeRefresh(
  ctx: any,
  args: { sportId: string; dayKey: string; runId?: string; floor?: number; cap?: number; seedOnly?: boolean }
): Promise<{ ok: boolean; kept: number; runId: string; message: string }> {
  const dayKey = args.dayKey || watTodayKey();
  const runId = args.runId ?? `run_${args.sportId}_${dayKey}_${Date.now()}`;
  const floor = args.floor ?? FILTER_CONFIDENCE_FLOOR;
  const cap = args.cap ?? dailyCap();

  const report = async (progress: number, stage: string, message?: string) => {
    await ctx.runMutation(internal.predictor.updateRun, {
      runId,
      progress,
      stage,
      message: message ?? ''
    });
  };

  try {
    await ctx.runMutation(internal.predictor.upsertDay, {
      sportId: args.sportId,
      dayKey: dayKey,
      status: 'refreshing',
      runId,
      cap
    });

    // Purge any misassigned/wrong sport matches stored under this sport tab,
    // plus any malformed fixture row (merged markdown / league-standings text /
    // odds labels) that predates the parser gates. The malformed sweep runs on
    // EVERY cycle and across every dayKey — a poisoned future-day cache is
    // sticky otherwise (an empty refresh cycle preserves the existing rows).
    try {
      await ctx.runMutation(internal.predictor.purgeWrongSportMatchesInternal, { sportId: args.sportId as any });
      await ctx.runMutation(internal.predictor.migrateNonFootballMatchesInternal, {});
      const swept = await ctx.runMutation(internal.predictor.purgeMalformedMatchesInternal, {
        sportId: args.sportId
      });
      if (swept.deleted > 0) {
        console.log(
          `[predictorOrchestrator] purged ${swept.deleted}/${swept.examined} malformed cached fixtures for ${args.sportId}`,
          swept.samples
        );
      }
    } catch (e) {
      console.warn('[predictorOrchestrator] cleanup warning:', e);
    }

    const result = await runSmoaPipeline(args.sportId, dayKey, report, floor, cap);

    // Apply strict positive sport identity + multi-point fixture validation AND
    // the data-quality showcase gate before storing matches. Teams are rewritten
    // to canonical names so "Man Utd" and "Manchester United" collapse to the
    // same stable matchId; TBD/promo rows (score < 10) are dropped; matches
    // without real odds (post research-fill) are blocked from showcase entirely.
    const qualityReport = (m: any) => assessDataQuality(m, args.sportId);
    // Observability: collect the top gate-rejection reasons so "All N rows
    // blocked" messages say WHY (league mismatch, no fingerprint, etc.).
    const blockedReasons = new Map<string, number>();
    const noteBlocked = (issues: string[]) => {
      for (const iss of issues.slice(0, 2)) {
        const key = iss.length > 60 ? iss.slice(0, 57) + '…' : iss;
        blockedReasons.set(key, (blockedReasons.get(key) ?? 0) + 1);
      }
    };
    const validated = result.matches
      .map((m) => {
        const v = validateFixture(m, args.sportId);
        if (!v.valid) {
          noteBlocked(v.issues);
          return null;
        }
        // Pair gate: both sides plausible AND genuinely distinct (a "fixture"
        // whose sides equal each other, or where one contains the other, is
        // navigation/standings text — never a match).
        if (!plausiblePair(m.homeTeam, m.awayTeam)) {
          noteBlocked([`malformed fixture pair "${m.homeTeam}" vs "${m.awayTeam}"`]);
          return null;
        }
        // PROVENANCE GATE: every legitimate path stamps sourceUrl (scrape page
        // URL or data-API endpoint). A fixture with no provenance is legacy
        // pool data that can never be verified against a real source — never
        // cache it.
        if (!String(m.sourceUrl || '').trim()) {
          noteBlocked([`fixture "${m.homeTeam}" has no source provenance (sourceUrl)`]);
          return null;
        }
        const q = qualityReport({ ...m, league: v.normalizedLeague || m.league });
        if (!q.eligible) {
          noteBlocked(q.issues);
          return null;
        }
        return {
          ...m,
          dataQuality: q.level,
          league: v.normalizedLeague || m.league,
          homeTeam: v.normalizedHome || m.homeTeam,
          awayTeam: v.normalizedAway || m.awayTeam
        };
      })
      .filter((m): m is NonNullable<typeof m> => m !== null);
    const cleanMatches = validated.filter((m) => matchBelongsToSport(m, args.sportId));
    const validIds = new Set(cleanMatches.map((m) => m.matchId));

    // Only matches carrying real odds can produce qualifying picks (Amara's
    // gate enforces the same rule, but this keeps the day-status honest).
    const qualifyingSet = new Set(
      result.qualifyingIds.filter((id) =>
        cleanMatches.some((m) => m.matchId === id && hasRealOdds(m))
      )
    );
    const blockedCount = result.matches.length - cleanMatches.length;


    // Cache EVERY validated fixture so the schedule always populates.
    // PRESERVE GUARD: a thin cycle must never wipe a rich slate. Two ways a
    // cycle comes back short — a throttled/rotated exit IP (the fetch succeeds
    // but the site serves a stub) or the natural end-of-day shrink as fixtures
    // finish. Keeping the richer cache covers both, and it also keeps finished
    // matches with their scorelines on screen until retention wipes them.
    const existingCache = await ctx.runQuery(internal.predictor.getCachedMatches, {
      sportId: args.sportId,
      dayKey
    });
    let preserveCache = false;
    if (cleanMatches.length === 0) {
      preserveCache = existingCache.length > 0;
    } else if (existingCache.length >= 10) {
      // Relative guard: a new cycle below 60% of the existing count is thin.
      preserveCache = cleanMatches.length * 5 < existingCache.length * 3;
    } else if (cleanMatches.length < 5) {
      preserveCache = existingCache.length > cleanMatches.length;
    }

    if (!preserveCache) {
      await ctx.runMutation(internal.predictor.replaceMatches, {
        sportId: args.sportId,
        dayKey: dayKey,
        matches: cleanMatches.map((m) => ({
          matchId: m.matchId,
          league: m.league,
          homeTeam: m.homeTeam,
          awayTeam: m.awayTeam,
          startTime: m.startTime,
          source: m.source,
          sourceUrl: m.sourceUrl,
          marketsAvailable: m.markets,
          scopes: m.scope,
          dataQuality: m.dataQuality,
          // Persist the source-proven sport identity so the read path
          // (listMatches) does not re-run the famous-name fingerprint and hide
          // the minor-league majority of the slate.
          ...(m.sportPinned ? { sportPinned: true } : {})
        }))
      });
    }

    // ── Performance intel: proven strike rates from the data bank ────────────
    // Fetched ONCE per cycle and injected into every LLM verdict, so the model
    // WEIGHTS its recommendations by historical evidence of what wins.
    let performanceIntel = '';
    if (!args.seedOnly) {
      try {
        const snapshot = await ctx.runQuery(internal.predictorStats.getSnapshotLifetimeInternal, {});
        if (snapshot?.data?.byMarket?.length) {
          const topMarkets = (snapshot.data.byMarket as any[])
            .filter((r) => r.picks >= 10)
            .sort((a: any, b: any) => b.winRatePct - a.winRatePct)
            .slice(0, 5)
            .map((r) => `${r.group}: ${r.winRatePct}% strike rate over ${r.picks} graded picks (calibration ${r.calibrationGapPct > 0 ? '+' : ''}${r.calibrationGapPct}pp)`);
          if (topMarkets.length > 0) {
            performanceIntel = `Overall: ${snapshot.data.overall?.winRatePct ?? 0}% strike rate over ${snapshot.data.overall?.picks ?? 0} graded picks.\nBest-performing market families:\n  ${topMarkets.join('\n  ')}`;
          }
        }
      } catch (e) {
        console.warn('[predictorOrchestrator] performance intel unavailable:', e);
      }
    }

    // Per-cycle LLM budget. A full slate is now hundreds of fixtures (the
    // breadth feeds return 100+ per sport), and a full LLM verdict per
    // qualifying match would push the action past its wall-clock limit and burn
    // the provider quota. Fixtures are processed floor-qualifying first, so the
    // budget is always spent on the strongest signals; the remainder still get
    // a deterministic engine verdict and are analysed on the next cycle.
    const LLM_VERDICT_BUDGET = 60;
    let llmVerdictsUsed = 0;
    const rankedMatches = [
      ...cleanMatches.filter((m) => qualifyingSet.has(m.matchId)),
      ...cleanMatches.filter((m) => !qualifyingSet.has(m.matchId))
    ];
    const verdicts = await mapLimit(rankedMatches, 4, async (m) => {
      // Generate a full LLM verdict only for matches that cleared the confidence
      // floor (Amara's gate). Everything else gets a deterministic engine-built
      // verdict so the schedule still populates with analysis without exhausting
      // LLM quota on low-signal fixtures.
      const qualifies = qualifyingSet.has(m.matchId);
      const fallbackSummary = qualifies
        ? `${m.homeTeam} vs ${m.awayTeam} (${m.league}) — confidence floor ${floor}%. Analysed by ${result.agentsRun.length} agents across ${result.sourcesUsed.length} sources.`
        : `${m.homeTeam} vs ${m.awayTeam} (${m.league}) — cached for review; no selection cleared the ${floor}% confidence floor.`;

      let llm: VerdictOutcome;
      let jev: Awaited<ReturnType<typeof evaluateMatchWithJev>> | null = null;
      let policy: JevPolicyDecision | null = null;
      // seedOnly (tomorrow-seeded runs): deterministic reference verdicts for
      // every cached match — no Jev, no LLM. Fast enough to never time out.
      if (qualifies && !args.seedOnly && llmVerdictsUsed < LLM_VERDICT_BUDGET) {
        // Reserve the slot synchronously (before the first await) so concurrent
        // workers can never exceed the budget.
        llmVerdictsUsed += 1;
        // Jev structured evaluation FIRST: typed noul/choice/score decisions
        // over this fixture's de-vigged state. The LLM verdict is then drafted
        // FROM Jev's reads (lead-market routing, value check, risk level).
        jev = await evaluateMatchWithJev({
          homeTeam: m.homeTeam,
          awayTeam: m.awayTeam,
          league: m.league,
          scopes: m.scope
        });
        // Decision harness: confidence gate + risk policy over the raw Jev
        // answers. A demotion forces reference-only framing even above the
        // probability floor — structured-evaluation confidence now GOVERNS,
        // not just decorates.
        policy = evaluateJevPolicy(jev);
        if (policy.demoteToReference && jev.ok) {
          jev.phrases = [...(jev.phrases ?? []), ...policySteering(policy)];
          if (jev.steering) {
            jev.steering.riskHint = `${policy.notes.join(' ')} ${jev.steering.riskHint}`.trim();
          }
        }
        // Enterprise: cache the LLM verdict per (day, match) for 15 minutes so
        // repeat refresh cycles serve the cached analysis instead of paying the
        // LLM again for identical inputs (native action-cache equivalent).
        const cacheKey = actionCacheKey('generatePredictorVerdict', {
          dayKey,
          matchId: m.matchId,
          sportId: m.sportId
        });
        const cached = await ctx.runQuery(internal.actionCache.getCachedActionValue, { cacheKey });
        if (cached) {
          llm = cached as VerdictOutcome;
        } else {
          llm = await generatePredictorVerdict(
            {
              matchId: m.matchId,
              homeTeam: m.homeTeam,
              awayTeam: m.awayTeam,
              league: m.league,
              scopes: m.scope,
              sourceUrl: m.sourceUrl,
              citations: result.citations
            },
            {
              sportId: m.sportId,
              fallbackSummary,
              ...(jev.ok && jev.steering
                ? { jevSteering: jev.steering, jevPhrases: jev.phrases }
                : {}),
              ...(performanceIntel ? { performanceIntel } : {})
            }
          );
          await ctx.runMutation(internal.actionCache.setCachedActionValue, {
            cacheKey,
            result: llm,
            ttlMs: 15 * 60_000
          });
        }
      } else {
        // Two distinct reasons land here: the fixture never cleared the floor,
        // or it did and this cycle's LLM budget was already spent. Saying "below
        // the floor" for a qualifying fixture would be wrong, so the copy
        // branches on which.
        const budgetSkipped = qualifies && !args.seedOnly;
        llm = {
          usedLlm: false,
          provider: 'none',
          model: 'deterministic',
          verdict: {
            verdictSummary: budgetSkipped
              ? `${m.homeTeam} vs ${m.awayTeam} (${m.league}) — several selections cleared the ${floor}% floor; the ranked picks below are engine-derived and the full AI write-up lands on the next refresh cycle.`
              : fallbackSummary,
            valueAssessment: budgetSkipped
              ? 'Ranked engine probabilities this cycle — full AI assessment queued for the next refresh.'
              : 'Below the confidence floor this cycle — treat as reference data, not a recommendation.',
            riskWarning: 'Re-verify live odds before considering any bet.',
            tacticalRecommendation: 'Use the ranked research & analysis selections on this fixture.',
            crossCheckAnalysis: budgetSkipped
              ? 'Markets scanned and de-vigged; the ranked selections are live on this fixture.'
              : 'Match cached from the agent screen but did not clear the probability floor.',
            crossCheckSteps: ['Step 1: Markets scanned across the odds registries.', 'Step 2: De-vigged probabilities computed.', 'Step 3: Confidence floor applied.', budgetSkipped ? 'Step 4: Queued for the next AI analysis cycle.' : 'Step 4: Below floor this cycle.'],
            top3Selections: [],
            punterEdge: budgetSkipped ? 'See the ranked selections below.' : 'No edge surfaced above the floor.',
            bookmakerBiasNote: 'Reference data only.',
            stakeAdvice: 'Stake only on selections you have verified.'
          },
          summary: fallbackSummary
        };
      }
      return {
        matchId: m.matchId,
        agentsRun: result.agentsRun,
        citations: result.citations,
        floor,
        scopeSummary: llm.summary,
        llmUsed: llm.usedLlm,
        llmProvider: llm.provider,
        aiReport: llm.verdict,
        ...(jev && jev.ok && jev.evaluation
          ? {
              jevEvaluation: {
                engine: jev.engine,
                model: jev.model,
                answers: jev.evaluation.answers,
                usage: jev.evaluation.usage,
                phrases: jev.phrases ?? [],
                ...(policy ? { policy } : {})
              }
            }
          : {})
      };
    });

    await ctx.runMutation(internal.predictor.insertVerdicts, {
      dayKey: dayKey,
      sportId: args.sportId,
      verdicts
    });

    // Cycle-level Jev evaluation: the structured model audits the WHOLE cycle
    // (web search → scraping → fetch → quality gate → verdicts) and its typed
    // read of the pipeline's bottleneck lands in the day message.
    let jevCycleNote = '';
    try {
      const cycle = await evaluateWithJev(
        `Pipeline cycle for sport "${args.sportId}" on day ${dayKey}: sources consulted ${result.sourcesUsed.length} (${result.sourcesUsed.slice(0, 5).join(', ')}); parsed rows ${result.matches.length}; fixtures passing quality gate ${cleanMatches.length}; rows blocked ${blockedCount}; fixtures with real odds ${qualifyingSet.size}; confidence floor ${floor}%; agents run ${result.agentsRun.length}.`,
        {
          cache_healthy: {
            type: 'noul',
            instructions: 'Is this cycle healthy — did it produce usable cached fixtures for the schedule?',
            criteria: { true: 'At least one fixture passed the quality gate', false: 'Nothing usable was cached this cycle' }
          },
          bottleneck: {
            type: 'choice',
            instructions: 'Which stage most limited this cycle?',
            criteria: {
              sources: 'Source pages failed or returned nothing parseable',
              quality_gate: 'Rows were parsed but blocked by fixture validation / quality rules',
              confidence_floor: 'Fixtures cached but none cleared the confidence floor',
              odds_availability: 'Fixtures cached but real odds were missing',
              none: 'No bottleneck — cycle ran cleanly'
            }
          }
        }
      );
      if (cycle.ok && cycle.evaluation) {
        const a = cycle.evaluation.answers ?? {};
        const healthy = a.cache_healthy && a.cache_healthy.type === 'noul' ? a.cache_healthy.noul >= 0.5 : null;
        const bottleneck = a.bottleneck && a.bottleneck.type === 'choice' ? a.bottleneck.choice : 'unknown';
        jevCycleNote = ` Jev cycle audit: ${healthy === null ? 'cache ?' : healthy ? 'cache healthy' : 'cache unhealthy'}, bottleneck=${bottleneck} (engine ${cycle.evaluation.engine}).`;
      }
    } catch {}

    // Always carry the top gate-rejection reasons: on a big slate the useful
    // question is never "did it work" but "which rows did the gate drop, and
    // why" — without this the answer only existed when EVERY row was blocked.
    const topReasons = Array.from(blockedReasons.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([r, n]) => `${r} ×${n}`)
      .join('; ');

    await ctx.runMutation(internal.predictor.upsertDay, {
      sportId: args.sportId,
      dayKey: dayKey,
      status: qualifyingSet.size > 0 ? 'ready' : 'partial',
      runId,
      cap,
      sourcesUsed: result.sourcesUsed,
      message: ((cleanMatches.length > 0
        ? qualifyingSet.size > 0
          ? `${cleanMatches.length} verified matches cached, ${qualifyingSet.size} qualifying${blockedCount ? ` (${blockedCount} blocked by quality gate)` : ''}`
          : `${cleanMatches.length} matches cached (none cleared the ${floor}% floor)`
        : preserveCache
          ? `Sources returned a thinner slate this cycle — existing cache preserved (${existingCache.length} matches).`
          : `All ${result.matches.length} parsed rows blocked by the quality gate — no verified fixtures this cycle.`)
        + (topReasons ? ` Top reasons: ${topReasons}` : '')) + jevCycleNote
    });

    await ctx.runMutation(internal.predictor.updateRun, {
      runId,
      progress: 100,
      stage: 'Complete',
      status: 'complete',
      message: `${result.matches.length} matches cached`,
      completedAt: Date.now()
    });

    try {
      await ctx.scheduler.runAfter(0, internal.scores.syncScoresAction, { dayKey });
    } catch {}

    await ctx.scheduler
      .runAfter(0, internal.cronHealth.stampCron, { job: 'orchestrator', ok: true, note: `${args.sportId}/${dayKey} kept:${result.matches.length}` })
      .catch(() => {});
    return { ok: true, kept: result.matches.length, runId, message: 'Refresh complete' };
  } catch (err: any) {
    console.error('[Predictor Orchestrator]', err?.message || err);
    await ctx.runMutation(internal.predictor.updateRun, {
      runId,
      progress: 100,
      stage: 'Failed',
      status: 'error',
      message: String(err?.message || err).slice(0, 300),
      completedAt: Date.now()
    });
    await ctx.scheduler
      .runAfter(0, internal.cronHealth.stampCron, { job: 'orchestrator', ok: false, note: String(err?.message || err).slice(0, 120) })
      .catch(() => {});
    await ctx.runMutation(internal.predictor.upsertDay, {
      sportId: args.sportId,
      dayKey: dayKey,
      status: 'error',
      runId,
      message: String(err?.message || err).slice(0, 300)
    });
    return { ok: false, kept: 0, runId, message: String(err?.message || err).slice(0, 300) };
  }
}

export const runRefresh = action({
  args: refreshArgs,
  handler: async (ctx, args) => {
    // P0 SECURITY: this public action spins up the full scraping + LLM pipeline
    // (real money in API spend). Master Pass + predictor flag enforced here.
    await requireMasterPassInAction(ctx);
    return executeRefresh(ctx, args);
  }
});

// Internal variant for the cron — avoids exposing an unauthenticated public
// action that starts heavy work.
export const runRefreshInternal = internalAction({
  args: refreshArgs,
  handler: async (ctx, args) => {
    return executeRefresh(ctx, args);
  }
});

// Tomorrow-seed scheduler — the midnight-WAT cron refreshes TODAY only, which
// left tomorrow's day cache empty until that day became today (and, before the
// provenance gates, let stale garbage be the ONLY thing on tomorrow's tab).
// Schedules a seedOnly pass (fixtures + deterministic reference verdicts, no
// LLM spend) per sport for tomorrow's WAT day.
const SEED_SPORTS = ['football', 'basketball', 'tennis', 'hockey', 'baseball'] as const;
export const seedTomorrowInternal = internalMutation({
  args: {},
  handler: async (ctx) => {
    const tomorrow = watDayKeyFor(1);
    for (const sportId of SEED_SPORTS) {
      await ctx.scheduler.runAfter(0, internal.predictorOrchestrator.runRefreshInternal, {
        sportId,
        dayKey: tomorrow,
        seedOnly: true,
        floor: FILTER_CONFIDENCE_FLOOR,
        cap: dailyCap()
      });
    }
    return { dayKey: tomorrow, scheduled: SEED_SPORTS.length };
  }
});

// Admin-gated public wrapper so ops scripts can trigger the tomorrow seed on
// demand instead of waiting for the 23:42 UTC cron.
export const seedTomorrow = mutation({
  args: {},
  handler: async (ctx) => {
    const access = await requireAdmin(ctx);
    const tomorrow = watDayKeyFor(1);
    for (const sportId of SEED_SPORTS) {
      await ctx.scheduler.runAfter(0, internal.predictorOrchestrator.runRefreshInternal, {
        sportId,
        dayKey: tomorrow,
        seedOnly: true,
        floor: FILTER_CONFIDENCE_FLOOR,
        cap: dailyCap()
      });
    }
    await logAuditEvent(ctx, access.email, 'predictorOrchestrator.seedTomorrow', tomorrow, {});
    return { dayKey: tomorrow, scheduled: SEED_SPORTS.length };
  }
});

const incrementalArgs = {
  sportId,
  dayKey: v.string(),
  runId: v.optional(v.string()),
  floor: v.optional(v.number())
};

// Incremental refresh — the Refresh button's path. Rebuilds verdicts and the day
// status ENTIRELY from the ALREADY-CACHED matches + scopes (no live API fetch,
// no provider rotation, no LLM spend). Amara's filter is re-run deterministically
// over the stored scope so the "qualifying" set always reflects current floor
// rules while non-qualifying matches keep their reference verdict. This keeps a
// user tap cheap and instant; the 12-hourly cron remains the only full re-cache.
async function executeIncrementalRefresh(
  ctx: any,
  args: { sportId: string; dayKey: string; runId?: string; floor?: number }
): Promise<{ ok: boolean; kept: number; qualifying: number; runId: string; message: string }> {
  const day = args.dayKey || watTodayKey();
  const runId = args.runId ?? `run_inc_${args.sportId}_${day}_${Date.now()}`;
  const floor = args.floor ?? FILTER_CONFIDENCE_FLOOR;

  const report = async (progress: number, stage: string, message?: string) => {
    await ctx.runMutation(internal.predictor.updateRun, { runId, progress, stage, message: message ?? '' });
  };

  try {
    await report(10, 'Reading cached scopes');
    const rows = await ctx.runQuery(internal.predictor.getCachedMatches, { sportId: args.sportId, dayKey: day });
    if (!rows || rows.length === 0) {
      throw new Error('No cached matches for this day — run a full refresh first.');
    }
    // Reconstruct Amara-shaped inputs from the cached scopes (markets only) so
    // the gate re-evaluates today's floor with NO provider call.
    const matches = rows.map((m: any) => ({
      matchId: m.matchId,
      scope: { markets: m?.scopes && typeof m.scopes === 'object' ? (m.scopes as any).markets ?? {} : {} }
    }));
    const filter = amaraFilter(matches as any, floor);
    const qualifying = filter.matchIds.length;
    const kept = rows.length;
    await report(40, 'Re-running confidence floor');

    for (const qid of filter.matchIds) {
      const m: any = rows.find((rr: any) => rr.matchId === qid);
      await ctx.runMutation(internal.predictor.insertVerdicts, {
        sportId: args.sportId,
        dayKey: day,
        verdicts: [
          {
            matchId: qid,
            agentsRun: ['Amara Obi (incremental)'],
            citations: [],
            floor,
            scopeSummary: `${m?.homeTeam ?? ''} vs ${m?.awayTeam ?? ''} (${m?.league ?? ''}) — refreshed from cache.`,
            llmUsed: false,
            llmProvider: 'deterministic',
            aiReport: {
              verdictSummary: `${m?.homeTeam ?? ''} vs ${m?.awayTeam ?? ''} — incremental refresh, no live odds refetch.`,
              valueAssessment: 'Rebuilt from cached scopes only.',
              riskWarning: 'live odds before any real stake.',
              tacticalRecommendation: 'await next scheduled full refresh for fresher prices.',
              crossCheckSteps: ['Step 1: Loaded cached scopes.', 'Step 2: Re-ran the de-vig floor.', 'Step 3: Kept qualifying picks.'],
              top3Selections: [],
              punterEdge: 'Unchanged from cache.',
              frenzyBiasNote: 'None recomputed this cycle.',
              stakeAdvice: 'No new stake guidance on an incremental pass.'
            }
          }
        ]
      });
    }

    await ctx.runMutation(internal.predictor.upsertDay, {
      sportId: args.sportId,
      dayKey: day,
      status: qualifying > 0 ? 'ready' : 'partial',
      runId,
      cap: dailyCap(),
      sourcesUsed: ['cache'],
      message: `${kept} matches re-scored from cache (${qualifying} qualifying)`
    });
    await ctx.runMutation(internal.predictor.updateRun, {
      runId,
      progress: 100,
      stage: 'Complete',
      status: 'complete',
      message: `${kept} matches re-scored from cache`,
      completedAt: Date.now()
    });
    return { ok: true, kept, qualifying, runId, message: 'Incremental refresh complete' };
  } catch (err: any) {
    console.error('[Predictor Incremental]', err?.message || err);
    await ctx.runMutation(internal.predictor.updateRun, {
      runId, progress: 100, stage: 'Failed', status: 'error',
      message: String(err?.message || err).slice(0, 300), completedAt: Date.now()
    });
    return { ok: false, kept: 0, qualifying: 0, runId, message: String(err?.message || err).slice(0, 300) };
  }
}

export const runIncrementalRefreshInternal = internalAction({
  args: incrementalArgs,
  handler: async (ctx, args) => executeIncrementalRefresh(ctx, args)
});

// ── 7-day window filler ──────────────────────────────────────────────────────
// The midnight cron refreshes TODAY and the 23:42 cron seeds TOMORROW. Days 2–6
// stayed empty until they rotated in, which is why the predictor's date window
// looked unpopulated. This pass schedules a seedOnly crawl (fixtures + reference
// verdicts, no LLM spend) for every missing day in the window, staggered so a
// cold deployment never fires 30 scrapers at once.
const WINDOW_DAYS = 6;
export const fillWindowInternal = internalMutation({
  args: { sports: v.optional(v.array(v.string())), days: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const sports = (args.sports?.length ? args.sports : [...SEED_SPORTS]) as string[];
    const days = Math.min(WINDOW_DAYS, Math.max(0, args.days ?? WINDOW_DAYS));
    let scheduled = 0;
    for (const sportId of sports) {
      for (let offset = 2; offset <= days; offset++) {
        const dayKey = watDayKeyFor(offset);
        await ctx.scheduler.runAfter(
          (sports.indexOf(sportId) * 60 + offset * 8) * 1000,
          internal.predictorOrchestrator.runRefreshInternal,
          {
            sportId: sportId as any,
            dayKey,
            seedOnly: true,
            floor: FILTER_CONFIDENCE_FLOOR,
            cap: dailyCap()
          }
        );
        scheduled += 1;
      }
    }
    return { scheduled, days, sports: sports.length };
  }
});

/** Admin-gated trigger so ops can populate the whole window on demand. */
export const fillWindow = mutation({
  args: { days: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const access = await requireAdmin(ctx);
    const result: any = await ctx.runMutation(internal.predictorOrchestrator.fillWindowInternal, {
      days: args.days ?? WINDOW_DAYS
    });
    await logAuditEvent(ctx, access.email, 'predictorOrchestrator.fillWindow', String(result.scheduled), {});
    return result;
  }
});
