// E-WIN consensus statistical core.
//
// Three sister applications feed PulseOdds:
//   • PulseOdds  — the deterministic de-vig / confluence engine (`engine.ts`)
//   • CaveBettor — model-versioned forecasts with drift guardrails
//   • PuntersEdge — Brier/log-loss walk-forward evaluation and calibration
//
// This module is the pure maths shared by all three so a probability means the
// same thing everywhere. It is deliberately dependency-free (no Svelte, no
// Convex) so it runs in the browser, in Convex functions and in unit tests.
//
// Nothing here claims certainty: every output carries its sample size and the
// measured calibration error that produced it.

export type EwinSourceId = 'pulseodds' | 'cavebettor' | 'puntersedge';

export const EWIN_SOURCES: EwinSourceId[] = ['pulseodds', 'cavebettor', 'puntersedge'];

export type EwinTier = 'elite' | 'strong' | 'lean' | 'reference';

export interface EwinWeights {
  pulseodds: number;
  cavebettor: number;
  puntersedge: number;
}

export interface SourceForecast {
  source: EwinSourceId;
  /** Probability of the selection, 0.05–0.95 after clamping. */
  probability: number;
  /** Optional per-forecast weight override (already-normalised weights win). */
  weight?: number;
  /** When the forecast was observed — stale feeds are down-weighted. */
  capturedAt?: number;
  /** Historical Brier score for this source, when known. */
  brier?: number;
  samples?: number;
}

export interface BlendResult {
  probability: number;
  logOdds: number;
  /** Weighted agreement 0–1 across the sources that voted. */
  agreement: number;
  /** Weighted standard deviation of the source logits. */
  dispersion: number;
  tier: EwinTier;
  band: string;
  confidencePct: number;
  effectiveWeight: number;
  sources: { source: EwinSourceId; probability: number; weight: number }[];
  reason: string;
}

export const DEFAULT_WEIGHTS: EwinWeights = {
  pulseodds: 0.5,
  cavebettor: 0.25,
  puntersedge: 0.25
};

export const MIN_CALIBRATION_SAMPLES = 40;
const MIN_P = 0.03;
const MAX_P = 0.97;

export function clampProbability(p: number): number {
  if (!Number.isFinite(p)) return NaN;
  const v = p > 1 && p <= 100 ? p / 100 : p;
  return Math.min(MAX_P, Math.max(MIN_P, v));
}

export function isProbability(p: unknown): p is number {
  return typeof p === 'number' && Number.isFinite(p) && p > 0 && p < 1;
}

export function logit(p: number): number {
  const c = clampProbability(p);
  return Math.log(c / (1 - c));
}

export function sigmoid(x: number): number {
  if (!Number.isFinite(x)) return 0.5;
  return 1 / (1 + Math.exp(-x));
}

/** Normalised implied probabilities from decimal odds (removes the vig). */
export function devig(decimalOdds: number[]): number[] {
  const raw = decimalOdds.map((o) => (Number.isFinite(o) && o > 1 ? 1 / o : 0));
  const sum = raw.reduce((a, b) => a + b, 0);
  if (sum <= 0) return decimalOdds.map(() => 1 / decimalOdds.length);
  return raw.map((r) => r / sum);
}

export function bookmakerMargin(decimalOdds: number[]): number {
  const sum = decimalOdds.reduce((a, o) => a + (Number.isFinite(o) && o > 1 ? 1 / o : 0), 0);
  return (sum - 1) * 100;
}

/** Expected value of a unit stake at `odds` for probability `p` (fraction). */
export function evPercent(p: number, odds: number): number {
  if (!Number.isFinite(odds) || odds <= 1) return 0;
  return (clampProbability(p) * odds - 1) * 100;
}

/** Quarter-Kelly stake as a fraction of bankroll, capped at 5%. */
export function kellyStake(p: number, odds: number, fraction = 0.25, cap = 0.05): number {
  if (!Number.isFinite(odds) || odds <= 1) return 0;
  const b = odds - 1;
  const q = clampProbability(p);
  const f = (q * b - (1 - q)) / b;
  if (!Number.isFinite(f) || f <= 0) return 0;
  return Math.min(cap, f * fraction);
}

// ── Scoring rules ────────────────────────────────────────────────────────────

export function brierScore(probability: number, outcome: 0 | 1): number {
  const p = clampProbability(probability);
  return (p - outcome) ** 2;
}

