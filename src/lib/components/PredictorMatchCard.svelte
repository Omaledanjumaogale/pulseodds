<script lang="ts">
  import { Trophy, Clock3, ShieldCheck, TrendingUp, Check, ChevronDown, BarChart3, Gauge, X, Sparkles, ExternalLink, CheckCircle2, XCircle, MinusCircle } from '@lucide/svelte';
  import { gradeSelection, type PredictorSportId, type SelectionGrade } from '$lib/predictorTypes';
  import type { PredictorMatch } from '$lib/predictorTypes';
  import { DEFAULT_CONFIDENCE_FLOOR } from '$lib/predictorTypes';
  import { analyzeScope, type ScopeState, type Analysis, type Pick } from '$lib/engine';
  import { positiveDecisions, expectedTotalDecision } from '$lib/marketDecision';
  import { formatWAT } from '$lib/watTime';
  import { displayLeague } from '$lib/leagueCountries';
  import PredictorMatchStats from './PredictorMatchStats.svelte';
  import { generateGreatMindsDebate } from '$lib/greatMindsEngine';
  import PredictorVerdictPanel from './PredictorVerdictPanel.svelte';
  import { consensusPicks, tierColor, tierLabel, type EwinSignal } from '$lib/ewinConsensus';
  import { DEFAULT_WEIGHTS, type EwinWeights } from '$lib/ewinModels';

  let {
    match,
    analysis = null as Analysis | null,
    qualifying = [] as Pick[],
    insight = null as any,
    accent = '#22d3ee',
    expanded = false,
    selectable = false,
    selected = false,
    disabled = false,
    inPlay = false,
    finished = false,
    finalScore = null as string | null,
    sport = null as PredictorSportId | null,
    showFullCta = true,
    consensusSignal = null as EwinSignal | null,
    consensusWeights = null as EwinWeights | null,
    onSelect = () => {},
    onClick = () => {}
  }: {
    match: PredictorMatch;
    analysis?: Analysis | null;
    qualifying?: Pick[];
    insight?: any;
    accent?: string;
    expanded?: boolean;
    selectable?: boolean;
    selected?: boolean;
    disabled?: boolean;
    inPlay?: boolean;
    finished?: boolean;
    finalScore?: string | null;
    sport?: PredictorSportId | null;
    showFullCta?: boolean;
    /** Merged CaveBettor/PuntersEdge forecast for this fixture, when published. */
    consensusSignal?: EwinSignal | null;
    /** Promoted ensemble weights (falls back to the prior blend). */
    consensusWeights?: EwinWeights | null;
    onSelect?: () => void;
    onClick?: () => void;
  } = $props();

  // E-WIN consensus: fuse the peer models into the engine probabilities. When a
  // peer has no forecast the engine pick passes through unchanged.
  const consensusList = $derived(
    qualifying.length ? consensusPicks(qualifying, consensusSignal, match, consensusWeights ?? DEFAULT_WEIGHTS) : []
  );
  const consensusTop = $derived(consensusList[0] ?? null);
  const peerVotes = $derived(consensusTop ? consensusTop.sources.filter((s) => s.source !== 'pulseodds') : []);

  const cardSport = $derived(sport ?? match.sportId);

  let localOpen = $state(false);
  const open = $derived(expanded);

  const kickoff = $derived(formatWAT(match.startTime));
  const score = $derived(finalScore || match.finalScore || match.oddsSnapshot?.finalScore || null);
  const isFinished = $derived(finished || !!score || match.status === 'finished');
  const top = $derived(qualifying[0] ?? null);
  const bestPct = $derived(top ? Number(top.probability).toFixed(1) : null);
  // Market options ranked from the highest percentage downward — always, in
  // every surface (chart, expanded panel, full analysis).
  const bottomPicks = $derived(
    [...qualifying].sort((a, b) => Number(b.probability) - Number(a.probability))
  );
  const guidancePicks = $derived.by(() => {
    if (analysis?.picks?.length) return analysis.picks;
    if (!(match.scopes as ScopeState)?.markets) return qualifying;
    try { return analyzeScope(match.sportId, match.scopes as ScopeState).picks; } catch { return qualifying; }
  });
  const edgePreview = $derived(positiveDecisions(guidancePicks, match.scopes as ScopeState).sort((a,b) => b.preferred!.probability-a.preferred!.probability)[0]?.preferred);
  const totalGuide = $derived(expectedTotalDecision(match.scopes as ScopeState, match.sportId, guidancePicks));
  const metrics = $derived((analysis?.metrics ?? []).slice(0, 4));

  const greatMindsData = $derived(generateGreatMindsDebate(match, analysis));

  // Best cross-verified market pick (used in the confidence band edge label).
  // Uses IIFE inside $derived so it evaluates immediately and returns a string
  // (not a function reference, which would render as [object Object]).
  const bestMarketLabel = $derived((() => {
    const d = greatMindsData;
    if (!d) return top?.label ?? '';
    const picksArr = [d.consensusPicks.winner, d.consensusPicks.spread, d.consensusPicks.total];
    const best = picksArr.slice().sort((a, b) => b.realWinChancePct - a.realWinChancePct)[0];
    return best?.selection ?? top?.label ?? '';
  })());

  // Post-match grading (only meaningful once the match is finished).
  const gradeOf = (selection: string, marketLabel: string): SelectionGrade => {
    if (!isFinished || !score) return null;
    return gradeSelection(selection, marketLabel, score, {
      homeTeam: match.homeTeam,
      awayTeam: match.awayTeam,
      marketId: marketLabel,
      sportId:match.sportId,
      periodScores:match.periodScores
    });
  };
  const topGrade = $derived(top ? gradeOf(top.label, top.marketTitle) : null);
