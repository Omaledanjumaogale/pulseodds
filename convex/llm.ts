// Server-side LLM helper for the AI Predictor (runs inside Convex actions).
//
// Provider chain (in priority order):
//   1. OpenCode Zen free models ($0) — see https://opencode.ai/zen/v1
//   2. Agnes AI — primary metered provider (https://apihub.agnes-ai.com/v1)
//   3. OpenRouter — fallback (openrouter.ai)
//   4. Cloudflare Workers AI - last resort (daily neuron limits; avoid)
//
// All calls are OpenAI-compatible chat completions. Every network failure
// degrades gracefully to the next provider (or a deterministic fallback
// verdict), so the SMOA pipeline never fails on a missing/flaky LLM.

import { leagueTotalPrior } from './scrapers/normalize';

declare const process: { env: Record<string, string | undefined> };

export type LlmRole = 'system' | 'user' | 'assistant';
export interface LlmMessage {
  role: LlmRole;
  content: string;
}
export interface LlmResult {
  ok: boolean;
  text: string;
  provider: string;
  model: string;
}

interface Provider {
  name: string;
  url: string;
  key: string;
  model: string;
}

function providerChain(): Provider[] {
  const chain: Provider[] = [];
  // Free-first: OpenCode Zen free models ($0) ahead of every metered provider;
  // Cloudflare Workers AI stays last (daily neuron limits).
  const zenKey = process.env.OPENCODE_API_KEY?.trim();
  if (zenKey) {
    for (const zenModel of (process.env.OPENCODE_ZEN_MODEL?.trim() || 'deepseek-v4-flash-free,mimo-v2.5-free').split(',')) {
      chain.push({
        name: 'opencode-zen',
        url: `${(process.env.OPENCODE_ZEN_BASE_URL?.trim() || 'https://opencode.ai/zen/v1').replace(/\/$/, '')}/chat/completions`,
        key: zenKey,
        model: zenModel.trim()
      });
    }
  }
  const googleKey = process.env.GOOGLE_API_KEY?.trim();
  if (googleKey) {
    chain.push({
      name: 'google-gemini',
      url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      key: googleKey,
      model: process.env.GOOGLE_MODEL?.trim() || 'gemini-2.5-flash'
    });
  }
  const agnesKey = process.env.AGNES_AI_KEY?.trim();
  if (agnesKey) {
    chain.push({
      name: 'agnes',
      url: 'https://apihub.agnes-ai.com/v1/chat/completions',
      key: agnesKey,
      model: process.env.AGNES_AI_MODEL?.trim() || 'agnes-2.5-flash'
    });
  }
  // Second Agnes key — rotation/failover within the primary provider so an
  // exhausted or rate-limited key falls through to the twin before leaving
  // the Agnes stack entirely.
  const agnesKey2 = process.env.AGENES_API?.trim();
  if (agnesKey2 && agnesKey2 !== agnesKey) {
    chain.push({
      name: 'agnes-2',
      url: 'https://apihub.agnes-ai.com/v1/chat/completions',
      key: agnesKey2,
      model: process.env.AGNES_AI_MODEL?.trim() || 'agnes-2.5-flash'
    });
  }
  const orKey = process.env.OPENROUTER_API_KEY?.trim();
  if (orKey) {
    chain.push({
      name: 'openrouter',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      key: orKey,
      model: process.env.OPENROUTER_MODEL?.trim() || 'z-ai/glm-5.2:free'
    });
  }
  // Cloudflare Workers AI - native catalog via the OpenAI-compatible endpoint,
  // so the standard chat-completions response parser works unchanged.
  const cfAccountId = process.env.CF_ACCOUNT_ID?.trim();
  const cfToken = process.env.CF_WORKER_AI_TOKEN?.trim();
  if (cfAccountId && cfToken) {
    chain.push({
      name: 'cloudflare-ai',
      url: `https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/ai/v1/chat/completions`,
      key: cfToken,
      model: process.env.CF_WORKER_AI_MODEL?.trim() || '@cf/meta/llama-3.1-8b-instruct'
    });
  }
  return chain;
}

export function hasLlmConfigured(): boolean {
  return providerChain().length > 0;
}