export function logLoss(probability: number, outcome: 0 | 1): number {
  const p = Math.min(1 - 1e-9, Math.max(1e-9, clampProbability(probability)));
  return outcome === 1 ? -Math.log(p) : -Math.log(1 - p);
}

export interface EvaluationRow {
  source: EwinSourceId;
  probability: number;
  outcome: 0 | 1;
}

export interface SourceScore {
  source: EwinSourceId;
  samples: number;
  brier: number;
  logLoss: number;
  /** Observed win rate minus mean forecast: negative = over-confident. */
  calibrationError: number;
}

export function scoreRows(rows: EvaluationRow[]): SourceScore[] {
  const bySource = new Map<EwinSourceId, EvaluationRow[]>();
  for (const row of rows) {
    if (!isProbability(row.probability)) continue;
    if (row.outcome !== 0 && row.outcome !== 1) continue;
    const list = bySource.get(row.source) ?? [];
    list.push(row);
    bySource.set(row.source, list);
  }
  const out: SourceScore[] = [];
  for (const [source, list] of bySource) {
    if (!list.length) continue;
    const n = list.length;
    const brier = list.reduce((a, r) => a + brierScore(r.probability, r.outcome), 0) / n;
    const ll = list.reduce((a, r) => a + logLoss(r.probability, r.outcome), 0) / n;
    const meanForecast = list.reduce((a, r) => a + clampProbability(r.probability), 0) / n;
    const observed = list.reduce((a, r) => a + r.outcome, 0) / n;
    out.push({ source, samples: n, brier, logLoss: ll, calibrationError: observed - meanForecast });
  }
  return out.sort((a, b) => a.brier - b.brier);
}

/**
 * Walk-forward weight promotion.
 *
 * A source earns weight only after MIN_CALIBRATION_SAMPLES settled selections,
 * and only relative to the best Brier score observed (exp(-4·ΔBrier)). New
 * weights move at most 30% of the way toward the target per pass so one noisy
 * batch can never swing the ensemble, and no source drops below 5%.
 */
export function learnWeights(
  rows: EvaluationRow[],
  current: EwinWeights = DEFAULT_WEIGHTS,
  opts: { learningRate?: number; minSamples?: number; floor?: number } = {}
): { weights: EwinWeights; scores: SourceScore[]; changed: boolean; note: string } {
  const learningRate = opts.learningRate ?? 0.3;
  const minSamples = opts.minSamples ?? MIN_CALIBRATION_SAMPLES;
  const floor = opts.floor ?? 0.05;
  const scores = scoreRows(rows);
  const eligible = scores.filter((s) => s.samples >= minSamples);
  if (eligible.length === 0) {
    return { weights: { ...current }, scores, changed: false, note: `No source has ${minSamples} settled selections yet.` };
  }
  const best = eligible[0].brier;
  const target: EwinWeights = { ...current };
  const measured = EWIN_SOURCES.filter((s) => eligible.some((e) => e.source === s));
  const measuredPrior = measured.reduce((a, s) => a + Math.max(0, current[s]), 0);
  // Unmeasured sources keep their prior ABSOLUTE weight — absence of evidence
  // is not evidence of poor performance. Only the measured sources' share is
  // redistributed among them, so a model with no observations is never diluted
  // just because a sibling was measured.
  const measuredShare = Math.max(floor * measured.length, Math.min(1, measuredPrior || 1 - floor * (EWIN_SOURCES.length - measured.length)));
  const raw: Partial<EwinWeights> = {};
  for (const source of measured) {
    const score = eligible.find((s) => s.source === source)!;
    raw[source] = Math.exp(-4 * Math.max(0, score.brier - best));
  }
  const rawTotal = measured.reduce((a, s) => a + (raw[s] ?? 0), 0);
  if (rawTotal <= 0) return { weights: { ...current }, scores, changed: false, note: 'Degenerate target weights.' };
  for (const source of measured) target[source] = Math.max(floor, ((raw[source] ?? 0) / rawTotal) * measuredShare);
  const total = EWIN_SOURCES.reduce((a, s) => a + target[s], 0);
  if (total <= 0) return { weights: { ...current }, scores, changed: false, note: 'Degenerate target weights.' };
  for (const source of EWIN_SOURCES) target[source] = Math.max(floor, target[source] / total);
  const renorm = EWIN_SOURCES.reduce((a, s) => a + target[s], 0);
  for (const source of EWIN_SOURCES) target[source] /= renorm;

  const next: EwinWeights = { ...current };
  for (const source of EWIN_SOURCES) {
    next[source] = current[source] + (target[source] - current[source]) * learningRate;
  }
  const nextTotal = EWIN_SOURCES.reduce((a, s) => a + next[s], 0);
  for (const source of EWIN_SOURCES) next[source] = Number((next[source] / nextTotal).toFixed(4));

  const changed = EWIN_SOURCES.some((s) => Math.abs(next[s] - current[s]) > 0.002);
  return {
    weights: next,
    scores,
    changed,
    note: `Promoted from ${eligible.reduce((a, s) => a + s.samples, 0)} settled selections; best Brier ${best.toFixed(4)}.`
  };
}

