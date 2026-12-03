import { describe, expect, it } from 'vitest';
import { headlineToProbabilities, translateCaveBettorPayload, translatePuntersEdgePayload, translatePeerPayload } from './ewinAdapters';

describe('translateCaveBettorPayload', () => {
  const payload = {
    count: 1,
    fixtures: [
      {
        fixture: { id: 'fx_1', sport: 'football', kickoff: '2026-12-03T18:00:00.000Z' },
        league: { name: 'Premier League' },
        home: { name: 'Arsenal' },
        away: { name: 'Chelsea' },
        probabilities: { home: 0.52, draw: 0.26, away: 0.22 },
        confidence: 71,
        recommended: { selection: 'Arsenal', modelProbability: 0.52 },
        valueBets: [{ selection: 'Over 2.5', modelProbability: 0.61 }]
      }
    ]
  };

  it('maps teams, league, kickoff and the 1X2 probabilities', () => {
    const { fixtures } = translateCaveBettorPayload(payload);
    const row = fixtures[0] as any;
    expect(row.sport).toBe('football');
    expect(row.homeTeam).toBe('Arsenal');
    expect(row.awayTeam).toBe('Chelsea');
    expect(row.league).toBe('Premier League');
    expect(row.startTime).toBe(Date.parse('2026-12-03T18:00:00.000Z'));
    expect(row.probabilities).toEqual({ homeWin: 0.52, draw: 0.26, awayWin: 0.22 });
    expect(row.confidence).toBe(0.71);
    expect(row.markets[0].selections).toHaveLength(2);
  });

  it('maps nba and icehockey onto predictor sport ids', () => {
    const { fixtures } = translateCaveBettorPayload({
      fixtures: [
        { fixture: { id: 'a', sport: 'nba' }, home: { name: 'A' }, away: { name: 'B' }, probabilities: { home: 0.6 } },
        { fixture: { id: 'b', sport: 'icehockey' }, home: { name: 'C' }, away: { name: 'D' }, probabilities: { home: 0.4 } }
      ]
    });
    expect((fixtures[0] as any).sport).toBe('basketball');
    expect((fixtures[1] as any).sport).toBe('hockey');
  });

  it('normalises confidence published as a 0–1 fraction', () => {
    const { fixtures } = translateCaveBettorPayload({
      fixtures: [
        { fixture: { id: 'frac', sport: 'football' }, home: { name: 'A' }, away: { name: 'B' }, probabilities: { home: 0.5 }, confidence: 0.63 }
      ]
    });
    expect((fixtures[0] as any).confidence).toBe(0.63);
  });

  it('tolerates an empty or unexpected payload', () => {
    expect(translateCaveBettorPayload(null).fixtures).toEqual([]);
    expect(translateCaveBettorPayload({}).fixtures).toEqual([]);
  });
});

describe('translatePuntersEdgePayload', () => {
  const payload = {
    v: 1,
    previewFixtures: [
      { id: 'football-1', sport: 'football', league: 'DBU Pokalen', home: 'FC Copenhagen', away: 'FC Midtjylland', kickoff: '2026-12-02T18:30:00.000Z', headline: { selection: 'BTTS Yes', odds: 1.57, modelProb: 0.595 } },
      { id: 'nba-1', sport: 'nba', league: 'NBA', home: 'Philadelphia 76ers', away: 'Denver Nuggets', kickoff: '2026-12-03T00:10:00.000Z', headline: { selection: 'Denver Nuggets ML', odds: 1.428, modelProb: 0.6565 } },
      { id: 'basketball-1', sport: 'basketball', league: 'NBL', home: 'Brisbane Bullets', away: 'Perth Wildcats', kickoff: '2026-12-03T09:06:00.000Z', headline: { selection: 'Over 96.5', odds: 1.86, modelProb: 0.8 } }
    ]
  };

  it('maps the headline selection to the right market side', () => {
    const rows = translatePuntersEdgePayload(payload).fixtures as any[];
    expect(rows[0].probabilities.bttsYes).toBe(0.595);
    expect(rows[1].sport).toBe('basketball');
    expect(rows[1].probabilities.awayWin).toBe(0.6565);
    expect(rows[2].probabilities.over).toBe(0.8);
    expect(rows[2].probabilities.totalLine).toBe(96.5);
  });

  it('keeps the original match id and kickoff', () => {
    const rows = translatePuntersEdgePayload(payload).fixtures as any[];
    expect(rows[0].matchId).toBe('football-1');
    expect(rows[0].startTime).toBe(Date.parse('2026-12-02T18:30:00.000Z'));
  });
});

describe('headlineToProbabilities', () => {
  it('resolves team names, totals and draws', () => {
    expect(headlineToProbabilities('Arsenal to win', 'Arsenal', 'Chelsea', 0.55)).toEqual({ homeWin: 0.55 });
    expect(headlineToProbabilities('Chelsea ML', 'Arsenal', 'Chelsea', 0.4)).toEqual({ awayWin: 0.4 });
    expect(headlineToProbabilities('Under 2.5', 'A', 'B', 0.58)).toEqual({ under: 0.58, totalLine: 2.5 });
    expect(headlineToProbabilities('Draw', 'A', 'B', 0.27)).toEqual({ draw: 0.27 });
    expect(headlineToProbabilities('Anything', 'A', 'B', undefined)).toEqual({});
  });
});

describe('translatePeerPayload', () => {
  it('dispatches by peer id', () => {
    expect(translatePeerPayload('cavebettor', { fixtures: [] }).fixtures).toEqual([]);
    expect(translatePeerPayload('puntersedge', { previewFixtures: [] }).fixtures).toEqual([]);
    expect(translatePeerPayload('other', { fixtures: [1] }).fixtures).toEqual([]);
  });
});
