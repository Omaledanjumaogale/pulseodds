import { describe, expect, it } from 'vitest';
import { peerScopeShadowObservations, shadowScores } from './ewinShadow';
import { buildPeerScope } from './ewinScope';

const scope = buildPeerScope('football', 'Enyimba', 'Rivers United', {
  homeWin: 0.5,
  draw: 0.25,
  awayWin: 0.25,
  over: 0.55,
  under: 0.45,
  totalLine: 2.5,
  capturedAt: 1
})!;

describe('peerScopeShadowObservations', () => {
  it('grades each peer market against the final score', () => {
    const rows = peerScopeShadowObservations({
      peer: 'cavebettor',
      matchId: 'fx_1',
      sportId: 'football',
      dayKey: '2026-12-03',
      homeTeam: 'Enyimba',
      awayTeam: 'Rivers United',
      finalScore: '2-0',
      scope
    });
    // 1X2 home/draw/away + over/under 2.5
    expect(rows).toHaveLength(5);
    const home = rows.find((r) => r.key === 'fx_1|result|Enyimba|cavebettor')!;
    expect(home.probability).toBeCloseTo(0.5, 4);
    expect(home.outcome).toBe(1);
    const away = rows.find((r) => r.key === 'fx_1|result|Rivers United|cavebettor')!;
    expect(away.outcome).toBe(0);
    // 2 goals = under 2.5
    const under = rows.find((r) => r.marketFamily === 'total' && r.outcome === 1)!;
    // Fair odds are stored rounded to 2 dp, so the recovered probability carries
    // that rounding (1/0.45 → 2.22 → 0.4505).
    expect(under.probability).toBeCloseTo(0.45, 2);
  });

  it('drops ungradeable rows instead of counting them as losses', () => {
    expect(
      peerScopeShadowObservations({
        peer: 'cavebettor',
        matchId: 'fx_2',
        sportId: 'football',
        dayKey: '2026-12-03',
        homeTeam: 'A',
        awayTeam: 'B',
        finalScore: '',
        scope
      })
    ).toHaveLength(0);
    expect(
      peerScopeShadowObservations({
        peer: 'cavebettor',
        matchId: 'fx_3',
        sportId: 'basketball',
        dayKey: '2026-12-03',
        homeTeam: 'A',
        awayTeam: 'B',
        finalScore: '99-101',
        scope: null
      })
    ).toHaveLength(0);
  });

  it('keys observations per peer so two peers never collide', () => {
    const a = peerScopeShadowObservations({
      peer: 'cavebettor', matchId: 'fx', sportId: 'football', dayKey: 'd',
      homeTeam: 'Enyimba', awayTeam: 'Rivers United', finalScore: '1-1', scope
    });
    const b = peerScopeShadowObservations({
      peer: 'puntersedge', matchId: 'fx', sportId: 'football', dayKey: 'd',
      homeTeam: 'Enyimba', awayTeam: 'Rivers United', finalScore: '1-1', scope
    });
    const overlap = a.map((r) => r.key).filter((k) => b.map((x) => x.key).includes(k));
    expect(overlap).toHaveLength(0);
    // A draw is a win for the Draw selection.
    expect(a.find((r) => r.key.includes('|Draw|'))!.outcome).toBe(1);
  });
});

describe('shadowScores', () => {
  it('reports calibration per peer without touching the blend', () => {
    const scores = shadowScores([
      { peer: 'cavebettor', probability: 0.8, outcome: 1 },
      { peer: 'cavebettor', probability: 0.6, outcome: 0 },
      { peer: 'puntersedge', probability: 0.5, outcome: 0 }
    ]);
    const cb = scores.find((s) => s.peer === 'cavebettor')!;
    expect(cb.samples).toBe(2);
    expect(cb.winRatePct).toBe(50);
    expect(cb.brier).toBeCloseTo((0.04 + 0.36) / 2, 4);
    expect(scores.find((s) => s.peer === 'puntersedge')!.samples).toBe(1);
  });
});