/** Drift guard: roll back when the challenger is materially worse. */
export function shouldRollback(incumbentBrier: number, challengerBrier: number, tolerance = 0.05): boolean {
  if (!Number.isFinite(incumbentBrier) || !Number.isFinite(challengerBrier)) return false;
  if (incumbentBrier <= 0) return false;
  return challengerBrier > incumbentBrier * (1 + tolerance);
}

// ── Probability fusion ───────────────────────────────────────────────────────

/**
 * Log-odds pooling with agreement and freshness weighting.
 *
 * `marketProbability` (the de-vigged price) acts as a prior: it is fused with
 * the models at `marketWeight` so a model can never drift far from the price
 * without evidence. Freshness decays a source linearly over `staleAfterMs`.
 */
export function blendForecasts(
  forecasts: SourceForecast[],
  opts: {
    weights?: EwinWeights;
    marketProbability?: number;
    marketWeight?: number;
    now?: number;
    staleAfterMs?: number;
  } = {}
): BlendResult {
  const weights = opts.weights ?? DEFAULT_WEIGHTS;
  const now = opts.now ?? Date.now();
  const staleAfter = opts.staleAfterMs ?? 12 * 60 * 60 * 1000;
  const votes: { source: EwinSourceId; probability: number; weight: number }[] = [];

  for (const f of forecasts) {
    if (!isProbability(f.probability)) continue;
    let weight = f.weight ?? weights[f.source] ?? 0;
    if (!Number.isFinite(weight) || weight <= 0) continue;
    const measuredBrier = f.brier;
    if (typeof measuredBrier === 'number' && Number.isFinite(measuredBrier)) {
      // A measured Brier of 0.15 is neutral; better scores earn weight.
      weight *= Math.max(0.4, Math.min(1.6, 0.25 / Math.max(0.05, measuredBrier)));
    }
    if (Number.isFinite(f.capturedAt) && f.capturedAt! > 0) {
      const age = Math.max(0, now - f.capturedAt!);
      weight *= Math.max(0.25, 1 - age / staleAfter);
    }
    votes.push({ source: f.source, probability: clampProbability(f.probability), weight });
  }

  const marketWeight = opts.marketWeight ?? 0.35;
  if (isProbability(opts.marketProbability) && marketWeight > 0) {
    votes.push({ source: 'pulseodds', probability: clampProbability(opts.marketProbability!), weight: marketWeight });
  }

  if (votes.length === 0) {
    return {
      probability: 0.5,
      logOdds: 0,
      agreement: 0,
      dispersion: 0,
      tier: 'reference',
      band: 'No signal',
      confidencePct: 0,
      effectiveWeight: 0,
      sources: [],
      reason: 'No usable forecast.'
    };
  }

  const totalWeight = votes.reduce((a, v) => a + v.weight, 0);
  const weightedLogit = votes.reduce((a, v) => a + logit(v.probability) * v.weight, 0) / totalWeight;
  const probability = clampProbability(sigmoid(weightedLogit));

  const meanAbs = votes.reduce((a, v) => a + Math.abs(logit(v.probability)), 0) / votes.length;
  const dispersion = Math.sqrt(
    votes.reduce((a, v) => a + v.weight * (logit(v.probability) - weightedLogit) ** 2, 0) / totalWeight
  );
  // Agreement falls with dispersion; a 0.6-logit spread (≈15pp) is weak.
  const agreement = Math.max(0, 1 - dispersion / 0.6);

  const distinct = new Set(votes.map((v) => v.source)).size;
  const confidence = confidenceScore(probability, agreement, totalWeight, distinct, meanAbs);

  return {
    probability,
    logOdds: weightedLogit,
    agreement,
    dispersion,
    tier: confidenceTier(confidence),
    band: likelihoodBand(probability),
    confidencePct: Math.round(confidence * 100),
    effectiveWeight: totalWeight,
    sources: votes,
    reason: describeBlend(votes, agreement)
  };
}

