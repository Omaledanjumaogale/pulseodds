import { describe, expect, it } from 'vitest';
import { liveFixturesFromPayloads, mergePredictorMatches } from './ewinFixtures';
import type { PredictorMatch } from './predictorTypes';

// Minimal CaveBettor-shaped payload (the real feed's row structure).
function caveBettorRow(overrides: Record<string, unknown> = {}) {
  return {
    fixture: {
      id: 'fx_1',
      sport: 'football',
      kickoff: '2026-12-03T18:00:00.000Z',
      status: 'upcoming',
      ...overrides
    },
    league: { name: 'NPFL' },
    home: { name: 'Enyimba' },
    away: { name: 'Rivers United' },
    probabilities: { home: 0.52, draw: 0.27, away: 0.21 },
    confidence: 68
  };
}

describe('liveFixturesFromPayloads', () => {
  it('turns a peer row into a predictor match with derived (non-real) odds', () => {
    const feed = liveFixturesFromPayloads({ cavebettor: { fixtures: [caveBettorRow()] } });
    expect(feed.fixtures).toHaveLength(1);
    const row = feed.fixtures[0];
    expect(row.sportId).toBe('football');
    expect(row.homeTeam).toBe('Enyimba');
    expect(row.dataQuality).toBe('peer-model');
    expect(row.scopes._meta.oddsIsReal).toBe(false);
    // 52% home win → 1 / 0.52 fair odds.
    expect(row.scopes.markets.result.odds.home).toBeCloseTo(1.92, 2);
    expect(feed.peers.find((p) => p.id === 'cavebettor')?.online).toBe(true);
  });

  it('does not attach the 0-0 placeholder score to scheduled fixtures', () => {
    // Regression: CaveBettor scheduled rows carry score {home:0, away:0};
    // normalising that into finalScore pushed every upcoming fixture into
    // the Finished tab (Upcoming/Live stayed empty in the AI Predictor).
    const scheduled = caveBettorRow({ score: { home: 0, away: 0 } });
    scheduled.fixture = { ...scheduled.fixture, status: 'scheduled' };
    const feed = liveFixturesFromPayloads({ cavebettor: { fixtures: [scheduled] } });
    expect(feed.fixtures).toHaveLength(1);
    expect(feed.fixtures[0].status).toBe('upcoming');
    expect(feed.fixtures[0].finalScore).toBeUndefined();
  });

  it('keeps live partial scores and maps halftime to in-play', () => {
    const live = caveBettorRow({ score: { home: 1, away: 1 } });
    live.fixture = { ...live.fixture, status: 'halftime' };
    const feed = liveFixturesFromPayloads({ cavebettor: { fixtures: [live] } });
    expect(feed.fixtures[0].status).toBe('inplay');
    expect(feed.fixtures[0].finalScore).toBe('1-1');
  });

  it('filters to the requested sport and day window', () => {
    const second = { ...caveBettorRow(), home: { name: 'Kano Pillars' }, away: { name: 'Plateau United' } };
    second.fixture = { ...second.fixture, id: 'fx_2' };
    const payload = { fixtures: [caveBettorRow(), second] };
    expect(
      liveFixturesFromPayloads({ cavebettor: payload }, { sportId: 'football', fromDay: '2026-12-03', toDay: '2026-12-04' })
        .fixtures
    ).toHaveLength(2);
    expect(
      liveFixturesFromPayloads({ cavebettor: payload }, { sportId: 'football', fromDay: '2026-12-04', toDay: '2026-12-09' })
        .fixtures
    ).toHaveLength(0);
    expect(liveFixturesFromPayloads({ cavebettor: payload }, { sportId: 'basketball' }).fixtures).toHaveLength(0);
  });

  it('deduplicates the same fixture published by both peers', () => {
    const feed = liveFixturesFromPayloads({
      cavebettor: { fixtures: [caveBettorRow()] },
      puntersedge: {
        previewFixtures: [
          {
            id: 'pe_1',
            sport: 'football',
            league: 'NPFL',
            home: 'Enyimba',
            away: 'Rivers United',
            kickoff: '2026-12-03T18:00:00.000Z',
            headline: { selection: 'Enyimba ML', modelProb: 0.55 }
          }
        ]
      }
    });
    expect(feed.fixtures).toHaveLength(1);
    // The richer CaveBettor forecast wins the merge.
    expect(feed.fixtures[0].source).toBe('cavebettor');
  });

  it('survives a peer that is offline or returns junk', () => {
    expect(liveFixturesFromPayloads({ cavebettor: null, puntersedge: { nope: true } }).fixtures).toHaveLength(0);
  });
});

describe('mergePredictorMatches', () => {
  const stored = {
    _id: 'a',
    matchId: 'm1',
    dayKey: '2026-12-03',
    sportId: 'football',
    league: 'NPFL',
    homeTeam: 'Enyimba',
    awayTeam: 'Rivers United',
    startTime: 1,
    source: 'cache',
    marketsAvailable: [],
    scopes: {},
    createdAt: 1
  } as unknown as PredictorMatch;

  it('keeps cached rows and appends unseen live fixtures', () => {
    const second = { ...caveBettorRow(), home: { name: 'Kano Pillars' }, away: { name: 'Plateau United' } };
    second.fixture = { ...second.fixture, id: 'fx_2' };
    const live = liveFixturesFromPayloads({
      cavebettor: { fixtures: [caveBettorRow(), second] }
    }).fixtures;
    const merged = mergePredictorMatches([stored], live);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toBe(stored);
    expect(merged[1].homeTeam).toBe('Kano Pillars');
  });

  it('never duplicates the cached fixture even when ids differ', () => {
    const live = liveFixturesFromPayloads({ cavebettor: { fixtures: [caveBettorRow()] } }).fixtures;
    expect(mergePredictorMatches([stored], live)).toHaveLength(1);
  });
});
