<script lang="ts">
  // E-WIN live bridge — the public read face of the cross-app link.
  //
  // Data comes from this site's own Pages Functions (functions/ewin/[[path]].js):
  //   /ewin/manifest  ecosystem descriptor + peer list
  //   /ewin/health    per-peer reachability
  //   /ewin/live      the last publisher-curated snapshot (real fixtures/picks)
  //
  // The page is deliberately read-only: publishing happens server-side after a
  // predictor refresh, so nothing here can alter a forecast.
  import { onMount } from 'svelte';
  import { ArrowLeft, Radio, Activity, ShieldCheck, ExternalLink, RefreshCw } from '@lucide/svelte';
  import { goto } from '$app/navigation';
  import { liveFixturesFromPayloads } from '$lib/ewinFixtures';
  import { todayKey, dayKeyFor } from '$lib/predictorClient';

  interface Manifest {
    appId: string;
    name: string;
    description: string;
    peers: { id: string; name: string; url: string; capability: string }[];
    endpoints: Record<string, string>;
    updatedAt: string;
  }

  interface PeerHealth {
    id: string;
    status: string;
    feed: string;
  }

  interface LiveSnapshot {
    publishedAt?: string;
    publisher?: string;
    model?: { version?: string; weights?: Record<string, number>; brier?: number | null; samples?: number };
    fixtures?: { homeTeam: string; awayTeam: string; league?: string; startTime?: number }[];
    picks?: { match?: string; selection: string; probability: number; odds?: number; confidence?: number }[];
  }

  let manifest = $state<Manifest | null>(null);
  let health = $state<{ peers: PeerHealth[]; snapshotAgeMs: number | null } | null>(null);
  let snapshot = $state<LiveSnapshot | null>(null);
  // Live peer fixtures from `/ewin/fixtures` — the same feed the predictor reads.
  // Used when no publisher snapshot exists yet (R2 unbound or nothing published).
  let liveFeed = $state<{ homeTeam: string; awayTeam: string; league?: string; startTime?: number }[]>([]);
  let loading = $state(true);
  let error = $state('');

  async function load() {
    loading = true;
    error = '';
    try {
      const [m, h, l, f] = await Promise.all([
        fetch('/ewin/manifest', { headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : null)),
        fetch('/ewin/health', { headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : null)),
        fetch('/ewin/live', { headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : null)),
        fetch('/ewin/fixtures', { headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : null))
      ]);
      manifest = m;
      health = h;
      snapshot = l;
      if (f) {
        liveFeed = liveFixturesFromPayloads(f, { fromDay: todayKey(), toDay: dayKeyFor(6) }).fixtures.map((row) => ({
          homeTeam: row.homeTeam,
          awayTeam: row.awayTeam,
          league: row.league,
          startTime: row.startTime
        }));
      }
    } catch (e: any) {
      error = String(e?.message || e);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void load();
  });

  function kickoff(ms?: number): string {
    if (!ms || !Number.isFinite(ms)) return '—';
    return new Date(ms).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  }

  const weights = $derived(Object.entries(snapshot?.model?.weights ?? {}));
  // A publisher snapshot is authoritative; otherwise show the live peer feed.
  const fixtures = $derived(snapshot?.fixtures?.length ? snapshot.fixtures : liveFeed);
  const fixturesAreLive = $derived(!snapshot?.fixtures?.length && liveFeed.length > 0);
</script>