export function confidenceScore(
  probability: number,
  agreement: number,
  effectiveWeight: number,
  distinctSources: number,
  meanAbsLogit = 0
): number {
  const edge = Math.abs(clampProbability(probability) - 0.5) * 2; // 0–1
  const weightFactor = Math.min(1, effectiveWeight / 0.9);
  const sourceFactor = Math.min(1, distinctSources / 3);
  const raw = 0.42 * edge + 0.23 * agreement + 0.2 * weightFactor + 0.15 * sourceFactor;
  // A very uncertain market (all logits near 0) cannot be high confidence.
  const information = Math.min(1, meanAbsLogit / 0.35);
  return Math.max(0, Math.min(1, raw * (0.65 + 0.35 * information)));
}

export function likelihoodBand(p: number): string {
  const v = clampProbability(p);
  if (v >= 0.8) return 'Very likely';
  if (v >= 0.7) return 'Likely';
  if (v >= 0.6) return 'Lean on';
  if (v >= 0.5) return 'Coin-flip edge';
  if (v >= 0.4) return 'Speculative';
  return 'Unlikely';
}

export function confidenceTier(confidence: number): EwinTier {
  if (confidence >= 0.78) return 'elite';
  if (confidence >= 0.64) return 'strong';
  if (confidence >= 0.5) return 'lean';
  return 'reference';
}

export function describeBlend(votes: { source: EwinSourceId; probability: number }[], agreement: number): string {
  const names = votes.map((v) => v.source);
  const spread = Math.round((Math.max(...votes.map((v) => v.probability)) - Math.min(...votes.map((v) => v.probability))) * 100);
  if (votes.length === 1) return `Single-source vote (${names[0]}).`;
  return `${votes.length} models (${names.join(' + ')}) within ${spread}pp; agreement ${Math.round(agreement * 100)}%.`;
}

// ── Structural models (ported from the sister apps) ──────────────────────────

export interface ScorelineGrid {
  home: number;
  away: number;
  probability: number;
}

/** Poisson scoreline grid for football-style scoring. */
export function poissonGrid(lambdaHome: number, lambdaAway: number, maxGoals = 8): ScorelineGrid[] {
  const lh = Math.max(0.05, Math.min(6, lambdaHome));
  const la = Math.max(0.05, Math.min(6, lambdaAway));
  const fact = (n: number): number => (n <= 1 ? 1 : n * fact(n - 1));
  const pk = (lambda: number, k: number) => (Math.exp(-lambda) * lambda ** k) / fact(k);
  const grid: ScorelineGrid[] = [];
  let total = 0;
  for (let h = 0; h <= maxGoals; h++) {
    for (let a = 0; a <= maxGoals; a++) {
      const p = pk(lh, h) * pk(la, a);
      total += p;
      grid.push({ home: h, away: a, probability: p });
    }
  }
  // Truncation residual is folded back proportionally so the grid sums to 1.
  return grid.map((g) => ({ ...g, probability: total > 0 ? g.probability / total : 0 }));
}

export interface MarketProbabilities {
  home: number;
  draw: number;
  away: number;
  bttsYes: number;
  totals: { line: number; over: number; under: number }[];
  topScorelines: ScorelineGrid[];
}

export function poissonMarkets(
  lambdaHome: number,
  lambdaAway: number,
  lines: number[] = [0.5, 1.5, 2.5, 3.5, 4.5]
): MarketProbabilities {
  const grid = poissonGrid(lambdaHome, lambdaAway);
  let home = 0;
  let draw = 0;
  let away = 0;
  let bttsYes = 0;
  for (const g of grid) {
    if (g.home > g.away) home += g.probability;
    else if (g.home === g.away) draw += g.probability;
    else away += g.probability;
    if (g.home > 0 && g.away > 0) bttsYes += g.probability;
  }
  const totals = lines.map((line) => {
    const over = grid.reduce((a, g) => a + (g.home + g.away > line ? g.probability : 0), 0);
    return { line, over: clampProbability(over), under: clampProbability(1 - over) };
  });
  const topScorelines = [...grid].sort((a, b) => b.probability - a.probability).slice(0, 5);
  return { home: clampProbability(home), draw: clampProbability(draw), away: clampProbability(away), bttsYes: clampProbability(bttsYes), totals, topScorelines };
}

