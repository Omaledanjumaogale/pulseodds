import { describe, it, expect } from 'vitest';
import { consensusForPick, consensusPicks, teamKeyOf, type EwinSignal } from './ewinConsensus';
import type { Pick } from './engine';

const match = { homeTeam: 'Arsenal', awayTeam: 'Chelsea' };

const pick = (label: string, marketTitle: string, probability = 55): Pick => ({
  marketId: 'result',
  marketTitle,
  label,
  probability,
  odds: 2
});

const signal = (peers: EwinSignal['peers']): EwinSignal => ({
  sportId: 'football',
  dayKey: '2026-12-02',
  matchId: 'abc',
  homeTeam: match.homeTeam,
  awayTeam: match.awayTeam,
  peers,
  updatedAt: Date.now()
});

describe('consensusForPick', () => {
  it('passes an engine pick through untouched when no peer votes', () => {
    const result = consensusForPick(pick('Arsenal', 'Match Winner'), null, match);
    expect(result.consensusProbability).toBeCloseTo(0.55, 3);
    expect(result.deltaPct).toBe(0);
    expect(result.sources).toHaveLength(1);
    expect(result.consensusTier).toBe('reference');
    expect(result.consensusNote).toContain('no peer forecast');
  });

  it('fuses a home-win forecast from both peers', () => {
    const result = consensusForPick(
      pick('Arsenal', 'Match Winner', 55),
      signal({
        cavebettor: { homeWin: 0.62 },
        puntersedge: { homeWin: 0.6 }
      }),
      match
    );
    expect(result.sources.map((s) => s.source).sort()).toEqual(['cavebettor', 'pulseodds', 'puntersedge']);
    expect(result.consensusProbability).toBeGreaterThan(0.55);
    expect(result.deltaPct).toBeGreaterThan(0);
    expect(result.consensusTier).not.toBe('reference');
    expect(result.agreement).toBeGreaterThan(0.7);
  });

  it('matches a totals line within a quarter point', () => {
    const over = pick('Over 2.5', 'Total Goals', 50);
    const result = consensusForPick(
      over,
      signal({ cavebettor: { totalLine: 2.5, over: 0.66, under: 0.34 } }),
      match
    );
    expect(result.sources).toHaveLength(2);
    expect(result.consensusProbability).toBeGreaterThan(0.5);
  });

  it('ignores a totals forecast on a different line', () => {
    const over = pick('Over 2.5', 'Total Goals', 50);
    const result = consensusForPick(
      over,
      signal({ cavebettor: { totalLine: 4.5, over: 0.2, under: 0.8 } }),
      match
    );
    expect(result.sources).toHaveLength(1);
    expect(result.consensusProbability).toBeCloseTo(0.5, 3);
  });

  it('uses an explicit per-market probability map first', () => {
    const result = consensusForPick(
      pick('Draw', 'Match Winner', 40),
      signal({ puntersedge: { markets: { 'result:Draw': 0.33 } } }),
      match
    );
    expect(result.sources).toHaveLength(2);
    expect(result.consensusProbability).toBeLessThan(0.45);
  });

  it('ranks fused picks by consensus probability', () => {
    const picks = [pick('Chelsea', 'Match Winner', 60), pick('Arsenal', 'Match Winner', 55)];
    const ranked = consensusPicks(picks, signal({ cavebettor: { homeWin: 0.7, awayWin: 0.3 } }), match);
    expect(ranked[0].label).toBe('Arsenal');
    expect(ranked[0].consensusProbability).toBeGreaterThan(ranked[1].consensusProbability);
  });
});

describe('teamKeyOf', () => {
  it('normalises accents, punctuation and case like the Convex bridge', () => {
    expect(teamKeyOf('Atlético Madrid', 'FC Barcelona')).toBe('atletico madrid|fc barcelona');
    expect(teamKeyOf('  Manchester   United ', 'Chelsea')).toBe('manchester united|chelsea');
  });
});
