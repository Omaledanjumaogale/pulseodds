// Adapters for the sister platforms' real HTTP feeds.
//
// CaveBettor  GET /api/fixtures?limit=N → { count, fixtures: [{ fixture, league, home, away, probabilities, confidence, valueBets, recommended }] }
// PuntersEdge GET /api/preview          → gzip JSON { previewFixtures: [{ id, sport, league, home, away, kickoff, headline }] }
//
// Both are translated into the generic `{ fixtures: [...] }` shape that
// `normalisePeerPayload` already validates, so the bridge keeps one ingestion
// path regardless of which platform published the row.

const SPORT_MAP: Record<string, string> = {
  football: 'football',
  soccer: 'football',
  basketball: 'basketball',
  nba: 'basketball',
  icehockey: 'hockey',
  hockey: 'hockey',
  tennis: 'tennis',
  baseball: 'baseball'
};

function num(raw: unknown): number | undefined {
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function probability(raw: unknown): number | undefined {
  const n = num(raw);
  if (n === undefined) return undefined;
  const p = n > 1 && n <= 100 ? n / 100 : n;
  if (!(p > 0.005 && p < 0.995)) return undefined;
  return Math.round(p * 10000) / 10000;
}

function mapSport(raw: unknown): string | undefined {
  return SPORT_MAP[String(raw ?? '').trim().toLowerCase()];
}

function msOf(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function norm(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+(w|women)$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Turn a headline selection ("Denver Nuggets ML", "Over 96.5", "BTTS Yes")
 * into the probability fields the generic normaliser understands.
 */
export function headlineToProbabilities(
  selection: string,
  homeTeam: string,
  awayTeam: string,
  modelProb: number | undefined
): Record<string, number | undefined> {
  const p = probability(modelProb);
  if (p === undefined) return {};
  const text = String(selection ?? '').toLowerCase();
  const total = text.match(/\b(over|under)\b[^\d]*([\d.]+)/);
  if (total) {
    const line = Number(total[2]);
    if (Number.isFinite(line)) {
      return total[1] === 'over' ? { over: p, totalLine: line } : { under: p, totalLine: line };
    }
  }
  if (/btts|both teams/.test(text)) return { bttsYes: p };
  if (/\bdraw\b|\btie\b/.test(text)) return { draw: p };
  const home = norm(homeTeam);
  const away = norm(awayTeam);
  if (home && text.includes(home)) return { homeWin: p };
  if (away && text.includes(away)) return { awayWin: p };
  return {};
}

/**
 * CaveBettor fixture rows → generic fixtures.
 * Rows carrying no probability at all are dropped by the normaliser.
 */
export function translateCaveBettorPayload(payload: unknown): { fixtures: unknown[] } {
  const root = payload as any;
  const rows: any[] = Array.isArray(root)
    ? root
    : Array.isArray(root?.fixtures)
      ? root.fixtures
      : Array.isArray(root?.rows)
        ? root.rows
        : [];
  const fixtures = rows.map((row) => {
    const fx = row?.fixture ?? row ?? {};
    const homeTeam = String(row?.home?.name ?? fx.homeName ?? fx.home ?? '').trim();
    const awayTeam = String(row?.away?.name ?? fx.awayName ?? fx.away ?? '').trim();
    const probs = row?.probabilities ?? fx.probabilities ?? {};
    const selections = [
      ...(Array.isArray(row?.valueBets) ? row.valueBets : []),
      ...(row?.recommended ? [row.recommended] : [])
    ]
      .map((bet: any) => ({
        selection: String(bet?.selection ?? '').trim(),
        modelProb: bet?.modelProbability ?? bet?.modelProb ?? bet?.probability
      }))
      .filter((bet: any) => bet.selection && probability(bet.modelProb) !== undefined);

    return {
      sport: mapSport(fx.sport ?? row?.league?.sport ?? row?.sport),
      matchId: String(fx.id ?? row?.id ?? '').trim(),
      homeTeam,
      awayTeam,
      league: String(row?.league?.name ?? row?.leagueName ?? '').trim(),
      startTime: msOf(fx.kickoff ?? fx.startTime ?? row?.kickoff),
      // Carry the live state through so a peer fixture can render as in-play or
      // finished (with its scoreline) instead of always reading as upcoming.
      status: fx.status ?? row?.status,
      score: fx.score ?? row?.score,
      probabilities: {
        homeWin: probability(probs.home ?? probs.homeWin),
        draw: probability(probs.draw),
        awayWin: probability(probs.away ?? probs.awayWin)
      },
      // CaveBettor publishes confidence as 0–100 today but has also emitted a
      // 0–1 fraction; `probability` normalises both, so never pre-divide here.
      confidence: probability(row?.confidence),
      modelVersion: 'cavebettor-ensemble',
      markets: selections.length ? [{ selections }] : undefined
    };
  });
  return { fixtures };
}

/**
 * PuntersEdge preview rows → generic fixtures.
 * The preview publishes one headline model probability per fixture.
 */
export function translatePuntersEdgePayload(payload: unknown): { fixtures: unknown[] } {
  const root = payload as any;
  const rows: any[] = Array.isArray(root)
    ? root
    : Array.isArray(root?.previewFixtures)
      ? root.previewFixtures
      : Array.isArray(root?.projections)
        ? root.projections
        : Array.isArray(root?.games)
          ? root.games
          : Array.isArray(root?.fixtures)
            ? root.fixtures
            : [];
  const fixtures = rows.map((row) => {
    const homeTeam = String(row?.home ?? row?.homeTeam ?? '').trim();
    const awayTeam = String(row?.away ?? row?.awayTeam ?? '').trim();
    const headline = row?.headline ?? row?.recommended ?? {};
    const selection = String(headline?.selection ?? '').trim();
    const modelProb = headline?.modelProb ?? headline?.modelProbability ?? headline?.probability;
    return {
      sport: mapSport(row?.sport),
      matchId: String(row?.id ?? row?.fixtureId ?? '').trim(),
      homeTeam,
      awayTeam,
      league: String(row?.league ?? row?.country ?? '').trim(),
      startTime: msOf(row?.kickoff ?? row?.kickoffTime ?? row?.startTime),
      probabilities: headlineToProbabilities(selection, homeTeam, awayTeam, modelProb),
      confidence: probability(row?.confidence),
      modelVersion: 'puntersedge-walkforward',
      markets: selection && probability(modelProb) !== undefined ? [{ selections: [{ selection, modelProb }] }] : undefined
    };
  });
  return { fixtures };
}

export function translatePeerPayload(peer: string, payload: unknown): { fixtures: unknown[] } {
  if (peer === 'cavebettor') return translateCaveBettorPayload(payload);
  if (peer === 'puntersedge') return translatePuntersEdgePayload(payload);
  return { fixtures: [] };
}
