// Scheduled cache cycle for the AI Predictor. Emeka Obi's scheduled duty: purge
// stale predictor days and refresh the day cache for every sport once a day at
// midnight WAT so projections stay current.
//
// STORAGE-BUDGET NOTE: this file is sized for the FREE Convex plan. Every cron
// job costs DB reads + writes; every refresh mutates the day row and writes one
// verdict per qualified match. The historical 18-job / 3-refresh-per-day cadence
// accumulated GB of finished matches + verdicts until Convex disabled the
// deployment. We now run ONE daily refresh (midnight WAT) plus the scoring and
// housekeeping jobs, and rely on the bounded hygiene sweep to drop finished
// rows past the retention window.
//
// Keep this module dependency-light: Convex's analyzer EXECUTES the module body
// to read the cron definitions, so a heavy/toErroring import would abort the
// whole file and silently register zero jobs.

import { cronJobs } from 'convex/server';
import { internal } from './_generated/api';

const crons = cronJobs();
const FLOOR = 52;
const CAP = 1200;

// ── Daily purge — once per 24h, scans for stale day rows ───────────────────────
crons.interval('predictor-purge-daily', { minutes: 1440 }, internal.predictor.purgeAndMarkStale, {});

// ── Midnight West Africa Time cache refresh — 5 sports, single daily pass ─────
// One pass per sport at 00:02 WAT = 23:02 UTC. Staggered by 8 minutes to avoid
// simultaneous heavy LLM/API bursts. Morning + noon passes were removed in the
// storage-cut pass — the morning list is updated by live score sync and the
// noon pass was duplicating work the cache already contained.
crons.daily('predictor-refresh-football',   { hourUTC: 23, minuteUTC: 2  }, internal.predictorOrchestrator.runRefreshInternal, { sportId: 'football',   dayKey: '', floor: FLOOR, cap: CAP });
crons.daily('predictor-refresh-basketball', { hourUTC: 23, minuteUTC: 10 }, internal.predictorOrchestrator.runRefreshInternal, { sportId: 'basketball', dayKey: '', floor: FLOOR, cap: CAP });
crons.daily('predictor-refresh-tennis',     { hourUTC: 23, minuteUTC: 18 }, internal.predictorOrchestrator.runRefreshInternal, { sportId: 'tennis',     dayKey: '', floor: FLOOR, cap: CAP });
crons.daily('predictor-refresh-hockey',     { hourUTC: 23, minuteUTC: 26 }, internal.predictorOrchestrator.runRefreshInternal, { sportId: 'hockey',     dayKey: '', floor: FLOOR, cap: CAP });
crons.daily('predictor-refresh-baseball',   { hourUTC: 23, minuteUTC: 34 }, internal.predictorOrchestrator.runRefreshInternal, { sportId: 'baseball',   dayKey: '', floor: FLOOR, cap: CAP });

// ── Tomorrow seed — 00:42 WAT, after the today pass ───────────────────────────
// Tomorrow's tab must be populated with REAL fixtures too (the user checks it
// by hand). seedOnly: fixtures + deterministic reference verdicts, zero LLM
// spend; the midnight cron re-runs the day with full verdicts when it becomes
// today.
crons.daily('predictor-seed-tomorrow', { hourUTC: 23, minuteUTC: 42 }, internal.predictorOrchestrator.seedTomorrowInternal, {});

// ── Live scoreline synchronization — every 30 minutes (was 15) ────────────────
// Doubled the interval to halve IO; the UI is per-session, half-hour updates
// are still responsive enough for in-play cards.
crons.interval('predictor-sync-live-scores', { minutes: 30 }, internal.scores.syncScoresAction, {});

// ── Past match history & outcome settlement — every 6 hours (was 30-day) ───────
crons.interval('predictor-sync-past-history', { minutes: 360 }, internal.scores.syncPastHistoryAction, {});

// ── AI performance data bank — every 6 hours (was hourly) ─────────────────────
// Re-derives today's accuracy / calibration / Great-Minds / verdict-ranking
// snapshot and the lifetime aggregate from stored results. Every-6-hours keeps
// the data bank fresh without paying hourly recompute IO.
crons.interval('predictor-stats-snapshot', { minutes: 360 }, internal.predictorStats.recomputeStatsSnapshot, {});

// ── Accumulative bet-slip grading — hourly (was 30 min) ────────────────────────
// Halves the IO of grading; legs are still graded on the same day.
crons.interval('betslip-grading', { minutes: 60 }, internal.betSlips.gradeSlipItems, {});

// ── Realtime presence sweep — every 10 minutes ───────────────────────────────
// Removes heartbeat rows older than the presence window so the online counter
// stays accurate and the table never accumulates stale sessions.
crons.interval('presence-sweep', { minutes: 10 }, internal.presence.sweepStalePresence, {});