</script>

<div
  class="match-card"
  class:is-selected={selected}
  class:is-disabled={disabled}
  class:is-in-play={inPlay}
  class:is-finished={finished}
  class:is-selectable={selectable}
  class:is-open={open}
  style={`--accent:${accent}`}
  role="button"
  aria-label={`${match.homeTeam} vs ${match.awayTeam} — ${open ? 'Collapse' : 'Expand'} analysis${inPlay ? ' (in play)' : ''}`}
  tabindex={disabled ? -1 : 0}
  onclick={(e) => {
    if (disabled || (e.target instanceof Element && e.target.closest('button, a, input, select, textarea'))) return;
    onClick();
  }}
  onkeydown={(e) => {
    if (disabled || e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onClick();
    }
  }}
  aria-expanded={open ? 'true' : 'false'}
>
  <header class="match-head">
    <div class="matchup">
      {#if selectable}
        <button
          class="pick-toggle"
          class:on={selected}
          type="button"
          role="checkbox"
          aria-checked={selected}
          aria-disabled={disabled || inPlay}
          disabled={disabled || inPlay}
          aria-label={`${selected ? 'Remove' : 'Add'} ${match.homeTeam} vs ${match.awayTeam}`}
          title={
            disabled || inPlay
              ? inPlay
                ? 'This match is in play — cached verdict remains viewable below'
                : 'Unavailable for selection'
              : selected
                ? 'Remove from analysis'
                : 'Add to analysis'
          }
          onclick={(e) => {
            e.stopPropagation();
            onSelect();
          }}
        >
          {#if selected}
            <Check size={14} stroke-width={3} />
          {/if}
        </button>
      {/if}
      <span class="home">{match.homeTeam}</span>
      <span class="vs">vs</span>
      <span class="away">{match.awayTeam}</span>
      <button
        class="expand-toggle"
        type="button"
        aria-label={open ? 'Collapse match details' : 'Expand match details'}
        title={open ? 'Collapse match details' : 'Expand match details'}
        onclick={(e) => {
          e.stopPropagation();
          if (!disabled) {
            onClick();
          }
        }}
      >
        <ChevronDown size={16} stroke-width={2.4} />
      </button>
    </div>
    <div class="meta">
      {#if inPlay}
        <span class="chip live"><span class="live-dot" aria-hidden="true"></span> Live</span>
      {:else if finished}
        <span class="chip ft">FT</span>
      {/if}
      {#if score}
        <span class="chip score-badge" title="Final score">{score}</span>
      {/if}
      <span class="chip league" title={displayLeague(match.league)}>{displayLeague(match.league)}</span>
      {#if !score}
        <span class="chip time"><Clock3 size={12} stroke-width={2.2} /> <span class="wat-date">{kickoff}</span></span>
      {/if}
      <span class="chip source" title={match.dataQuality === 'peer-model' ? 'Fixture and probabilities supplied by the E-WIN peer bridge' : 'PulseOdds fixture cache'}>
        {match.dataQuality === 'peer-model'
          ? `${match.source === 'cavebettor' ? 'CaveBettor' : match.source === 'puntersedge' ? 'PuntersEdge' : match.source} model`
          : match.source}
      </span>
      
      <button
        class="analyze-match-btn"
        type="button"
        aria-label={`${open ? 'Collapse' : 'Analyze'} match analysis`}
        onclick={(e) => {
          e.stopPropagation();
          if (!disabled) {
            onClick();
          }
        }}
      >
        <Sparkles size={13} stroke-width={2.4} />
        <span>{open ? 'Collapse Analysis' : 'Analyze Match'}</span>
      </button>
      {#if showFullCta && cardSport}
        <a
          class="analyze-match-btn full-cta"
          href={`/predictor/${cardSport}/${match.matchId}`}
          aria-label={`Open full analysis for ${match.homeTeam} vs ${match.awayTeam}`}
          title="Open full analysis"
        >
          <ExternalLink size={13} stroke-width={2.4} />
          <span>Full Analysis</span>
        </a>
      {/if}
    </div>
  </header>

  {#if consensusTop && peerVotes.length > 0}
    <div class="ewin-strip" style={`--ewin:${tierColor(consensusTop.consensusTier)}`} aria-label="E-WIN consensus forecast">
      <span class="ewin-badge">{tierLabel(consensusTop.consensusTier)}</span>
      <span class="ewin-pct">{(consensusTop.consensusProbability * 100).toFixed(1)}%</span>
      <span class="ewin-delta" class:up={consensusTop.deltaPct > 0} class:down={consensusTop.deltaPct < 0}>
        {consensusTop.deltaPct > 0 ? '+' : ''}{consensusTop.deltaPct.toFixed(1)}pp
      </span>
      <span class="ewin-agree">
        {peerVotes.map((s) => s.source).join(' + ')} · {Math.round(consensusTop.agreement * 100)}% agreement
      </span>
    </div>
  {/if}

  {#if edgePreview}
    <div class="fixture-edge" aria-label="Positive estimated edge preview"><strong>Preferred pick · {edgePreview.label}</strong><span>{edgePreview.marketTitle} · {edgePreview.probability.toFixed(1)}% estimated · @ {edgePreview.odds.toFixed(2)} · positive estimated value</span></div>
  {/if}
  {#if totalGuide.label}
    <div class="fixture-total" title={totalGuide.explanation ?? ''}>{totalGuide.label}<small>{totalGuide.quoted ? 'Preferred quoted total' : 'Market cross-check · uncertainty applies'}</small></div>
  {/if}
  <!-- Great AI Minds Mini Badges -->
  {#if greatMindsData}
    <!-- Only qualified (real, above-floor) consensus picks are projected — a
         synthetic 50% fallback or a Reference-Only pick never renders as a
         recommendation, so the card features only selections with a real
         chance of winning. -->
    {@const gmPicks = [
      greatMindsData.consensusPicks.winner?.qualified ? greatMindsData.consensusPicks.winner : null,
      greatMindsData.consensusPicks.spread?.qualified ? greatMindsData.consensusPicks.spread : null,
      greatMindsData.consensusPicks.total?.qualified ? greatMindsData.consensusPicks.total : null
    ].filter((p): p is NonNullable<typeof p> => !!p)}
    {#if gmPicks.length > 0}
      <div class="gm-mini-badges">
        <span class="gm-mini-title"><Trophy size={13} /> Great Minds Verdict:</span>
        {#each gmPicks as p (p.market)}
          <span class="gm-badge bg-{p.market}">
            {p.selection} <strong class="ratio-text">{p.consensusRatio}</strong>
            {#if score && isFinished}
              {@const g = gradeOf(p.selection, p.market)}
              {#if g === 'win'}<CheckCircle2 size={11} class="g-win" />{:else if g === 'loss'}<XCircle size={11} class="g-loss" />{:else if g === 'push'}<MinusCircle size={11} class="g-push" />{:else if g === 'void'}<X size={11} class="g-void" />{/if}
            {:else}
              <Check size={11} />
            {/if}
          </span>
        {/each}
      </div>
    {/if}
  {/if}

  {#if isFinished && score}
    <div class="result-strip">
      <span class="rs-title">Result &amp; grades</span>
      <span class="rs-score">{score}</span>
      {#if topGrade}
        <span class="rs-grade rs-{topGrade === 'win' ? 'win' : topGrade === 'loss' ? 'loss' : 'push'}">
          {#if topGrade === 'win'}<CheckCircle2 size={13} />{:else if topGrade === 'loss'}<XCircle size={13} />{:else}<MinusCircle size={13} />{/if}
          {top?.label}
          {topGrade === 'win' ? 'HIT' : topGrade === 'loss' ? 'MISS' : 'PUSH'}
        </span>
      {/if}
    </div>
  {/if}

  {#if greatMindsData && (greatMindsData.realWinChancePct ?? 0) > 0}
    <div class="confidence-band cross-verified">
      <span class="shield"><ShieldCheck size={15} stroke-width={2.4} /></span>
      <div class="conf-text">
        <span class="conf-pct">{greatMindsData.realWinChancePct}%</span>
        <span class="conf-label">Cross-Verified Real Win Chance — {greatMindsData.realWinChanceTag}</span>
      </div>
      <span class="edge" title={greatMindsData.spark}>
        <TrendingUp size={14} stroke-width={2.2} />{bestMarketLabel}
      </span>
    </div>
  {:else if bestPct}
    <div class="confidence-band">
      <span class="shield"><ShieldCheck size={15} stroke-width={2.4} /></span>
      <div class="conf-text">
        <span class="conf-pct">{bestPct}%</span>
        <span class="conf-label">Real Win Chance — cleared the {DEFAULT_CONFIDENCE_FLOOR}% floor</span>
      </div>
      <span class="edge"><TrendingUp size={14} stroke-width={2.2} />{top!.label}</span>
    </div>
  {:else}
    <div class="no-pick">No selection cleared the confidence floor this cycle.</div>
  {/if}

  {#if metrics.length > 0}
    <div class="mini-metrics">
      <div class="mini-title"><span><Gauge size={13} stroke-width={2.2} /></span> Key metrics</div>
      <div class="mini-metric-grid">
        {#each metrics as metric}
          <div class={`mini-metric ${metric.status ? 'st-' + metric.status : 'st-empty'}`}>
            <span class="mm-label">{metric.label}</span>
            <strong class="mm-value">{['MEG','MET','MER'].includes(metric.label) && totalGuide.label ? totalGuide.label : metric.value}</strong>
            {#if metric.note}
              <span class="mm-note">{metric.note}</span>
            {/if}
          </div>
        {/each}
      </div>
    </div>
  {/if}

  {#if open}
    <div class="expanded">
      <PredictorMatchStats scopes={match.scopes} {accent} />
      <PredictorVerdictPanel
        {insight}
        picks={bottomPicks}
        {accent}
        {match}
        finalScore={isFinished ? score : null}
        summaryOnly
      />
      {#if bottomPicks.length === 0 && !insight?.top3Selections?.length}
        <p class="muted">No selections qualify — revisit after the next refresh.</p>
      {/if}
      {#if top}
        <div class="trophy-note">
          <span class="trophy-ic"><Trophy size={15} stroke-width={2.2} /></span>
          <span>
            Top pick <b>{top.label}</b> at {Number(top.odds).toFixed(2)} decimal odds.
            {Number(top.probability) >= DEFAULT_CONFIDENCE_FLOOR ? 'Highest-confidence signal this cycle.' : ''}
          </span>
        </div>
      {/if}
      {#if cardSport}
        <a
          class="view-full-analysis"
          href={`/predictor/${cardSport}/${match.matchId}`}
          aria-label={`View full analysis for ${match.homeTeam} vs ${match.awayTeam}`}
        >
          <ExternalLink size={15} stroke-width={2.4} />
          <span>View Full Analysis</span>
        </a>
      {/if}
    </div>
  {/if}
</div>

<style>
  .fixture-edge,.fixture-total{margin:10px 14px;padding:12px;border-radius:12px;background:var(--c-bg-2);box-shadow:var(--depth-card);border:1px solid var(--c-border);border-left:3px solid var(--c-success);overflow-wrap:anywhere}.fixture-edge span,.fixture-total small{display:block;font-size:.75rem;color:var(--c-muted);margin-top:4px}.fixture-total{border-left-color:var(--accent)}
  .match-card {
    border: 1px solid var(--c-border-md);
    border-radius: 16px;
    background: var(--c-surface-2);
    padding: 14px 16px;
    transition: box-shadow var(--t-base, 180ms ease), border-color var(--t-base, 180ms ease), transform 120ms ease;
    contain: layout paint;
  }

  .match-card:hover {
    border-color: color-mix(in srgb, var(--accent) 40%, transparent);
    box-shadow: 0 4px 24px color-mix(in srgb, var(--accent) 14%, transparent);
  }

  .match-card.is-selected {
    border-color: color-mix(in srgb, var(--accent) 70%, transparent);
    box-shadow: 0 4px 24px color-mix(in srgb, var(--accent) 22%, transparent);
    background:
      linear-gradient(135deg, color-mix(in srgb, var(--accent) 10%, transparent), transparent 60%),
      var(--c-surface-2);
  }

  .match-card.is-disabled {
    opacity: 0.55;
  }
  .match-card.is-disabled:hover {
    border-color: var(--c-border-md);
    box-shadow: none;
  }

  .match-card.is-in-play {
    border-color: color-mix(in srgb, #f472b6 30%, var(--c-border-md));
  }
  .match-card.is-in-play:hover {
    border-color: color-mix(in srgb, #f472b6 55%, transparent);
    box-shadow: 0 4px 24px color-mix(in srgb, #f472b6 12%, transparent);
  }

  .match-card.is-selectable { cursor: pointer; }

  .pick-toggle {
    width: 24px;
    height: 24px;
    flex-shrink: 0;
    border-radius: 50%;
    border: 2px solid var(--c-border-2);
    background: transparent;
    color: var(--c-surface-2);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    transition:
      background var(--t-base, 180ms ease),
      border-color var(--t-base, 180ms ease),
      transform 80ms ease;
  }

  .pick-toggle:hover { border-color: var(--accent); }
  .pick-toggle:active { transform: scale(0.88); }
  .pick-toggle:disabled { cursor: not-allowed; }

  .pick-toggle.on {
    background: var(--accent);
    border-color: var(--accent);
    box-shadow: 0 0 10px color-mix(in srgb, var(--accent) 50%, transparent);
  }

  .expand-toggle {
    margin-left: auto;
    flex-shrink: 0;
    width: 28px;
    height: 28px;
    border: none;
    background: transparent;
    color: var(--c-text-dim, var(--c-text));
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: color var(--t-base, 180ms ease), transform 80ms ease;
  }
  .expand-toggle:hover { color: var(--accent); background: var(--c-glass-sm); }

  .chip.live {
    color: #f472b6;
    border-color: color-mix(in srgb, #f472b6 40%, transparent);
    background: color-mix(in srgb, #f472b6 10%, transparent);
  }

  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #34d399;
    animation: live-pulse 1.2s ease-in-out infinite;
  }

  @keyframes live-pulse {
    0%, 100% { opacity: 1; transform: scale(1); box-shadow: 0 0 0 0 color-mix(in srgb, #34d399 55%, transparent); }
    50% { opacity: 0.65; transform: scale(1.25); box-shadow: 0 0 0 4px color-mix(in srgb, #34d399 0%, transparent); }
  }

  .chip.ft {
    color: var(--c-text);
    border-color: var(--c-border-2);
    background: var(--c-glass-sm);
    font-weight: 800;
    letter-spacing: 0.06em;
  }

  .chip.score-badge {
    color: #34d399;
    border-color: color-mix(in srgb, #34d399 45%, transparent);
    background: color-mix(in srgb, #34d399 12%, transparent);
    font-weight: 900;
    font-family: var(--font-mono, 'JetBrains Mono', monospace);
    font-size: 13px;
    padding: 4px 12px;
  }

  .match-card.is-finished { opacity: 0.82; }
  .match-card.is-finished:hover { opacity: 1; }

  .match-head { display: flex; flex-direction: column; gap: 10px; }

  .matchup {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 800;
    font-size: 15.5px;
    letter-spacing: -0.01em;
    color: var(--c-text);
    flex-wrap: wrap;
  }

  .home { color: var(--accent); }
  .vs { color: var(--c-text-dim, #64748b); font-weight: 600; font-size: 12px; }

  .meta { display: flex; flex-wrap: wrap; gap: 6px; }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    background: var(--c-glass-sm);
    border: 1px solid var(--c-border);
    color: var(--c-text-dim, var(--c-text));
  }

  .chip.league { color: var(--accent); }
  .chip.time { color: var(--c-text); }
  .wat-date { white-space: normal; line-height: 1.3; }

  .confidence-band {
    margin-top: 12px;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 12px;
    background:
      linear-gradient(135deg, color-mix(in srgb, var(--accent) 18%, transparent), transparent 70%),
      var(--c-glass-sm);
    border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
  }

  .confidence-band.cross-verified {
    background:
      linear-gradient(135deg, color-mix(in srgb, var(--accent) 26%, transparent), transparent 60%),
      var(--c-glass-sm);
    border: 1px solid color-mix(in srgb, var(--accent) 55%, transparent);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 10%, transparent), 0 4px 20px color-mix(in srgb, var(--accent) 16%, transparent);
  }

  .shield { display: inline-flex; color: var(--accent); }

  .conf-text { display: flex; flex-direction: column; line-height: 1.2; flex: 1; min-width: 0; }

  .conf-pct { font-weight: 900; font-size: 17px; color: var(--accent); }

  .conf-label { font-size: 11px; color: var(--c-text-dim, var(--c-text)); }

  .edge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    font-weight: 800;
    color: #34d399;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 45%;
  }

  .no-pick {
    margin-top: 12px;
    padding: 10px 12px;
    border-radius: 12px;
    font-size: 12px;
    color: var(--c-text-dim, var(--c-text));
    background: var(--c-glass-sm);
    border: 1px dashed var(--c-border);
  }

  /* ── Result & grades strip ─────────────────────────────────── */
  .result-strip {
    margin-top: 12px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 9px 12px;
    border-radius: 12px;
    background: var(--c-glass-sm);
    border: 1px solid var(--c-border);
  }
  .rs-title { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.06em; color: var(--c-text-dim, var(--c-text)); }
  .rs-score { font-family: var(--font-mono, 'JetBrains Mono', monospace); font-weight: 900; font-size: 14px; color: #34d399; }
  .rs-grade {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    font-weight: 800;
    padding: 3px 9px;
    border-radius: 999px;
  }
  .rs-win { color: #34d399; background: color-mix(in srgb, #34d399 14%, transparent); border: 1px solid color-mix(in srgb, #34d399 40%, transparent); }
  .rs-loss { color: #ef4444; background: color-mix(in srgb, #ef4444 14%, transparent); border: 1px solid color-mix(in srgb, #ef4444 40%, transparent); }
  .rs-push { color: #f59e0b; background: color-mix(in srgb, #f59e0b 14%, transparent); border: 1px solid color-mix(in srgb, #f59e0b 40%, transparent); }

  .g-win { color: #34d399; }
  .g-loss { color: #ef4444; }
  .g-push { color: #f59e0b; }
  .g-void { color: var(--c-text-dim, var(--c-text)); opacity: 0.6; }

.mini-section {
    margin-top: 14px;
  }

  .badge-row { display: flex; align-items: center; gap: 6px; }

  .count-badge {
    font-size: 10px;
    font-weight: 800;
    color: color-mix(in srgb, var(--accent) 85%, #fff);
    background: color-mix(in srgb, var(--accent) 15%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
    padding: 1px 8px;
    border-radius: 999px;
    font-variant-numeric: tabular-nums;
  }
  .mini-strip { margin-top: 14px; }

  .mini-title {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--c-text-dim, var(--c-text));
    margin-bottom: 8px;
  }

  .mini-title span { display: inline-flex; color: var(--accent); }

  .mini-metric-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(100px, 1fr));
    gap: 8px;
  }

  .mini-metric {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 9px 10px;
    border-radius: 12px;
    background: var(--c-glass-sm);
    border: 1px solid var(--c-border);
    min-width: 0;
  }
  .mini-metric.st-green { border-color: color-mix(in srgb, #34d399 30%, var(--c-border-md)); }
  .mini-metric.st-amber { border-color: color-mix(in srgb, #f59e0b 30%, var(--c-border-md)); }
  .mini-metric.st-red { border-color: color-mix(in srgb, #ef4444 30%, var(--c-border-md)); }

  .mm-label { font-size: 10px; color: var(--c-text-dim, var(--c-text)); font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; }
  .mini-metric.st-green .mm-value { color: #34d399; }
  .mini-metric.st-amber .mm-value { color: #f59e0b; }
  .mini-metric.st-red .mm-value { color: #ef4444; }
  .mm-value { font-size: 18px; font-weight: 900; color: var(--c-text); font-family: var(--font-mono, 'JetBrains Mono', monospace); line-height: 1; }
  .mm-note { font-size: 10px; color: var(--c-text-dim, var(--c-text)); line-height: 1.3; }

  .expanded { margin-top: 14px; border-top: 1px solid var(--c-border); padding-top: 12px; }

  .trophy-note {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin-top: 10px;
    font-size: 12px;
    color: var(--c-text);
    background: linear-gradient(90deg, color-mix(in srgb, #f59e0b 14%, transparent), transparent);
    border: 1px solid color-mix(in srgb, #f59e0b 30%, transparent);
    border-radius: 10px;
    padding: 8px 10px;
  }

  .trophy-ic { color: #f59e0b; flex-shrink: 0; display: inline-flex; }

  /* Prominent CTA at the end of the expanded analysis panel */
  .view-full-analysis {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    width: 100%;
    min-height: 44px;
    margin-top: 12px;
    padding: 10px 16px;
    border-radius: 10px;
    background: linear-gradient(135deg, var(--brand) 0%, var(--brand-hover) 100%);
    color: var(--c-on-accent);
    font-size: 13px;
    font-weight: 800;
    letter-spacing: 0.02em;
    text-decoration: none;
    box-shadow: var(--glow-brand);
    transition: filter var(--t-fast, 160ms ease), transform 80ms ease;
  }
  .view-full-analysis:hover { filter: brightness(1.06); }
  .view-full-analysis:active { transform: scale(0.97); }

  .muted { color: var(--c-text-dim, var(--c-text)); font-size: 12px; }

  /* ── Analyze Match Action Button ────────────────────────────── */
  .analyze-match-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 12px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 800;
    color: #ffffff;
    background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 75%, #000));
    border: 1px solid color-mix(in srgb, var(--accent) 50%, #fff);
    box-shadow: 0 2px 10px color-mix(in srgb, var(--accent) 30%, transparent);
    cursor: pointer;
    margin-left: auto;
    transition: transform 120ms ease, box-shadow 120ms ease, background 180ms ease;
  }
  .analyze-match-btn:hover {
    transform: translateY(-1px);
    box-shadow: 0 4px 14px color-mix(in srgb, var(--accent) 45%, transparent);
  }
  .analyze-match-btn:active {
    transform: translateY(0);
  }

  a.analyze-match-btn {
    text-decoration: none;
    margin-left: 0;
  }

  .analyze-match-btn.full-cta {
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
    color: var(--accent);
    box-shadow: none;
  }

  /* ── Great AI Minds Mini Badges Bar ─────────────────────────── */
  .gm-mini-badges {
    margin-top: 10px;
    padding: 8px 12px;
    border-radius: 12px;
    background: linear-gradient(135deg, color-mix(in srgb, #22d3ee 12%, var(--c-surface-2)), var(--c-surface-2));
    border: 1px solid color-mix(in srgb, #22d3ee 30%, transparent);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .gm-mini-title {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--c-text);
  }
  .gm-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    font-weight: 700;
    padding: 3px 8px;
    border-radius: 8px;
    line-height: 1.3;
  }
  .gm-badge.bg-winner {
    background: color-mix(in srgb, #10b981 16%, transparent);
    border: 1px solid color-mix(in srgb, #10b981 40%, transparent);
    color: #10b981;
  }
  .gm-badge.bg-spread {
    background: color-mix(in srgb, #22d3ee 16%, transparent);
    border: 1px solid color-mix(in srgb, #22d3ee 40%, transparent);
    color: #67e8f9;
  }
  .gm-badge.bg-total {
    background: color-mix(in srgb, #a855f7 16%, transparent);
    border: 1px solid color-mix(in srgb, #a855f7 40%, transparent);
    color: #c084fc;
  }
  .ratio-text {
    font-weight: 900;
    font-family: var(--font-mono, 'JetBrains Mono', monospace);
    font-size: 11px;
    opacity: 0.95;
  }

  /* E-WIN consensus strip (PulseOdds + CaveBettor + PuntersEdge) */
  .ewin-strip {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin: 8px 0 0;
    padding: 7px 11px;
    border-radius: 11px;
    border: 1px solid color-mix(in srgb, var(--ewin, #22d3ee) 38%, transparent);
    background: color-mix(in srgb, var(--ewin, #22d3ee) 9%, transparent);
    font-size: 11px;
  }
  .ewin-badge {
    font-size: 9.5px;
    font-weight: 900;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: var(--ewin, #22d3ee);
  }
  .ewin-pct {
    font-size: 13px;
    font-weight: 900;
    font-variant-numeric: tabular-nums;
    color: var(--c-text);
  }
  .ewin-delta {
    font-size: 10.5px;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
    color: var(--c-muted);
  }
  .ewin-delta.up { color: #a3e635; }
  .ewin-delta.down { color: #f87171; }
  .ewin-agree {
    margin-left: auto;
    font-size: 10.5px;
    font-weight: 700;
    color: var(--c-muted);
    text-transform: capitalize;
  }
</style>