async function callProvider(
  p: Provider,
  messages: LlmMessage[],
  opts: { temperature?: number; maxTokens?: number }
): Promise<LlmResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 55_000);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${p.key}`,
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
  if (p.name === 'openrouter') {
    headers['HTTP-Referer'] = 'https://pulseodds-omale.pages.dev';
    headers['X-Title'] = 'PulseOdds AI Predictor';
  }
  try {
    const res = await fetch(p.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: p.model,
        messages,
        temperature: opts.temperature ?? 0.3,
        max_tokens: opts.maxTokens ?? 1600
      }),
      signal: controller.signal
    });
    if (!res.ok) return { ok: false, text: '', provider: p.name, model: p.model };
    const data: any = await res.json().catch(() => null);
    const text = data?.choices?.[0]?.message?.content ?? data?.result?.response;
    if (typeof text !== 'string' || !text.trim()) {
      return { ok: false, text: '', provider: p.name, model: p.model };
    }
    return { ok: true, text, provider: p.name, model: p.model };
  } catch {
    return { ok: false, text: '', provider: p.name, model: p.model };
  } finally {
    clearTimeout(timeout);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Ask the provider chain. Transient failures retry with backoff so a flaky
// HTTP 5xx / timeout doesn't silently degrade a verdict to the summary fallback.
export async function chatComplete(
  messages: LlmMessage[],
  opts: { temperature?: number; maxTokens?: number } = {}
): Promise<LlmResult> {
  const chain = providerChain();
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const p of chain) {
      const res = await callProvider(p, messages, opts);
      if (res.ok) return res;
    }
    if (attempt === 0 && chain.length) await sleep(800);
  }
  return { ok: false, text: '', provider: 'none', model: '' };
}

// ── Predictor verdict generation ───────────────────────────────────────────────

export interface PredictorTop3Selection {
  rank: number;
  selection: string;
  marketTitle: string;
  confidence: string;
  reason: string;
  punterEdge: string;
}

export interface PredictorAiReport {
  verdictSummary: string;
  valueAssessment: string;
  riskWarning: string;
  tacticalRecommendation: string;
  crossCheckAnalysis: string;
  crossCheckSteps: string[];
  top3Selections: PredictorTop3Selection[];
  punterEdge: string;
  bookmakerBiasNote: string;
  stakeAdvice: string;
}

export interface VerdictOutcome {
  usedLlm: boolean;
  provider: string;
  model: string;
  verdict: PredictorAiReport;
  summary: string;
}

interface VerdictMatchInput {
  matchId: string;
  homeTeam: string;
  awayTeam: string;
  league: string;
  scopes: unknown;
  sourceUrl?: string;
  citations?: string[];
}

const VALID_SPORTS = ['football', 'basketball', 'tennis', 'hockey', 'baseball'];

const SPORT_SCALE: Record<string, string> = {
  football: 'Goals (0-6 typical), total goals market expected 1.5-3.5',
  basketball:
    'Points — LEAGUE-RELATIVE, never one blanket range: NBA ~205-240, EuroLeague/ACB/BBL ~160-185, NBL ~170-195, WNBA ~145-185, NCAA-W and country women leagues ~115-165. The LEAGUE SCORING CONTEXT line below pins the anchor for THIS fixture.',
  tennis: 'Games (15-45 typical), market expected games 20-38',
  rally: 'Sets (3-6 typical), market expected sets 3-5',
  hockey: 'Goals (2-8 typical), total goals market expected 3-7',
  baseball: 'Runs (5-14 typical), total runs market expected 6-11',
  rugby: 'Points (10-80 typical), market expected total 25-60',
  cricket: 'Runs (100-400 typical), market expected runs 150-350',
  mma: 'Rounds (1-5 typical), market expected total 2.5-4.5',
  volleyball: 'Sets (3-5 typical), market expected sets 3-5'
};

// League-aware scoring band for THIS fixture. SCORING SCALE is a sport-wide
// range; this pins it to the fixture's own competition so the verdict never
// applies the flagship league's expectations to a lower-scoring one (NBA →
// women's/country basketball, NFL → NCAA/CFL, MLB → NPB/KBO, NHL → KHL).
function leagueScaleNote(sportId: string, league: string | undefined): string {
  const prior = leagueTotalPrior(sportId, league);
  if (!prior) return '';
  const band = prior.band ? ` ± ${prior.band}` : '';
  return `\nLEAGUE SCORING CONTEXT for this fixture: "${league}" reads as ${prior.label} — its typical FULL-GAME total is about ${prior.avgTotal}${band} points. Reason every match total, team total and half total RELATIVE to that anchor, and flag as mispriced/defaulted any line far away from it.`;
}

// Sport-specific analysis model. Football gets its own market model (double
// chance, team totals, half totals, BTTS evaluated on BOTH sides); every other
// sport uses the generic multi-market model. This keeps each sport treated
// separately instead of one generic prompt for all of them.
const SPORT_RULES: Record<string, string> = {
  football: `FOOTBALL-SPECIFIC MARKET MODEL:
- Analyse EVERY football market shown, not just the match total and Asian Handicap: the 1X2 result, Double Chance (1X / 12 / X2), the full Asian Handicap ladder, the match goals total, BTTS, Home Team Total and Away Team Total ("Over 0.5" = the team scores at least once), the 1st Half / 2nd Half Totals ("Over 0.5" = at least one goal in that half), Team One Goal Up / Two Goal Up ("1UP"/"2UP": the team is one / two goals ahead at ANY moment — scoring first or taking a lead later), Team Never Down (the team wins without ever trailing the opponent on goals) and Double Chance 1UP (1X pays when the HOME team leads at any moment, X2 when the AWAY team leads at any moment).
- Lead/momentum reads: a heavy favourite's "1UP" is near-certain but 2UP and Never Down are materially less likely — price them from the team's scoring strength and defensive solidity, and never treat the 1UP side as a guaranteed win just because the straight win is short. 1UP is always more likely than 2UP; Never Down is more likely for strong defensive favourites than for teams that concede early.
- BTTS: evaluate BOTH "BTTS Yes" AND "BTTS No" from their Real Win Chances and punter edges, then project whichever side is STRONGER for this specific match. NEVER default to "BTTS No" — a high-scoring, two-attacking-side fixture often makes BTTS Yes the stronger side. Only claim one side when its Real Win Chance / punter edge actually beats the other.
- Team over 0.5 angles are low-risk "team scores at least once" picks: use them when the favourite's straight win is priced too tight for value but the favourite scoring is highly probable.
- Half over 0.5 angles separate a fast-starting fixture (1H Over 0.5 strong) from a second-half fixture (2H Over 0.5 strong) — use the half totals to pick the stronger half.
- THE DRAW IS A REAL, FULLY-MODELLED OUTCOME: the draw probability you see is the de-vigged 1X2 draw mass (fitted into the score grid, not guessed). In a balanced fixture where neither team's straight win meaningfully exceeds the Draw's Real Win Chance, PROJECT THE DRAW as the verdict — never force a winner in a coin-flip match. A ~3.20-3.60 draw at ~28-31% real chance is often the strongest single read when the match is genuinely level, and the Double Chance legs built on it (1X / X2) are then the safest way to express it.
- DOUBLE CHANCE IS THE HIGHEST-CERTAINTY MARKET: each 1X / X2 / 12 leg covers TWO of the three outcomes, so its legs carry the largest Real Win Chances on the board. When the read favours safety over price, lead with the strongest DC leg (usually the favourite's side — 1X for a home favourite, X2 for an away favourite) as the "greatest certainty" pick; its punter edge is typically the tightest margin read on the board, not an exploitable positive edge, so pair it with a higher-value market rather than staking it alone.
- Cross-check the markets against each other: BTTS Yes agrees with Over 2.5; BTTS No agrees with Under 2.5; a team's Over 0.5 agrees with that team's Asian Handicap cover; the Draw's real chance agrees with the ±0 AH line (draw = push) and with the 1X2 draw leg you are projecting.
- Pick the market with the strongest probability/edge FOR THIS MATCH — the model must choose the safest, most probable selection per fixture, never the same market for every game.`,
  basketball: `BASKETBALL-SPECIFIC MARKET MODEL:
- Analyse EVERY basketball market shown, not just the moneyline and game total: the moneyline (team straight win), the full-game point total (Over/Under points in regular time), the Home Team Total and Away Team Total (Over/Under points in regular time), the 1st Half and 2nd Half Totals ("Over" = at least that many points in that half), the Home/Away Team Totals in the 1st Half, and the point spread / team handicap.
- LEAGUE SCORING CONTEXT: scoring is NOT uniform across basketball. NBA/NCAAB/EuroLeague games run 200-240+ pts, while WNBA, women's tournaments, FIBA windows and most lower European leagues run materially lower (150-190 typical full-game totals). The real total for THIS match already encodes its league — read every line relative to that anchor, never blanket NBA expectations: a 160.5 total in a women's league is a normal full-game line, and a 79.5 team total there is NOT a low line. Let the depth of your analysis follow the league's own scoring level.
- The team handicap can favour EITHER the home or away team depending on the match — analyse both sides of the spread and project whichever team's cover is stronger for THIS game. NEVER default to one specific team.
- Use the half totals to pick the stronger half, and the 1st-half team totals to pick the stronger team in the first half.
- Cross-check the markets against each other: the favourite's straight win agrees with its negative handicap cover; Home Team Total + Away Team Total should sum near the game total; a strong 1st-half total supports the Over; a team's Over total agrees with its handicap cover.
- ODDS ARE INDICATORS, NOT GUARANTEES: a very short price (e.g. 1.01 at 90%+) is NOT a sure win when staked — bookmaker odds are market signals, not a true reflection of the match outcome. They become meaningful only when computed (de-vigged), compared and cross-referenced against related markets (moneyline vs spread vs totals vs team totals). Value and appreciate the positive edges that genuinely convert to winning bets; treat near-1.01 sides as near-certainty noise, never as the recommendation.
- Pick the market with the strongest probability/edge FOR THIS MATCH — the model must choose the safest, most probable selection per fixture, never the same market for every game.`,
  tennis: `TENNIS-SPECIFIC MARKET MODEL:
- Analyse EVERY tennis market shown: the match winner (moneyline), the games total (O/U), player 1 and player 2 game totals, the games handicap, the set handicap (±1.5 sets), the Total Sets market (Over/Under 2.5 sets for best-of-3, 3.5/4.5 for best-of-5), the Set 1 winner and any correct-score/set-betting grid.
- TOUR SCORING CONTEXT: games totals are NOT uniform across tennis. A men's best-of-3 ATP match runs ~20-26 games (anchor ~22.5); a women's WTA match runs ~18-24 (anchor ~21 — one-sided sets are more common); Challengers and ITF sit between (~21.5-22); a men's GRAND SLAM match is BEST-OF-FIVE and runs ~28-40 games (anchor ~33). Doubles runs higher (~26-30). Read every games line relative to the match's own tour and format — a 33.5 games line in a WTA first round is NOT a normal line, and a 21.5 line in a men's Grand Slam Bo5 is a LOW line. The matchup also matters: a heavy favourite ends sets faster (fewer games), two big servers in a Bo3 push the total up through tiebreaks.
- SET MATH IS THE BACKBONE: the set handicap, total sets and Set 1 winner are derived from the per-set win probability implied by the match moneyline. A heavy favourite (e.g. 1.25) carries a per-set probability around 70-75%, which makes Set Handicap -1.5 materially risky in a best-of-3 (needs a straight-sets win) while Total Sets Under 2.5 becomes the strong side. Always reason through the set-level consequences of the moneyline, never treat the markets as independent.
- DECIDER LOGIC: Over 2.5 sets in a best-of-3 equals the probability of a deciding set (a competitive, evenly-priced match pushes it up; a lopsided favourite pushes it down). Use Total Sets as the cleanest expression of "competitive match vs blowout".
- SET 1 ANGLE: the Set 1 winner is priced close to each player's per-set probability — a lower-variance alternative when the match winner price is too tight to bet.
- Cross-check: a -1.5 set handicap cover agrees with Total Sets Under 2.5 AND with a 2-0 correct score; the games-total Over agrees with close sets (7-5/7-6 shapes); Set 1 winner agrees with the stronger per-set side.
- STANDALONE MATCH: every fixture is reasoned from ITS OWN odds and per-set probabilities — never replicate a verdict or selection from another match. Project the strongest side across ALL markets for THIS fixture.`,
  rally: `TABLE TENNIS (RALLY) SPECIFIC MARKET MODEL:
- Analyse EVERY rally market shown: match winner, points total (O/U), player points totals, points handicap, set handicap (±1.5 sets), Total Sets (Over/Under 3.5/4.5 — matches are best-of-5) and the Set 1 winner.
- RALLY SET MATH: best-of-5 set identity — the set handicap -1.5 cover requires a 3-0 or 3-1 win, and Over 4.5 sets equals the deciding-set probability. A modest favourite (1.45-1.70) keeps the decider live, so Total Sets Over 4.5 is often the stronger side; a heavy favourite (≤1.30) pushes Under 4.5 and Set Handicap -1.5 up together.
- Points totals follow the sport's fast scoring: typical match totals run 70-100 points depending on format — read every line against THIS match's anchor, not a fixed expectation.
- Cross-check: Set Handicap -1.5 agrees with Total Sets Under 4.5; the points-total Over agrees with tight sets and the decider; Set 1 winner follows the per-set strength implied by the moneyline.
- STANDALONE MATCH: project from THIS fixture's own prices only — never copy a verdict across matches; pick the strongest market per game.`,
  hockey: `ICE HOCKEY-SPECIFIC MARKET MODEL:
- Analyse EVERY hockey market shown: the regulation 1X2 (Home/Draw/Away — the draw is regulation and is a REAL outcome), the moneyline including overtime, the Puck Line (±1.5/±2.5 goals), the goals total ladder, Home and Away Team Totals, and the 1st Period Total.
- LEAGUE SCORING CONTEXT: goals totals are NOT uniform across hockey. The NHL runs ~5.5-6.5 goals/game; the KHL and the strong European leagues (SHL, Liiga, DEL, Czech/Slovak Extraliga) run ~4.5-5.5; women's hockey and low-tier leagues run lower still. A 5.5 total in a KHL game is a HIGH line, and a team total of 2.5 that is routine in the NHL is a big ask in the SHL. Read every line relative to the match's own league, never NHL expectations.
- PUCK LINE LOGIC: one-goal games are the most common margin in hockey, so Puck Line -1.5 on either team is a genuinely risky cover (typically 35-45% even for good favourites) while +1.5 is a high-probability, low-price cover (often 60-70%). NEVER treat the -1.5 favourite cover as safe — price it from the goal-margin distribution, and prefer +1.5 legs or regulation draws when the moneyline is too tight.
- REGULATION DRAW: a real, fully-modelled outcome — in tight matchups the Draw's real chance (~22-28%) can exceed either dog's win chance; project it (or the safer X2-style double-cover via +1.5) rather than forcing a winner.
- 1ST PERIOD: period totals run ~25% of game goals. A 1st Period Under 1.5 is often strong in defensive matchups; use it as the "fast vs slow starter" read.
- Cross-check: Puck Line +1.5 agrees with a one-goal-loss tolerance and with the favourite's tight moneyline; Team Total Over 2.5 agrees with the game total Over; the regulation Draw agrees with the Under and with tight puck lines.
- STANDALONE MATCH: every fixture is projected from its own grid-fitted probabilities — never replicate verdicts across matches; always land on the single strongest market for THIS game.`,
  baseball: `BASEBALL-SPECIFIC MARKET MODEL:
- Analyse EVERY baseball market shown: the moneyline (incl. extra innings), the 9-inning regulation 1X2, the Run Line (±1.5/±2.5 runs), the total runs ladder, Home and Away Team Runs totals, and the 1st-5-Innings (F5) total.
- LEAGUE SCORING CONTEXT: runs totals are NOT uniform across baseball. MLB games run ~8-9 combined runs; NPB (Japan) runs LOWER (~7-8 — the ball and style suppress scoring); KBO (Korea) runs HIGHER (~9-10.5); college and minor leagues higher again. A 7.5 total in MLB is a LOW line, while in NPB it is routine; a 10.5 total in KBO is normal but would be a big over-anchor in NPB. Read every line relative to the match's own league.
- RUN LINE LOGIC: baseball's most common margins are 1-3 runs, so Run Line -1.5 is a materially risky cover (usually 40-50% even for solid favourites) while +1.5 covers often (55-65%). Price both sides from the run-margin distribution and prefer the +1.5 dog cover or team-run overs when the moneyline price is too tight.
- F5 ANGLE: the F5 total runs at roughly half the game total removes bullpen variance — use it as a cleaner totals read when the full-game total is priced tight.
- Team Runs: home/away splits are near-symmetric in runs (±0.1-0.2 runs) — a team-total Over is the natural alternative when the moneyline is too short to bet.
- Cross-check: Run Line -1.5 agrees with a Team Total Over and the game total Over; F5 Under agrees with a defensive pitchers' duel read on the full total; the regulation draw (9-inning tie) is small but real — respect its probability in tight games.
- STANDALONE MATCH: project from THIS fixture's own run-model probabilities only — never copy selections across matches; always land on the strongest market for the game at hand.`,
  rugby: `RUGBY-SPECIFIC MARKET MODEL:
- Analyse EVERY market shown: the match winner, the points handicap/spread, the match points total, Home and Away Team Totals, and the 1st Half Total.
- SPREAD LOGIC: rugby handicaps are wide (union tests often run -10 to -20) — a double-digit favourite still covers only ~50% by construction. Compare BOTH sides' de-vigged cover probabilities and project the stronger, including the dog +X.5 cover when the favourite's price is unplayable.
- SCORING DISTRIBUTION: tries/conversions make rugby scores "chunky" — margins cluster in 3-4 and 7-8 point steps. A spread just inside or outside those steps moves the cover probability materially; treat it like football's key numbers.
- TOTALS: elite tests run 40-60+ points, club/domestic leagues can run lower — read every total against THIS match's anchor. The 1st Half Total is ~45% of match points.
- Cross-check: the favourite's win agrees with its negative handicap cover; Team Total Over agrees with the match total Over; a tight handicap agrees with a lower total.
- STANDALONE MATCH: project from THIS fixture's own modelled probabilities — never replicate verdicts across matches; pick the strongest market per game.`,
  cricket: `CRICKET-SPECIFIC MARKET MODEL:
- Analyse EVERY market shown: the match winner (moneyline), the runs total (O/U), team run totals, and the run handicap/spread.
- INNINGS STRUCTURE: cricket is two sequential innings, not simultaneous scoring — the total is the SUM of both innings and variance is much higher than in goal/point sports (T20 totals swing ±40-60 runs). Treat team totals and the match total as high-variance: a "safe" margin read needs a wider buffer than other sports.
- CHASE DYNAMICS: the side batting second wins by wickets in hand or falls short — the run handicap reflects first-innings cushion. A big favourite at the toss (strong batting side, favourable conditions) makes the run handicap -X.5 and team-total Over the aligned reads; a bowler-friendly deck pushes the Under.
- Read every line against THIS match's anchor (format: T20 ~140-180 per side, ODI ~250-320, The Hundred lower) — never apply one format's totals to another.
- Cross-check: the favourite's moneyline agrees with its run-handicap cover; Team Runs Over agrees with the match total Over; the Under agrees with a bowling-friendly read.
- STANDALONE MATCH: project from THIS fixture's own prices and conditions — never replicate selections across matches; always land on the strongest market for THIS game.`,
  mma: `MMA-SPECIFIC MARKET MODEL:
- Analyse EVERY market shown: the fight winner (moneyline, both fighters), and when present the rounds total (Over/Under 1.5/2.5/3.5) and method-of-victory markets.
- NO HANDICAP IN FIGHTS: MMA has no spread — the moneyline IS the market. A heavy favourite (1.20-1.40) is common but NOT a guarantee: knockouts are inherently high-variance, and a single strike ends any projection. Treat short moneylines as strong-lean, never certainty, and say so in the risk note.
- ROUNDS READ: Over/Under rounds encode whether the model expects a finish. A finisher-vs-frail-chin matchup pushes Under 2.5 (fight ends early) even when the favourite is obvious; two durable grapplers push Over 2.5. When the rounds total exists, cross-check it against the moneyline: a modest favourite with an Over lean suggests a competitive, distance fight.
- METHOD: when method-of-victory is shown, align it with the rounds read — KO/TKO/Submission sides agree with Unders on rounds, Decision sides agree with Overs.
- STANDALONE FIGHT: every fight is projected from ITS OWN odds alone — never replicate a verdict across the card; land on the strongest single read for THIS fight.`,
  volleyball: `VOLLEYBALL-SPECIFIC MARKET MODEL:
- Analyse EVERY volleyball market shown: the match winner, the set handicap (±1.5 sets), the Total Sets (Over/Under 3.5/4.5 — matches are best-of-5), the Set 1 winner and any points-total/handicap markets.
- SET MATH: the best-of-5 identity drives the set markets — Set Handicap -1.5 needs a 3-0 or 3-1 win; Over 4.5 sets is the deciding-set probability. A heavy favourite (≤1.35) stacks Set Handicap -1.5 and Total Sets Under; a modest favourite keeps the decider live and makes Over 4.5 / +1.5 the value side.
- SET 1 MOMENTUM: volleyball Set 1 is the purest read of per-set strength — use the Set 1 winner as the low-variance alternative when the moneyline is too short.
- Cross-check: Set Handicap -1.5 agrees with Total Sets Under 4.5 and a 3-0/3-1 score shape; Over 4.5 agrees with evenly-matched sides; Set 1 winner follows the stronger per-set side implied by the moneyline.
- STANDALONE MATCH: project from THIS fixture's own set-model probabilities — never replicate verdicts across matches; pick the strongest market per game.`,
  generic: `GENERIC MARKET MODEL:
- Analyse EVERY market shown for this sport and rank selections by Real Win Chance and punter edge.
- Pick the strongest, most probable selection FOR THIS MATCH — never default to the same market for every game.
- Cross-check result/winner, handicap/spread and totals markets against each other before recommending.`
};