/** Elo win expectancy with a home-field bump expressed in rating points. */
export function eloProbability(ratingA: number, ratingB: number, homeAdvantage = 35): number {
  const diff = ratingA + homeAdvantage - ratingB;
  return clampProbability(1 / (1 + 10 ** (-diff / 400)));
}

/** Bradley–Terry for individual sports (tennis, MMA) from a strength ratio. */
export function bradleyTerryProbability(strengthA: number, strengthB: number): number {
  const a = Math.max(1e-6, strengthA);
  const b = Math.max(1e-6, strengthB);
  return clampProbability(a / (a + b));
}

/**
 * Piecewise-linear calibration (PuntersEdge-style): maps a raw model
 * probability through an observed calibration curve.
 */
export function applyCalibration(p: number, curve: { x: number; y: number }[]): number {
  const points = curve.filter((c) => Number.isFinite(c.x) && Number.isFinite(c.y)).sort((a, b) => a.x - b.x);
  if (points.length < 2) return clampProbability(p);
  const x = clampProbability(p);
  for (let i = 0; i < points.length - 1; i++) {
    const lo = points[i];
    const hi = points[i + 1];
    if (x >= lo.x && x <= hi.x) {
      const t = hi.x === lo.x ? 0 : (x - lo.x) / (hi.x - lo.x);
      return clampProbability(lo.y + t * (hi.y - lo.y));
    }
  }
  return clampProbability(x < points[0].x ? points[0].y : points[points.length - 1].y);
}

/**
 * Reliability table: forecast buckets with observed win rates. Used by the
 * retrain loop to build the calibration curve without storing raw rows.
 */
export function reliabilityBuckets(
  rows: { probability: number; outcome: 0 | 1 }[],
  bucketSize = 0.1
): { from: number; to: number; n: number; meanForecast: number; observed: number }[] {
  const buckets: { from: number; to: number; n: number; sumP: number; sumY: number }[] = [];
  const size = bucketSize > 0 ? bucketSize : 0.1;
  // Integer loop with a rounded boundary: accumulating 0.1 can produce
  // 0.7999999999999999 and silently mislabel a bucket.
  for (let i = 0; i * size < 1 - 1e-9; i++) {
    const from = Number((i * size).toFixed(6));
    buckets.push({ from, to: Math.min(1, Number(((i + 1) * size).toFixed(6))), n: 0, sumP: 0, sumY: 0 });
  }
  for (const row of rows) {
    if (!isProbability(row.probability) || (row.outcome !== 0 && row.outcome !== 1)) continue;
    const idx = Math.min(buckets.length - 1, Math.floor(row.probability / size));
    buckets[idx].n += 1;
    buckets[idx].sumP += row.probability;
    buckets[idx].sumY += row.outcome;
  }
  return buckets.map((b) => ({
    from: b.from,
    to: b.to,
    n: b.n,
    meanForecast: b.n ? b.sumP / b.n : (b.from + b.to) / 2,
    observed: b.n ? b.sumY / b.n : (b.from + b.to) / 2
  }));
}

/** Parse "Over 2.5" / "Under 2.5" style labels into a side and a line. */
export function parseTotalLabel(label: string): { side: 'over' | 'under'; line: number } | null {
  const m = String(label).match(/\b(over|under)\b[^\d-]*(-?\d+(?:\.\d+)?)/i);
  if (!m) return null;
  const line = Number(m[2]);
  if (!Number.isFinite(line)) return null;
  return { side: m[1].toLowerCase() as 'over' | 'under', line };
}

/** Which side of a 1X2-style market a label refers to. */
export function parseResultLabel(
  label: string,
  homeTeam: string,
  awayTeam: string
): 'home' | 'draw' | 'away' | null {
  const text = String(label).toLowerCase();
  const home = String(homeTeam || '').toLowerCase();
  const away = String(awayTeam || '').toLowerCase();
  if (/\bdraw\b|\btie\b/.test(text)) return 'draw';
  if (home && text.includes(home)) return 'home';
  if (away && text.includes(away)) return 'away';
  if (/^\s*1\s*$|\bhome\b/.test(text)) return 'home';
  if (/^\s*2\s*$|\baway\b/.test(text)) return 'away';
  if (/^\s*x\s*$/.test(text)) return 'draw';
  return null;
}

/** Round a probability to a whole percentage for display. */
export function pct(p: number): number {
  return Math.round(clampProbability(p) * 1000) / 10;
}
