// Bridge between a cached PulseOdds pick and the E-WIN consensus layer.
//
// The AI Predictor still publishes the deterministic engine probability
// (`engine.ts`). CaveBettor and PuntersEdge add independent forecasts for the
// same fixture; `consensusForPick` fuses all three through
// `ewinModels.blendForecasts`, so a card can show:
//   • the fused probability and how far it moved,
//   • which models voted and how closely they agreed,
//   • the confidence tier the ensemble earned.
//
// When a peer has no forecast for a market the original pick passes through
// untouched — the consensus layer is additive, never a silent downgrade.

import type { Pick } from './engine';
import {
  DEFAULT_WEIGHTS,
  blendForecasts,
  clampProbability,
  parseResultLabel,
  parseTotalLabel,
  pct,
  type BlendResult,
  type EwinSourceId,
  type EwinTier,
  type EwinWeights,
  type SourceForecast
} from './ewinModels';
import type { PredictorMatch, PredictorSportId } from './predictorTypes';

export type EwinPeerId = 'cavebettor' | 'puntersedge';

export const EWIN_PEERS: { id: EwinPeerId; name: string; url: string; accent: string }[] = [
  { id: 'cavebettor', name: 'CaveBettor', url: 'https://cavebettor.ewinproject.org', accent: '#34d399' },
  { id: 'puntersedge', name: 'PuntersEdge', url: 'https://puntersedge.ewinproject.org', accent: '#f59e0b' }
];

export interface EwinPeerForecast {
  homeWin?: number;
  draw?: number;
  awayWin?: number;
  /** Main total line and its two-way split. */
  totalLine?: number;
  over?: number;
  under?: number;
  bttsYes?: number;
  confidence?: number;
  capturedAt?: number;
  modelVersion?: string;
  /** Optional per-market probabilities keyed by a normalised market label. */
  markets?: Record<string, number>;
}

export interface EwinSignal {
  sportId: PredictorSportId;
  dayKey: string;
  matchId: string;
  /** Normalised "home|away" key from the bridge, used when ids differ. */
  teamKey?: string;
  homeTeam?: string;
  awayTeam?: string;
  peers: Partial<Record<EwinPeerId, EwinPeerForecast>>;
  updatedAt: number;
  weightVersion?: string;
}

export interface ConsensusPick extends Pick {
  /** Original engine probability before fusion (0–1). */
  baseProbability?: number;
  /** Fused probability (0–1) — falls back to the engine value. */
  consensusProbability: number;
  /** Percentage-point movement caused by the peer models. */
  deltaPct: number;
  consensusTier: EwinTier;
  consensusBand: string;
  agreement: number;
  confidencePct: number;
  /** Models that voted on this selection. */
  sources: { source: EwinSourceId; probability: number }[];
  consensusNote: string;
}

function peerForecastForPick(
  pick: Pick,
  signal: EwinSignal,
  match: { homeTeam: string; awayTeam: string }
): SourceForecast[] {
  const out: SourceForecast[] = [];
  const home = match.homeTeam;
  const away = match.awayTeam;
  const text = `${pick.marketTitle} ${pick.label}`;

  for (const peerId of EWIN_PEERS.map((p) => p.id)) {
    const peer = signal.peers?.[peerId];
    if (!peer) continue;
    let probability: number | undefined;

    // A peer may publish an explicit per-market probability map — trust it
    // first because it removes all label guessing.
    const explicit = peer.markets?.[`${pick.marketId}:${pick.label}`] ?? peer.markets?.[pick.label];
    if (Number.isFinite(explicit)) probability = explicit;

    if (probability === undefined) {
      const total = parseTotalLabel(text);
      if (total && Number.isFinite(peer.totalLine) && Math.abs(peer.totalLine! - total.line) <= 0.26) {
        probability = total.side === 'over' ? peer.over : peer.under;
      }
    }

    if (probability === undefined && /btts|both teams/i.test(text)) {
      probability = peer.bttsYes;
    }

    if (probability === undefined) {
      const result = parseResultLabel(text, home, away);
      if (result === 'home') probability = peer.homeWin;
      else if (result === 'draw') probability = peer.draw;
      else if (result === 'away') probability = peer.awayWin;
    }

    if (Number.isFinite(probability)) {
      out.push({
        source: peerId,
        probability: clampProbability(probability!),
        capturedAt: peer.capturedAt,
        brier: undefined
      });
    }
  }
  return out;
}

export function consensusForPick(
  pick: Pick,
  signal: EwinSignal | null | undefined,
  match: { homeTeam: string; awayTeam: string },
  weights: EwinWeights = DEFAULT_WEIGHTS
): ConsensusPick {
  const base = clampProbability(pick.probability);
  const forecasts: SourceForecast[] = [{ source: 'pulseodds', probability: base }];
  if (signal) forecasts.push(...peerForecastForPick(pick, signal, match));

  const blend: BlendResult = blendForecasts(forecasts, {
    weights,
    // The published engine probability already embeds the market price; the
    // fusion only needs the models, so the market prior is switched off here.
    marketWeight: 0
  });

  const usable = forecasts.length > 1 ? blend.probability : base;
  return {
    ...pick,
    baseProbability: base,
    consensusProbability: usable,
    deltaPct: Math.round((usable - base) * 1000) / 10,
    consensusTier: forecasts.length > 1 ? blend.tier : 'reference',
    consensusBand: blend.band,
    agreement: blend.agreement,
    confidencePct: forecasts.length > 1 ? blend.confidencePct : 0,
    sources: blend.sources.map((s) => ({ source: s.source, probability: s.probability })),
    consensusNote: forecasts.length > 1 ? blend.reason : 'PulseOdds engine only — no peer forecast for this market yet.'
  };
}

export function consensusPicks(
  picks: Pick[],
  signal: EwinSignal | null | undefined,
  match: { homeTeam: string; awayTeam: string },
  weights: EwinWeights = DEFAULT_WEIGHTS
): ConsensusPick[] {
  return picks
    .map((p) => consensusForPick(p, signal, match, weights))
    .sort((a, b) => b.consensusProbability - a.consensusProbability);
}

/** Human-readable badge for a tier. */
export function tierLabel(tier: EwinTier): string {
  switch (tier) {
    case 'elite':
      return 'Elite consensus';
    case 'strong':
      return 'Strong consensus';
    case 'lean':
      return 'Lean consensus';
    default:
      return 'Reference only';
  }
}

export function tierColor(tier: EwinTier): string {
  switch (tier) {
    case 'elite':
      return '#a3e635';
    case 'strong':
      return '#22d3ee';
    case 'lean':
      return '#fbbf24';
    default:
      return '#94a3b8';
  }
}

/** Compact summary for the predictor header strip. */
/** Must match `teamKeyOf` in convex/ewinBridge.ts exactly. */
export function teamKeyOf(home: string, away: string): string {
  const norm = (value: string) =>
    String(value ?? '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  return `${norm(home)}|${norm(away)}`;
}

export function signalSummary(signal: EwinSignal | null | undefined, match: PredictorMatch): string {
  if (!signal) return 'E-WIN peers have not published a forecast for this fixture yet.';
  const peers = EWIN_PEERS.filter((p) => signal.peers?.[p.id]);
  if (!peers.length) return 'E-WIN peers have not published a forecast for this fixture yet.';
  const names = peers.map((p) => p.name).join(' + ');
  return `${names} forecast fused for ${match.homeTeam} vs ${match.awayTeam}.`;
}

export { pct };