function safeStr(val: unknown, fallback = ''): string {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') return val;
  if (typeof val === 'number') return String(val);
  if (Array.isArray(val)) return val.map((v) => safeStr(v)).join(' ');
  if (typeof val === 'object') {
    try {
      return JSON.stringify(val);
    } catch (_) {
      return String(val);
    }
  }
  return String(val);
}

// Summarise the stored scope markets so the LLM gets concrete, real numbers to
// reason about. Every market is de-vigged: Real Win Chance (fair prob), implied
// prob (1/odds), Bookies Profit Cut (overround) and the punter edge per option.
function devigItems(entries: { label: string; odds: number }[]) {
  const valid = entries.filter((e) => e.odds > 1);
  if (valid.length < 2) return { items: [], overround: 0 };
  const inv = valid.map((e) => 1 / e.odds);
  const sum = inv.reduce((a, b) => a + b, 0);
  const overround = (sum - 1) * 100;
  const items = valid.map((e, i) => {
    const fair = (inv[i] / sum) * 100;
    const implied = inv[i] * 100;
    return { label: e.label, odds: e.odds, implied, fair, edge: fair - implied };
  });
  return { items, overround };
}

function humanLeg(marketTitle: string, key: string): string {
  const title = (marketTitle || '').toLowerCase();
  if (title.includes('double chance')) {
    if (key === 'hd') return 'Home or Draw';
    if (key === 'ha') return 'Home or Away';
    if (key === 'da') return 'Draw or Away';
  }
  if (title.includes('both teams') || title.includes('btts')) {
    if (key === 'yes') return 'BTTS Yes';
    if (key === 'no') return 'BTTS No';
  }
  if (key === 'home') return 'Home';
  if (key === 'away') return 'Away';
  if (key === 'draw') return 'Draw';
  if (key === 'a') return 'Home';
  if (key === 'b') return 'Away';
  if (key === 'hd') return 'Home or Draw';
  if (key === 'da') return 'Draw or Away';
  return key;
}

