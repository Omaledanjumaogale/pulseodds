import { describe, it, expect } from 'vitest';
import {
  DEFAULT_WEIGHTS,
  applyCalibration,
  blendForecasts,
  brierScore,
  clampProbability,
  confidenceTier,
  devig,
  eloProbability,
  kellyStake,
  learnWeights,
  likelihoodBand,
  logLoss,
  parseResultLabel,
  parseTotalLabel,
  poissonMarkets,
  reliabilityBuckets,
  scoreRows,
  shouldRollback,
  type EvaluationRow
} from './ewinModels';

describe('probability primitives', () => {
  it('de-vigs a two-way market back to 100%', () => {
    const [a, b] = devig([1.9, 2.0]);
    expect(a + b).toBeCloseTo(1, 6);
    expect(a).toBeGreaterThan(b);
  });

  it('clamps away from 0 and 1 and accepts percentages', () => {
    expect(clampProbability(0)).toBeGreaterThan(0);
    expect(clampProbability(1)).toBeLessThan(1);
    expect(clampProbability(62)).toBeCloseTo(0.62, 6);
    expect(clampProbability(Number.NaN)).toBeNaN();
  });

  it('scores a correct confident call better than a wrong one', () => {
    expect(brierScore(0.9, 1)).toBeLessThan(brierScore(0.5, 1));
    expect(logLoss(0.9, 1)).toBeLessThan(logLoss(0.6, 1));
    expect(logLoss(0.05, 1)).toBeGreaterThan(2);
  });

  it('sizes a Kelly stake and rejects negative edges', () => {
    expect(kellyStake(0.6, 2)).toBeGreaterThan(0);
    expect(kellyStake(0.4, 1.8)).toBe(0);
    expect(kellyStake(0.95, 5)).toBeLessThanOrEqual(0.05);
  });
});

describe('log-odds fusion', () => {
  it('returns the shared probability when every model agrees', () => {
    const result = blendForecasts([
      { source: 'pulseodds', probability: 0.6 },
      { source: 'cavebettor', probability: 0.6 },
      { source: 'puntersedge', probability: 0.6 }
    ]);
    expect(result.probability).toBeCloseTo(0.6, 3);
    expect(result.agreement).toBeCloseTo(1, 3);
    expect(result.sources).toHaveLength(3);
    expect(result.confidencePct).toBeGreaterThan(40);
  });

  it('pulls toward the higher-probability source when weights differ', () => {
    const result = blendForecasts(
      [
        { source: 'pulseodds', probability: 0.55 },
        { source: 'cavebettor', probability: 0.75 }
      ],
      { weights: { pulseodds: 0.2, cavebettor: 0.8, puntersedge: 0 } }
    );
    expect(result.probability).toBeGreaterThan(0.65);
  });

  it('lowers agreement when models disagree', () => {
    const agree = blendForecasts([
      { source: 'pulseodds', probability: 0.6 },
      { source: 'cavebettor', probability: 0.62 }
    ]);
    const disagree = blendForecasts([
      { source: 'pulseodds', probability: 0.35 },
      { source: 'cavebettor', probability: 0.8 }
    ]);
    expect(disagree.agreement).toBeLessThan(agree.agreement);
    expect(disagree.confidencePct).toBeLessThan(agree.confidencePct + 1);
  });

  it('discounts a stale forecast', () => {
    const now = Date.now();
    const fresh = blendForecasts(
      [
        { source: 'pulseodds', probability: 0.5 },
        { source: 'cavebettor', probability: 0.8, capturedAt: now }
      ],
      { now }
    );
    const stale = blendForecasts(
      [
        { source: 'pulseodds', probability: 0.5 },
        { source: 'cavebettor', probability: 0.8, capturedAt: now - 36 * 3600_000 }
      ],
      { now }
    );
    expect(stale.probability).toBeLessThan(fresh.probability);
  });

  it('fuses a market prior so a lone model cannot run away', () => {
    const withoutMarket = blendForecasts([{ source: 'pulseodds', probability: 0.9 }], { marketWeight: 0 });
    const withMarket = blendForecasts([{ source: 'pulseodds', probability: 0.9 }], { marketProbability: 0.55, marketWeight: 0.6 });
    expect(withMarket.probability).toBeLessThan(withoutMarket.probability);
    expect(withMarket.probability).toBeGreaterThan(0.55);
  });

  it('falls back to a neutral signal with no forecasts', () => {
    const result = blendForecasts([]);
    expect(result.probability).toBe(0.5);
    expect(result.sources).toHaveLength(0);
    expect(result.tier).toBe('reference');
  });
});