// ── Anonymous usage sweep — daily ────────────────────────────────────────────
// Drops ANONYMOUS usage rows after 90 days (signed-in rows are retained so the
// admin console keeps its per-user time-in-app history).
crons.interval('usage-sweep', { minutes: 1440 }, internal.usage.sweepStale, {});

// ── Finished-match retention — daily + every 6 hours (was hourly) ─────────────
// PREDICTOR_RETENTION_DAYS is the primary knob; the 6-hourly pass guarantees
// sub-day catch-up for any rows aged out between the daily job.
crons.daily('predictor-retention-finished', { hourUTC: 3, minuteUTC: 30 }, internal.retention.purgeFinishedMatchesAction, {});
crons.interval('predictor-retention-periodic', { minutes: 360 }, internal.retention.purgeFinishedMatchesAction, {});

// ── Database hygiene sweep — every 6 hours, bounded & incremental ─────────────
// Each pass deletes at most ~1200 expired/over-retention rows (oldest days
// first) using indexed per-day reads. 6-hourly keeps the deployment flat without
// running the sweep so often that it competes with refresh IO.
crons.interval('db-hygiene-sweep', { minutes: 360 }, internal.hygiene.hygieneSweepAction, {});

// ── Subscription-expiry enforcement — every 6 hours ───────────────────────────
crons.interval('subscription-expiry-enforce', { minutes: 360 }, internal.users.expireLapsedSubscriptions, {});

// ── Cloudflare R2 offload — every 30 minutes ─────────────────────────────────
// Moves the bulky `predictionEvidence` report/odds JSON out of Convex into R2,
// leaving a pointer + small metadata row behind. Idempotent and fail-open: rows
// are only stripped after their upload succeeded. Cron.ts is where every other
// storage job lives, so this stays next to the retention sweep.
crons.interval('evidence-archive-offload', { minutes: 30 }, internal.evidenceArchive.runEvidenceBackfill, { batches: 12 });

// ── Auth refresh-token pruning — every 15 minutes ────────────────────────────
// @convex-dev/auth inserts a row per token rotation and never deletes the used
// ones. This pager deletes expired/used tokens in bounded cursor pages and
// chains itself until the backlog is gone. The old `collect()` sweep could
// never complete, which is how the table reached millions of documents.
crons.interval('auth-token-prune', { minutes: 15 }, internal.authMaintenance.pruneAuthTokens, { batches: 40 });

// ── E-WIN peer sync — every 30 minutes ────────────────────────
// Pulls CaveBettor and PuntersEdge forecasts (their HTTP feed, or the shared R2
// snapshot when the feed is down). Each peer is independent and fail-open: an
// unreachable peer contributes nothing and the ensemble falls back to the
// PulseOdds engine alone.
crons.interval('ewin-peer-pull', { minutes: 30 }, internal.ewinBridge.pullPeers, {});

// ── E-WIN live snapshot — every 30 minutes ────────────────────
// Writes `ewin/live/latest.json` to R2 (served by the Pages Function at
// /ewin/live) so the public bridge and the sister apps see real fixtures and
// the current model version.
crons.interval('ewin-live-publish', { minutes: 30 }, internal.ewinBridge.publishSnapshot, {});

// ── E-WIN signal retention — daily ────────────────────────────
// Peer forecasts are only useful until their match settles; the sweep keeps the
// signal table flat instead of letting it accumulate every fixture forever.
crons.interval('ewin-signal-sweep', { minutes: 1440 }, internal.ewinBridge.sweepExpired, {});

// ── E-WIN continuous retraining — daily at 01:20 UTC ──────────
// Grades settled fixtures, writes one observation per source/selection, then
// recomputes the ensemble weights from measured Brier / log-loss. Promotion is
// gated (min 40 samples, 30% learning rate, drift rollback).
crons.daily('ewin-model-retrain', { hourUTC: 1, minuteUTC: 20 }, internal.ewinModel.runRetrain, { cursor: null, pages: 0 });

// ── E-WIN peer shadow grading — daily at 01:45 UTC ────────────
// Grades finished peer-model fixtures against their real scores into the
// SEPARATE shadow store, so CaveBettor/PuntersEdge calibration is measured
// without ever training the blend on prices derived from those same models.
crons.daily('ewin-shadow-grade', { hourUTC: 1, minuteUTC: 45 }, internal.ewinModel.gradePeerSettlements, {});

// ── Predictor 7-day window filler — every 6 hours ─────────────
// Keeps days 2–6 of every predictor sport populated with real fixtures without
// LLM spend, so the date window is never empty straight after a refresh.
crons.interval('predictor-window-fill', { minutes: 360 }, internal.predictorOrchestrator.fillWindowInternal, { days: 6 });

export default crons;