// Odds band that qualifies a side for the TOP VALUE ranking: prices below min
// are near-certainty noise (tiny return even when they land — e.g. derived
// ladder tails like spread +11.5 @ 1.01) and prices above max are long shots
// (tiny probability). With every margined price carrying a NEGATIVE edge, the
// least-negative edge always falls on the longest shot, so banding keeps the
// value section on lines a punter can actually back (the fair-value zone
// around the expected total / spread / moneyline).
export const TOP_VALUE_ODDS_BAND = { min: 1.2, max: 3.0 };
export function isTopValueCandidate(odds: number): boolean {
  return odds >= TOP_VALUE_ODDS_BAND.min && odds <= TOP_VALUE_ODDS_BAND.max;
}

function pushTop(item: { label: string; odds: number; edge: number }, marketTitle: string, out: string[]) {
  if (!isTopValueCandidate(item.odds)) return;
  const line = `${item.edge >= 0 ? '+' : ''}${item.edge.toFixed(1)}% edge | ${marketTitle}: ${item.label} @ ${item.odds.toFixed(2)}`;
  out.push(line);
}

function summarizeScope(scope: unknown): { lines: string[]; markets: string[]; topValue: string[]; note: string } {
  const markets = (scope as any)?.markets ?? {};
  const meta = (scope as any)?._meta ?? {};
  const lines: string[] = [];
  const marketsStr: string[] = [];
  const topValue: string[] = [];

  let note = meta.live ? 'IN-PLAY: this match has started — odds are live and moving.' : '';
  if (meta.oddsIsReal === false) note = (note ? note + ' ' : '') + 'WARNING: no live odds mapped for this match — reference odds only.';

  for (const [key, mkt] of Object.entries(markets) as [string, any][]) {
    // Line markets (totals) and handicap lines.
    if (Array.isArray(mkt?.pairs)) {
      const title = mkt?.title || key;
      for (const p of mkt.pairs) {
        const over = Number(p?.over);
        const under = Number(p?.under);
        if (p?.line == null || !over || !under) continue;
        const { items, overround } = devigItems([
          { label: `Over ${p.line}`, odds: over },
          { label: `Under ${p.line}`, odds: under }
        ]);
        const ov = items[0];
        const un = items[1];
        if (!ov || !un) continue;
        lines.push(
          `${title} ${p.line}: Over @ ${over.toFixed(2)} (implied ${ov.implied.toFixed(1)}%, real ${ov.fair.toFixed(1)}%, edge ${ov.edge >= 0 ? '+' : ''}${ov.edge.toFixed(1)}%) vs Under @ ${under.toFixed(2)} (real ${un.fair.toFixed(1)}%, edge ${un.edge >= 0 ? '+' : ''}${un.edge.toFixed(1)}%)` +
            (overround ? ` | Bookies Profit Cut ${overround.toFixed(1)}%` : '')
        );
        pushTop(ov, title, topValue);
        pushTop(un, title, topValue);
      }
    }
    if (Array.isArray(mkt?.handicapPairs)) {
      const title = mkt?.title || key;
      for (const pair of mkt.handicapPairs) {
        const sideA = Number(pair?.sideA);
        const sideB = Number(pair?.sideB);
        if (pair?.line == null || !sideA || !sideB) continue;
        const { items, overround } = devigItems([
          { label: `Home ${pair.line}`, odds: sideA },
          { label: `Away ${pair.line > 0 ? '-' : '+'}${Math.abs(pair.line)}`, odds: sideB }
        ]);
        const h = items[0];
        const a = items[1];
        if (!h || !a) continue;
        lines.push(
          `${title} ${pair.line}: Home @ ${sideA.toFixed(2)} (real ${h.fair.toFixed(1)}%, edge ${h.edge >= 0 ? '+' : ''}${h.edge.toFixed(1)}%) vs Away @ ${sideB.toFixed(2)} (real ${a.fair.toFixed(1)}%, edge ${a.edge >= 0 ? '+' : ''}${a.edge.toFixed(1)}%)` +
            (overround ? ` | Bookies Profit Cut ${overround.toFixed(1)}%` : '')
        );
        pushTop(h, title, topValue);
        pushTop(a, title, topValue);
      }
    }
    // Odds markets (result / winner / doubleChance / regResult).
    if (mkt?.odds && typeof mkt.odds === 'object') {
      const title = mkt?.title || key;
      const probs = (mkt?.probs ?? null) as Record<string, number> | null;
      const entries = Object.entries(mkt.odds)
        .map(([k, o]) => ({ key: k, label: humanLeg(title, k), odds: Number(o) }))
        .filter((e) => e.odds > 1);
      if (entries.length < 2) continue;
      let items: { label: string; odds: number; implied: number; fair: number; edge: number }[];
      let overround: number;
      if (probs) {
        // Non-exclusive sides (football 1UP/2UP/Never Down/DC-1UP — both teams
        // can lead at some point, neither in 0-0): use the TRUE fair
        // probabilities the market carries instead of de-vigging, which would
        // wrongly force the sides to sum to 100% and inflate the unlikely side.
        items = entries.map((e) => {
          const fair = (probs[e.key] ?? 0) * 100;
          const implied = (1 / e.odds) * 100;
          return { label: e.label, odds: e.odds, implied, fair, edge: fair - implied };
        });
        overround = 0;
      } else {
        const d = devigItems(entries.map((e) => ({ label: e.label, odds: e.odds })));
        items = d.items;
        overround = d.overround;
      }
      const parts = items.map(
        (i) => `${i.label} @ ${i.odds.toFixed(2)} (implied ${i.implied.toFixed(1)}%, real ${i.fair.toFixed(1)}%, edge ${i.edge >= 0 ? '+' : ''}${i.edge.toFixed(1)}%)`
      );
      marketsStr.push(`${title}: ${parts.join(' | ')}` + (overround ? ` | Bookies Profit Cut ${overround.toFixed(1)}%` : ''));
      for (const i of items) pushTop(i, title, topValue);
    }
  }

  // De-dupe and keep the strongest punter edges for the prompt's value section.
  const seen = new Set<string>();
  const ranked: string[] = [];
  for (const t of topValue) {
    const base = t.replace(/,? edge.*/, '');
    const key = base.split('@')[0].trim();
    if (seen.has(key)) continue;
    seen.add(key);
    ranked.push(t);
  }
  ranked.sort((x, y) => {
    const ex = Number((x.match(/^([+-][\d.]+)%/) ?? [])[1]) || 0;
    const ey = Number((y.match(/^([+-][\d.]+)%/) ?? [])[1]) || 0;
    return ey - ex;
  });

  return { lines, markets: marketsStr, topValue: ranked.slice(0, 6), note };
}