describe('weight learning', () => {
  const rows: EvaluationRow[] = [];
  // pulseodds: well calibrated; cavebettor: over-confident nonsense.
  for (let i = 0; i < 60; i++) {
    const win: 0 | 1 = i % 2 === 0 ? 1 : 0;
    rows.push({ source: 'pulseodds', probability: win ? 0.62 : 0.38, outcome: win });
    rows.push({ source: 'cavebettor', probability: win ? 0.95 : 0.9, outcome: win });
  }

  it('needs the minimum sample before moving weights', () => {
    const result = learnWeights([{ source: 'pulseodds', probability: 0.6, outcome: 1 }], DEFAULT_WEIGHTS);
    expect(result.changed).toBe(false);
    expect(result.weights).toEqual(DEFAULT_WEIGHTS);
    expect(result.note).toContain('settled selections');
  });

  it('shifts weight toward the better-scoring source', () => {
    const result = learnWeights(rows, DEFAULT_WEIGHTS);
    expect(result.changed).toBe(true);
    expect(result.weights.pulseodds).toBeGreaterThan(DEFAULT_WEIGHTS.pulseodds);
    expect(result.weights.cavebettor).toBeLessThan(DEFAULT_WEIGHTS.cavebettor);
    const total = result.weights.pulseodds + result.weights.cavebettor + result.weights.puntersedge;
    expect(total).toBeCloseTo(1, 3);
  });

  it('keeps unmeasured sources at their prior absolute weight', () => {
    // Only PulseOdds has settled rows; CaveBettor and PuntersEdge must not be
    // diluted simply because a sibling was measured first.
    const onlyPulse = rows.filter((r) => r.source === 'pulseodds');
    const result = learnWeights(onlyPulse, DEFAULT_WEIGHTS);
    expect(result.weights.cavebettor).toBeCloseTo(DEFAULT_WEIGHTS.cavebettor, 3);
    expect(result.weights.puntersedge).toBeCloseTo(DEFAULT_WEIGHTS.puntersedge, 3);
    expect(result.weights.pulseodds).toBeCloseTo(DEFAULT_WEIGHTS.pulseodds, 3);
  });

  it('never drops a source below the floor', () => {
    const result = learnWeights(rows, { pulseodds: 0.4, cavebettor: 0.4, puntersedge: 0.2 });
    expect(result.weights.cavebettor).toBeGreaterThanOrEqual(0.05);
  });

  it('scores per-source brier/log-loss and calibration error', () => {
    const scores = scoreRows(rows);
    expect(scores[0].source).toBe('pulseodds');
    expect(scores[0].brier).toBeLessThan(scores[1].brier);
    // Over-confident forecasts sit above the observed rate, so the error is negative.
    expect(scores[1].calibrationError).toBeLessThan(-0.2);
  });

  it('guards against a drifting challenger', () => {
    expect(shouldRollback(0.2, 0.3)).toBe(true);
    expect(shouldRollback(0.2, 0.205)).toBe(false);
    expect(shouldRollback(0, 0.5)).toBe(false);
  });
});

describe('structural models', () => {
  it('produces a normalised scoreline grid and coherent markets', () => {
    const markets = poissonMarkets(1.6, 1.1, [1.5, 2.5]);
    expect(markets.home + markets.draw + markets.away).toBeCloseTo(1, 2);
    for (const total of markets.totals) {
      expect(total.over + total.under).toBeCloseTo(1, 3);
    }
    expect(markets.topScorelines.length).toBe(5);
    expect(markets.bttsYes).toBeGreaterThan(0.3);
  });

  it('gives a home Elo edge and a symmetric Bradley-Terry split', () => {
    expect(eloProbability(1600, 1500)).toBeGreaterThan(0.5);
    expect(eloProbability(1500, 1600, 0)).toBeLessThan(0.5);
  });

  it('applies a calibration curve piecewise', () => {
    const curve = [
      { x: 0.2, y: 0.25 },
      { x: 0.8, y: 0.7 }
    ];
    expect(applyCalibration(0.2, curve)).toBeCloseTo(0.25, 3);
    expect(applyCalibration(0.8, curve)).toBeCloseTo(0.7, 3);
    expect(applyCalibration(0.5, curve)).toBeGreaterThan(0.2);
    expect(applyCalibration(0.5, curve)).toBeLessThan(0.8);
  });

  it('builds reliability buckets that expose over-confidence', () => {
    const buckets = reliabilityBuckets([
      { probability: 0.85, outcome: 0 },
      { probability: 0.82, outcome: 1 },
      { probability: 0.15, outcome: 1 }
    ]);
    const high = buckets.find((bucket) => bucket.n > 0 && bucket.from >= 0.8)!;
    expect(high.n).toBe(2);
    expect(high.observed).toBeCloseTo(0.5, 3);
    expect(high.observed).toBeLessThan(high.meanForecast);
  });
});

describe('label parsing', () => {
  it('parses totals with a line', () => {
    expect(parseTotalLabel('Over 2.5 Goals')).toEqual({ side: 'over', line: 2.5 });
    expect(parseTotalLabel('Under 214.5')).toEqual({ side: 'under', line: 214.5 });
    expect(parseTotalLabel('Draw')).toBeNull();
  });

  it('maps a result label onto the fixture sides', () => {
    expect(parseResultLabel('Arsenal', 'Arsenal', 'Chelsea')).toBe('home');
    expect(parseResultLabel('Chelsea to win', 'Arsenal', 'Chelsea')).toBe('away');
    expect(parseResultLabel('Draw', 'Arsenal', 'Chelsea')).toBe('draw');
    expect(parseResultLabel('1', 'Arsenal', 'Chelsea')).toBe('home');
  });
});

describe('tier helpers', () => {
  it('maps confidence and probability into display bands', () => {
    expect(confidenceTier(0.9)).toBe('elite');
    expect(confidenceTier(0.4)).toBe('reference');
    expect(likelihoodBand(0.81)).toBe('Very likely');
    expect(likelihoodBand(0.45)).toBe('Speculative');
  });
});
