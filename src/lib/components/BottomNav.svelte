<script lang="ts">
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { Sparkles, Radio, Ticket } from '@lucide/svelte';

  // The manual sport screeners are retired: the app is the AI Predictor plus the
  // E-WIN live bridge and the bet slip.
  const items = [
    { id: 'predictor', path: '/predictor', label: 'AI Predictor', accent: '#a78bfa', Icon: Sparkles },
    { id: 'live', path: '/live', label: 'E-WIN Live', accent: '#34d399', Icon: Radio },
    { id: 'betslip', path: '/betslip', label: 'Bet Slip', accent: '#22d3ee', Icon: Ticket }
  ];

  function navigate(path: string) {
    void goto(path);
  }

  let currentPath = $derived($page.url.pathname);
</script>

<nav class="bottom-nav" aria-label="Primary navigation">
  <div class="nav-scroll">
  {#each items as item (item.id)}
    {@const active = currentPath.startsWith(item.path)}
    <button
      class="nav-item"
      class:active
      style={`--sport-accent: ${item.accent}`}
      aria-label={`Open ${item.label}`}
      aria-current={active ? 'page' : undefined}
      onclick={() => navigate(item.path)}
      type="button"
    >
      <span class="nav-icon" aria-hidden="true">
        <item.Icon size={20} stroke-width={2} color={active ? item.accent : 'currentColor'} />
      </span>
      <span class="nav-label">{item.label}</span>
      {#if active}
        <span class="nav-dot" aria-hidden="true"></span>
      {/if}
    </button>
  {/each}
  </div>
</nav>

<style>
  .bottom-nav {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: 100;
    padding: 2px 0 max(8px, env(safe-area-inset-bottom)) 0;
    background: var(--c-surface-2);
    backdrop-filter: blur(24px) saturate(180%);
    -webkit-backdrop-filter: blur(24px) saturate(180%);
    border-top: 1px solid var(--c-border);
    display: none;
    width: 100%;
  }

  .nav-scroll {
    display: flex;
    align-items: center;
    width: 100%;
    overflow-x: auto;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
    padding: 0 2px;
  }

  .nav-scroll::-webkit-scrollbar { display: none; }
  .nav-scroll .nav-item { flex: 1 1 0; min-width: 72px; }

  @media (min-width: 768px) {
    .bottom-nav { display: none !important; }
  }

  @media (max-width: 767px) {
    .bottom-nav { display: flex; }
  }

  .nav-item {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    padding: 8px 2px 5px;
    border: none;
    background: transparent;
    color: var(--c-muted);
    border-radius: 10px;
    transition: color var(--t-base, 180ms ease), background var(--t-base, 180ms ease);
    min-height: 56px;
    width: 100%;
    cursor: pointer;
  }

  .nav-item:hover { color: var(--c-text); background: var(--c-glass-sm); }
  .nav-item.active { color: var(--sport-accent); }

  .nav-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    transition: transform var(--t-spring, 280ms cubic-bezier(0.34,1.56,0.64,1));
  }

  .nav-item.active .nav-icon {
    transform: translateY(-2px);
    filter: drop-shadow(0 0 6px var(--sport-accent));
  }

  .nav-label {
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.02em;
    line-height: 1.1;
    text-align: center;
    width: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-family: var(--font-brand, 'Outfit', system-ui);
  }

  .nav-dot {
    position: absolute;
    bottom: 3px;
    left: 50%;
    transform: translateX(-50%);
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--sport-accent);
    box-shadow: 0 0 6px var(--sport-accent);
    animation: dot-pulse 2s ease-in-out infinite;
  }
</style>