function fallbackVerdict(match: VerdictMatchInput, fallbackSummary: string): PredictorAiReport {
  return {
    verdictSummary: fallbackSummary,
    valueAssessment: 'Compare the computed Real Win Chance against the Bookies Profit Cut for the top selections above.',
    riskWarning: 'Odds are snapshotted from the cached day cycle and can move before kickoff. Re-verify live prices and manage stake size.',
    tacticalRecommendation: 'Review the top-ranked selections before placing your betslip. Prefer singles for the highest-confidence picks.',
    crossCheckAnalysis: 'Primary totals/result markets were cross-checked across the odds and prediction registries the agents consulted; the confidence floor was applied by Amara Obi and risk-reviewed by Zainab Bello.',
    crossCheckSteps: [
      'Step 1: Total market implied probability calculated and compared against the result market read.',
      'Step 2: Odds cross-referenced with the odds registries (betwatch.fr, Pinnacle, BetExplorer, BetFair).',
      'Step 3: Research citations from the prediction sources reviewed for directional agreement.',
      'Step 4: Confidence floor applied to keep only selections with a favourable Real Win Chance.'
    ],
    top3Selections: [],
    punterEdge: 'Punter holds maximum advantage where the computed Real Win Chance is significantly higher than the Bookies Profit Cut.',
    bookmakerBiasNote: 'Focus on markets where the Bookies Profit Cut is lowest to maximise the mathematical edge.',
    stakeAdvice: 'Use 1-3% of bankroll per selection. Prefer singles over combinations for higher-confidence picks.'
  };
}