<div class="live-root">
  <div class="live-inner">
    <header class="live-head">
      <button class="icon-btn" aria-label="Back" onclick={() => void goto('/predictor')} type="button">
        <ArrowLeft size={20} stroke-width={2.5} />
      </button>
      <div class="title-block">
        <span class="eyebrow">E-WIN ecosystem</span>
        <h1>Live Bridge</h1>
      </div>
      <button class="icon-btn" aria-label="Refresh" onclick={() => void load()} type="button">
        <RefreshCw size={17} stroke-width={2.2} />
      </button>
    </header>

    {#if loading}
      <div class="placeholder"><Activity size={22} /> Loading the E-WIN bridge…</div>
    {:else}
      {#if error}
        <div class="notice">{error}</div>
      {/if}

      <section class="bridge-card">
        <div class="bridge-head">
          <Radio size={16} />
          <strong>Connected models</strong>
          <span class="pill">{manifest?.peers?.length ?? 0} peers</span>
        </div>
        <p class="bridge-copy">
          PulseOdds fuses its own de-vig engine with the sister apps' published forecasts. Each
          source earns its weight from measured Brier / log-loss on settled fixtures — a model
          that drifts is held back automatically.
        </p>
        <ul class="peer-list">
          {#each manifest?.peers ?? [] as peer (peer.id)}
            {@const state = health?.peers?.find((p) => p.id === peer.id)}
            <li class="peer-row">
              <span class="peer-dot" class:online={state?.status === 'online'} aria-hidden="true"></span>
              <div class="peer-body">
                <b>{peer.name}</b>
                <span>{peer.capability}</span>
              </div>
              <span class="peer-status" class:online={state?.status === 'online'}>{state?.status ?? 'unknown'}</span>
              <a class="peer-link" href={peer.url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${peer.name}`}>
                <ExternalLink size={13} />
              </a>
            </li>
          {/each}
        </ul>
      </section>

      <section class="bridge-card">
        <div class="bridge-head">
          <ShieldCheck size={16} />
          <strong>Ensemble model</strong>
          <span class="pill">{snapshot?.model?.version ?? 'prior weights'}</span>
        </div>
        {#if weights.length}
          <div class="weight-grid">
            {#each weights as [name, value] (name)}
              <div class="weight-cell">
                <span class="weight-name">{name}</span>
                <span class="weight-bar"><span style={`width:${Math.round(Number(value) * 100)}%`}></span></span>
                <span class="weight-val">{Math.round(Number(value) * 100)}%</span>
              </div>
            {/each}
          </div>
          <p class="bridge-copy small">
            {snapshot?.model?.samples ?? 0} settled selections · Brier
            {snapshot?.model?.brier != null ? Number(snapshot.model.brier).toFixed(4) : '—'}
          </p>
        {:else}
          <p class="bridge-copy">
            No promoted weights published yet. The prior blend (PulseOdds 50%, CaveBettor 25%,
            PuntersEdge 25%) is in use until the first settled batch clears the 40-selection floor.
          </p>
        {/if}
      </section>

      <section class="bridge-card">
        <div class="bridge-head">
          <Activity size={16} />
          <strong>{fixturesAreLive ? 'Live peer fixtures' : 'Published fixtures'}</strong>
          <span class="pill">{fixtures.length}</span>
        </div>
        {#if fixtures.length}
          <ul class="fixture-list">
            {#each fixtures.slice(0, 30) as fx, i (i)}
              <li class="fixture-row">
                <span class="fixture-league">{fx.league ?? 'Fixture'}</span>
                <span class="fixture-teams">{fx.homeTeam} <em>vs</em> {fx.awayTeam}</span>
                <span class="fixture-time">{kickoff(fx.startTime)}</span>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="bridge-copy">
            No fixtures in the current window. CaveBettor and PuntersEdge are polled every few minutes —
            this list fills as soon as their feeds return fixtures.
          </p>
        {/if}
      </section>

      {#if snapshot?.picks?.length}
        <section class="bridge-card">
          <div class="bridge-head"><strong>Published picks</strong></div>
          <ul class="pick-list">
            {#each snapshot.picks.slice(0, 20) as p, i (i)}
              <li class="pick-row">
                <span class="pick-match">{p.match ?? '—'}</span>
                <span class="pick-sel">{p.selection}</span>
                <span class="pick-prob">{(p.probability * 100).toFixed(1)}%</span>
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      <p class="foot-note">
        Read-only bridge. Forecasts are informational; confidence is a model estimate, not a guarantee.
      </p>
    {/if}
  </div>
</div>

<style>
  .live-root { min-height: 100vh; background: var(--c-surface, #0b1120); }
  .live-inner { max-width: 720px; margin: 0 auto; padding: 14px 16px 48px; }

  .live-head {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 0 16px;
    position: sticky;
    top: 0;
    z-index: 20;
    background: color-mix(in srgb, var(--c-surface-2) 92%, transparent);
    backdrop-filter: blur(18px);
    border-bottom: 1px solid var(--c-border);
    margin-bottom: 18px;
  }
  .title-block { flex: 1; min-width: 0; text-align: center; }
  .eyebrow {
    display: block;
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: #34d399;
  }
  .live-head h1 { margin: 2px 0 0; font-size: 20px; font-weight: 900; letter-spacing: -0.02em; }

  .icon-btn {
    width: 42px; height: 42px;
    display: inline-flex; align-items: center; justify-content: center;
    border-radius: 13px;
    border: 1px solid var(--c-border-md);
    background: var(--c-glass-sm);
    color: var(--c-text);
    flex-shrink: 0;
  }
  .icon-btn:active { transform: scale(0.94); }

  .placeholder {
    display: flex; align-items: center; gap: 10px; justify-content: center;
    padding: 48px 0; color: var(--c-muted); font-size: 13px;
  }

  .notice {
    margin-bottom: 14px; padding: 10px 12px; border-radius: 12px;
    border: 1px solid color-mix(in srgb, #f87171 40%, transparent);
    background: color-mix(in srgb, #f87171 10%, transparent);
    color: #fca5a5; font-size: 12.5px;
  }

  .bridge-card {
    border: 1px solid var(--c-border-md);
    border-radius: 18px;
    background: var(--c-surface-2);
    padding: 18px;
    margin-bottom: 16px;
  }
  .bridge-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
  .bridge-head strong { font-size: 14px; font-weight: 900; color: var(--c-text); }
  .pill {
    margin-left: auto;
    font-size: 10.5px; font-weight: 800;
    padding: 3px 9px; border-radius: 999px;
    background: var(--c-glass-sm);
    border: 1px solid var(--c-border);
    color: var(--c-text-dim, var(--c-muted));
  }
  .bridge-copy { margin: 0 0 12px; font-size: 12.8px; line-height: 1.65; color: var(--c-muted); }
  .bridge-copy.small { margin: 10px 0 0; font-size: 11.5px; }

  .peer-list, .fixture-list, .pick-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  .peer-row {
    display: flex; align-items: center; gap: 10px;
    padding: 10px 12px; border-radius: 12px;
    background: var(--c-glass-sm); border: 1px solid var(--c-border);
  }
  .peer-dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; flex-shrink: 0; }
  .peer-dot.online { background: #34d399; box-shadow: 0 0 8px #34d399; }
  .peer-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .peer-body b { font-size: 13px; color: var(--c-text); }
  .peer-body span { font-size: 11.5px; color: var(--c-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .peer-status { margin-left: auto; font-size: 10.5px; font-weight: 800; color: #94a3b8; text-transform: uppercase; }
  .peer-status.online { color: #34d399; }
  .peer-link { color: var(--c-muted); display: inline-flex; }

  .weight-grid { display: flex; flex-direction: column; gap: 8px; }
  .weight-cell { display: grid; grid-template-columns: 110px 1fr 42px; align-items: center; gap: 10px; }
  .weight-name { font-size: 12px; font-weight: 800; color: var(--c-text); text-transform: capitalize; }
  .weight-bar { height: 7px; border-radius: 999px; background: var(--c-glass-sm); overflow: hidden; }
  .weight-bar span { display: block; height: 100%; background: linear-gradient(90deg, #22d3ee, #a3e635); }
  .weight-val { font-size: 11.5px; font-weight: 800; color: var(--c-text-dim, var(--c-muted)); text-align: right; font-variant-numeric: tabular-nums; }

  .fixture-row {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 2px 10px;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--c-glass-sm);
    border: 1px solid var(--c-border);
  }
  .fixture-league { grid-column: 1 / -1; font-size: 10px; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase; color: var(--c-muted); }
  .fixture-teams { font-size: 13px; font-weight: 700; color: var(--c-text); }
  .fixture-teams em { font-style: normal; color: var(--c-muted); font-weight: 600; }
  .fixture-time { font-size: 11.5px; color: var(--c-muted); font-variant-numeric: tabular-nums; align-self: center; }

  .pick-row { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-radius: 10px; background: var(--c-glass-sm); }
  .pick-match { font-size: 12px; color: var(--c-muted); flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pick-sel { font-size: 12.5px; font-weight: 800; color: var(--c-text); }
  .pick-prob { font-size: 12.5px; font-weight: 900; color: #a3e635; font-variant-numeric: tabular-nums; }

  .foot-note { margin: 20px 0 0; font-size: 11px; line-height: 1.6; color: var(--c-muted); text-align: center; }
</style>
