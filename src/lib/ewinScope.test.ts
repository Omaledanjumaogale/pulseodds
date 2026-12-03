import { describe, expect, it } from 'vitest';
import { buildPeerScope, oddsFromProbability } from './ewinScope';

describe('oddsFromProbability', () => {
  it('converts a probability to fair decimal odds', () => {
    expect(oddsFromProbability(0.5)).toBe(2);
    expect(oddsFromProbability(0.8)).toBe(1.25);
  });

  it('accepts percentage input and rejects unusable values', () => {
    expect(oddsFromProbability(40)).toBe(2.5);
    expect(oddsFromProbability(0)).toBeNull();
    expect(oddsFromProbability(1)).toBeNull();
    expect(oddsFromProbability('not a number')).toBeNull();
    expect(oddsFromProbability(0.999)).toBeNull();
  });
});

describe('buildPeerScope', () => {
  it('builds a football 1X2 + total scope from peer probabilities', () => {
    const scope = buildPeerScope('football', 'Arsenal', 'Chelsea', {
      homeWin: 0.5,
      draw: 0.27,
      awayWin: 0.23,
      totalLine: 2.5,
      over: 0.55,
      under: 0.45,
      bttsYes: 0.52,
      capturedAt: 1_700_000_000_000
    });
    expect(scope).not.toBeNull();
    expect(scope!.markets.result.odds).toEqual({ home: 2, draw: 3.7, away: 4.35 });
    expect(scope!.markets.mainTotal.pairs?.[0].line).toBe(2.5);
    expect(scope!.markets.btts.odds?.yes).toBe(1.92);
    expect(scope!._meta.oddsIsReal).toBe(false);
  });

  it('derives the draw when the peer only publishes two-way football prices', () => {
    const scope = buildPeerScope('football', 'Home', 'Away', { homeWin: 0.55, awayWin: 0.3 });
    expect(scope!.markets.result.odds).toBeDefined();
    const home = 1 / scope!.markets.result.odds!.home;
    const draw = 1 / scope!.markets.result.odds!.draw;
    const away = 1 / scope!.markets.result.odds!.away;
    expect(home + draw + away).toBeCloseTo(1, 1);
  });

  it('builds a moneyline + total scope for basketball and tennis', () => {
    const basketball = buildPeerScope('basketball', 'Lakers', 'Celtics', { homeWin: 0.58, totalLine: 224.5, over: 0.5 });
    expect(basketball!.markets.winner.odds?.a).toBe(1.72);
    expect(basketball!.markets.mainTotal.pairs?.[0].line).toBe(224.5);
    const tennis = buildPeerScope('tennis', 'Alcaraz', 'Sinner', { homeWin: 0.6, awayWin: 0.4 });
    expect(tennis!.markets.winner.odds).toEqual({ a: 1.67, b: 2.5 });
  });

  it('builds baseball and hockey scopes with their own market keys', () => {
    const baseball = buildPeerScope('baseball', 'Yankees', 'Red Sox', { homeWin: 0.6, totalLine: 8.5, over: 0.5, under: 0.5 });
    expect(baseball!.markets.winner).toBeDefined();
    expect(baseball!.markets.gameTotal.pairs?.[0].line).toBe(8.5);
    const hockey = buildPeerScope('hockey', 'Rangers', 'Bruins', { homeWin: 0.45, draw: 0.22, awayWin: 0.33, totalLine: 5.5, over: 0.5 });
    expect(hockey!.markets.result).toBeDefined();
    expect(hockey!.markets.moneyline).toBeDefined();
  });

  it('returns null when the peer published no usable probability', () => {
    expect(buildPeerScope('football', 'A', 'B', {})).toBeNull();
    expect(buildPeerScope('tennis', 'A', 'B', { homeWin: 0 })).toBeNull();
  });
});