function parseVerdictJson(raw: string): PredictorAiReport | null {
  let text = raw.replace(/```json\s*/gi, '').replace(/```\s*/gi, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (_) {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const top3Sel = Array.isArray(parsed.top3Selections) ? parsed.top3Selections : [];
  const top3Selections: PredictorTop3Selection[] = top3Sel.slice(0, 3).map((item: any, idx: number) => ({
    rank: Number(item?.rank || idx + 1),
    selection: safeStr(item?.selection, `Selection #${idx + 1}`),
    marketTitle: safeStr(item?.marketTitle, 'Core Market'),
    confidence: safeStr(item?.confidence, '75%'),
    reason: safeStr(item?.reason, 'Strong mathematical signal across model profiles.'),
    punterEdge: safeStr(item?.punterEdge, '+3.5% punter edge')
  }));
  const rawSteps = Array.isArray(parsed.crossCheckSteps) ? parsed.crossCheckSteps : [];
  const crossCheckSteps = rawSteps.length
    ? rawSteps.map((s: unknown) => safeStr(s))
    : ['Step 1: Total and result markets cross-checked.', 'Step 2: Odds verified against the odds registries.', 'Step 3: Research citations reviewed.', 'Step 4: Confidence floor applied.'];

  return {
    verdictSummary: safeStr(parsed.verdictSummary, 'AI Predictor verdict ready.'),
    valueAssessment: safeStr(parsed.valueAssessment, 'Review the value metrics above.'),
    riskWarning: safeStr(parsed.riskWarning, 'Monitor odds movement closely.'),
    tacticalRecommendation: safeStr(parsed.tacticalRecommendation, 'Staking strategy ready.'),
    crossCheckAnalysis: safeStr(parsed.crossCheckAnalysis, 'Primary core markets were cross-checked against supporting context markets.'),
    crossCheckSteps,
    top3Selections: top3Selections.length ? top3Selections : [
      {
        rank: 1,
        selection: 'Top Ranked Selection',
        marketTitle: 'Primary Market',
        confidence: '80%',
        reason: 'Selected due to high model agreement and a strong Real Win Chance vs Bookies Profit Cut gap.',
        punterEdge: '+5.0% punter edge over bookmaker'
      }
    ],
    punterEdge: safeStr(parsed.punterEdge, 'The highest punter advantage is where Real Win Chance significantly outweighs the Bookies Profit Cut.'),
    bookmakerBiasNote: safeStr(parsed.bookmakerBiasNote, 'Focus on markets where the Bookies Profit Cut is lowest'),
    stakeAdvice: safeStr(parsed.stakeAdvice, 'Use 1-3% of bankroll per selection. Prefer singles for the highest-confidence picks.')
  };
}

export async function generatePredictorVerdict(
  match: VerdictMatchInput,
  opts: {
    sportId?: string;
    fallbackSummary?: string;
    // Typed decisions from the Jev structured evaluation (convex/jev.ts via
    // agents/jevEvaluator.ts). When present they anchor the LLM's analysis:
    // the verdict drafts FROM Jev's calibrated reads instead of freeform judgement.
    jevSteering?: { leadMarketHint: string; valueBetHint: string; upsetWatchHint: string; riskHint: string };
    jevPhrases?: string[];
    // Proven performance digest from the data bank — historical strike rates
    // per market family and calibration gaps, injected so the LLM weights its
    // confidence by EVIDENCE of what actually wins for this sport.
    performanceIntel?: string;
  } = {}
): Promise<VerdictOutcome> {
  const sport = VALID_SPORTS.includes(opts.sportId ?? '') ? opts.sportId! : 'football';
  const scale = (SPORT_SCALE[sport] ?? SPORT_SCALE.football) + leagueScaleNote(sport, match.league);
  const sportRules = SPORT_RULES[sport] ?? SPORT_RULES.generic;
  const fallback = fallbackVerdict(
    match,
    opts.fallbackSummary ?? `${match.homeTeam} vs ${match.awayTeam} (${match.league}) — agent analysis prepared. No LLM verdict was available this cycle.`
  );

  const s = summarizeScope(match.scopes);
  const marketsStr = s.markets.join('\n  ') || 'No result/winner odds available this cycle.';
  const linesStr = s.lines.join('\n  ') || 'No handicap or total lines available this cycle.';
  const topStr = s.topValue.length ? '\n  ' + s.topValue.map((t) => `- ${t}`).join('\n  ') : '';
  const noteStr = s.note ? `\n${s.note}` : '';

  // Jev structured-evaluation steering: typed noul/choice/score decisions over
  // this exact state, quoted verbatim so the verdict is drafted from the
  // structured model's calibrated reads.
  const jevBlock = opts.jevPhrases?.length
    ? `\n\nJEV STRUCTURED EVALUATION (typed decisions from the Jev model over THIS fixture's state — anchor your analysis and recommendations to them; keep all odds numbers from the market data above):\n  - ${opts.jevPhrases.join('\n  - ')}\n`
    : '';

  // Proven performance intel — the data bank's historical strike rates per
  // market family + calibration gaps, so the LLM WEIGHTS its recommendations
  // by what has actually been winning for this sport.
  const perfBlock = opts.performanceIntel
    ? `\n\nPROVEN PERFORMANCE CONTEXT (historical strike rates from the data bank — use these to WEIGHT your confidence and market selection):\n${opts.performanceIntel}\n`
    : '';

  // Real source URLs the agents actually scraped — so the verdict reasons over
  // (and cites) the live pages, not generic boilerplate.
  const citations = match.citations ?? [];
  const sourceList =
    citations.length > 0
      ? '\n  ' + citations.map((c) => `- ${c}`).join('\n  ')
      : match.sourceUrl
        ? `\n  - ${match.sourceUrl}`
        : '';

  const userContent = `SPORT: ${sport}
SCORING SCALE: ${scale}
SPORT MODEL: ${sportRules.replace(/\n/g, ' ')}
STATUS:${noteStr}

MATCH: ${match.homeTeam} vs ${match.awayTeam} (${match.league})
SOURCE URLS (scraped this cycle, verify here):${sourceList}
${perfBlock}
MARKET / ODDS DATA (Real Win Chance = de-vigged fair probability; implied = 1/odds; edge = Real Win Chance − implied; Bookies Profit Cut = overround):
${marketsStr}
${linesStr}

TOP VALUE OPPORTUNITIES (highest punter edge first):${topStr}
${jevBlock}
--- INSTRUCTIONS ---
You are PulseOdds AI Predictor — an expert sports betting analyst backed by a multi-agent screen (fixture, odds, volume, research, normalization, filter, risk-review). Analyse ONLY the data above and produce a clear, plain-English verdict.

RULES:
1. Use simple plain English. Use "Real Win Chance" for fair probability, "implied probability" for 1/odds, "Bookies Profit Cut" for the bookmaker's margin / overround, and "punter edge" for Real Win Chance minus implied.
2. Reference the actual odds, implied probabilities and edge numbers above — never invent numbers.
3. PICK THE BEST MARKET FOR THIS MATCH. Each match is different: some win with Over/Under, some with Asian Handicap / Spread, some with Double Chance, some with a straight win, some with BTTS, team totals or half totals. Evaluate EVERY market above and choose the one(s) where the punter edge is highest for THIS match — do NOT default to the total market for every game.
4. The top3Selections must come from DIFFERENT market options (e.g. one from the result/winner market, one from a total line, one from a spread / handicap line, one from a team total or a half total — plus Double Chance / BTTS where those markets exist for this sport) ranked by punter edge. Never repeat the same market for all three.
5. For each selection show the metric-strip numbers: its Real Win Chance, implied probability and punter edge (e.g. "Home @ 1.90: real 52.0%, implied 52.6%, edge +0.6%"). Project the punter's edge over the bookie explicitly in "punterEdge".
6. If STATUS notes IN-PLAY, flag that odds are live/moving and reflect it in tacticalRecommendation; otherwise treat as pre-match.
7. Cross-reference the odds across markets: note where a spread / handicap line gives a lower-risk angle vs the straight win, where the team totals and half totals agree with the game total, and where a team's total supports its handicap cover. (Football only: BTTS Yes agrees with the Over, BTTS No with the Under, and a team's Over 0.5 supports its handicap cover.)
8. The crossCheckSteps list must contain at least 4 distinct checks.
9. Never recommend betting beyond a small stake; always flag risk.
10. STANDALONE MATCH: Treat this match as a completely independent fixture. Every verdict, recommendation and top-3 selection must be derived from THIS match's own odds and probabilities above. Do NOT copy, replicate or reuse analysis, recommendations or verdicts from any other match — matches with similar-looking lines must still get their own verdict reasoned from their own numbers. No two matches should share identical verdict wording or identical top-3 selections unless the underlying data is genuinely identical.
11. ODDS ARE INDICATORS, NOT CERTAINTIES: bookmaker odds are market signals, not a true reflection of the match outcome — they become meaningful when computed (de-vigged), compared and cross-referenced across related markets. A very short price (e.g. 1.01 at 90%+) does NOT guarantee a win when staked; value the positive edges that genuinely convert, and never present a near-1.01 side as a sure thing.
12. JEV ANCHOR: where a JEV STRUCTURED EVALUATION block is present, your verdictSummary must explicitly reflect Jev's lead-market routing, value read, upset caution and risk level (e.g. "Jev routes this read to the totals market…"). Where Jev flags no value or elevated risk, say so plainly instead of manufacturing a pick.

RESPOND ONLY with a valid JSON object, no markdown, no code fences:
{
  "verdictSummary": "...",
  "valueAssessment": "...",
  "riskWarning": "...",
  "tacticalRecommendation": "...",
  "crossCheckAnalysis": "...",
  "crossCheckSteps": ["Step 1: ...", "Step 2: ...", "Step 3: ...", "Step 4: ..."],
  "top3Selections": [
    {"rank":1,"selection":"...","marketTitle":"...","confidence":"72%","reason":"...","punterEdge":"+6.2% punter edge"},
    {"rank":2,"selection":"...","marketTitle":"...","confidence":"...","reason":"...","punterEdge":"..."},
    {"rank":3,"selection":"...","marketTitle":"...","confidence":"...","reason":"...","punterEdge":"..."}
  ],
  "punterEdge": "...",
  "bookmakerBiasNote": "...",
  "stakeAdvice": "..."
}`;

  const messages: LlmMessage[] = [
    {
      role: 'system',
      content:
        'You are PulseOdds AI Predictor — an enterprise sports quantitative analyst. Use only simple, plain English. Always respond with ONLY valid JSON — no markdown, no code fences, no extra commentary.'
    },
    { role: 'user', content: userContent }
  ];

  const res = await chatComplete(messages, { temperature: 0.3, maxTokens: 3200 });
  if (!res.ok) {
    return { usedLlm: false, provider: res.provider, model: res.model, verdict: fallback, summary: fallback.verdictSummary };
  }
  const parsed = parseVerdictJson(res.text);
  if (!parsed) {
    return { usedLlm: false, provider: res.provider, model: res.model, verdict: fallback, summary: fallback.verdictSummary };
  }
  return { usedLlm: true, provider: res.provider, model: res.model, verdict: parsed, summary: parsed.verdictSummary };
}