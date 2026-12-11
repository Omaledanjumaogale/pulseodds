<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { authState, refreshAccess } from '$lib/authStore.svelte';
  import { notify } from '$lib/notificationStore';
  import { getConvexClient, api } from '$lib/convexClient';
  import { ShieldCheck, HeartHandshake, CheckCircle2, Lock, ArrowLeft, ExternalLink, RefreshCw } from '@lucide/svelte';
  import {
    FLW_PUBLIC_KEY,
    PLAN_AMOUNT,
    PLAN_LABEL,
    linkFor
  } from '$lib/payments';

  type Tier = 'punter' | 'master';
  let plan = $state<Tier>('punter');

  const PLANS: Record<Tier, { label: string; tag: string; amount: number; blurb: string; features: string[]; highlight?: string }> = {
    punter: {
      label: PLAN_LABEL.punter,
      tag: 'All-Sport AI Predictor',
      amount: PLAN_AMOUNT.punter,
      blurb: 'Unlock the AI Predictor across five sports and the E-WIN consensus layer for a full month.',
      features: [
        '⚽ Football — de-vigged 1X2, totals, BTTS and handicap reads',
        '🏀 Basketball — moneyline, game totals and pace intelligence',
        '🎾 Tennis — match winner and total games models',
        '🏒 Ice Hockey — regulation result and puck-line totals',
        '⚾ Baseball — moneyline and game total runs',
        '🔗 E-WIN consensus strip: fused probability, agreement and confidence tier'
      ]
    },
    master: {
      label: PLAN_LABEL.master,
      tag: 'Everything in Punter + AI Predictor',
      amount: PLAN_AMOUNT.master,
      blurb: 'The full Punter Pass plus Eze Ugo & the agent team — daily high-confidence AI Predictor picks.',
      features: [
        'Everything in the ₦5,000 Punter Pass',
        '🧠 AI Predictor — matches that clear the 60% Real Win Chance floor',
        '🤖 Nine Nigeria-named AI agents (fixtures, odds, volume, risk & more)',
        '📊 Real Win Chance, Punter Edge & risk warnings on every pick',
        '📅 1–7 day fixture window with live refresh',
        '⚡ Real-Time AI Copilot Analysis & Verdict Projections'
      ],
      highlight: 'BEST VALUE'
    }
  };

  let verifying = $state(false);
  let verifyingSuccess = $state(false);
  let verifyingError = $state<string | null>(null);

  let userEmail = $derived(authState.user?.email || '');
  let userName = $derived(authState.user?.fullName || authState.user?.name || 'Punter');
  let userPhone = $derived(authState.user?.mobile || '');

  // ── Handle Return from Flutterwave Payment Redirect ──────────────────────
  onMount(async () => {
    const params = $page.url.searchParams;
    const status = params.get('status');
    const txRef = params.get('tx_ref') || params.get('transaction_id') || params.get('flw_ref');
    const transactionId = params.get('transaction_id') || undefined;

    const tierParam = params.get('tier');
    if (tierParam === 'master') plan = 'master';
    else if (tierParam === 'punter') plan = 'punter';

    // If returning from payment with status=successful
    if (status === 'successful' || status === 'completed' || params.get('verified') === 'true') {
      await handlePaymentSuccess(txRef || `flw_${Date.now()}`, transactionId);
      return;
    }

    // Redirect to login if user is completely unauthenticated
    if (!authState.isLoading && !authState.isAuthenticated) {
      notify('Please sign in or create an account to proceed to subscription checkout.', 'info', 'Authentication Required');
      void goto('/auth?mode=signup&redirect=checkout');
    }
  });

  async function handlePaymentSuccess(txRef: string, transactionId?: string) {
    verifying = true;
    verifyingError = null;

    try {
      // Server-side verification: the Convex action re-verifies the charge with
      // Flutterwave before granting access, so a forged/local txRef is rejected.
      const client = await getConvexClient();
      const result: any = await client.action(api.users.verifyFlutterwaveCharge, {
        txRef,
        transactionId,
        email: userEmail
      });

      const tier: Tier = result?.tier === 'master' ? 'master' : 'punter';
      await refreshAccess(true);
      if (!authState.user?.isSubscribed) {
        throw new Error('Payment was verified, but active access has not been confirmed. Refresh access or contact support with your payment reference.');
      }
      verifyingSuccess = true;

      const name = PLANS[tier].label;
      const amount = (result?.amount ?? PLANS[tier].amount).toLocaleString();
      notify(
        `Payment verified and completed successfully! Your ${name} (₦${amount} / month) is now active.`,
        'success',
        'Subscription Activated!',
        6000
      );

      // The AI Predictor is the only product surface — both tiers land there.
      setTimeout(() => {
        void goto('/predictor');
      }, 2000);
    } catch (err: any) {
      verifyingError = err?.message || 'Failed to verify payment. Please contact support.';
      notify(verifyingError ?? 'Failed to verify payment.', 'error', 'Verification Failed');
    } finally {
      verifying = false;
    }
  }

  // ── E-WIN central wallet (the CaveBettor pricing system, replicated) ──
  let walletInterval = $state<'week' | 'month'>('month');
  let walletBusy = $state(false);
  let walletMsg = $state('');
  let walletConfigured = $state<boolean | null>(null);

  onMount(() => {
    fetch('/billing/wallet')
      .then((r) => r.json())
      .then((b) => (walletConfigured = Boolean(b?.walletConfigured)))
      .catch(() => (walletConfigured = false));
  });

  // ── Referrals & earnings (25% lifetime commission, as on CaveBettor) ──
  let referral = $state<any>(null);
  let referralMsg = $state('');
  let payoutBusy = $state(false);

  async function loadReferral() {
    if (!userEmail) return;
    try {
      const client = await getConvexClient();
      referral = await client.mutation(api.referrals.ensureReferral, { email: userEmail });
    } catch { /* card stays hidden until the referral service answers */ }
  }
  $effect(() => { if (userEmail) void loadReferral(); });

  async function requestPayout() {
    if (!userEmail) return;
    payoutBusy = true; referralMsg = '';
    try {
      const client = await getConvexClient();
      const result: any = await client.mutation(api.referrals.requestPayout, { email: userEmail });
      referralMsg = result?.ok ? `Payout of ₦${((result.amountKobo ?? 0) / 100).toLocaleString()} requested to your E-WIN central wallet.` : (result?.error ?? 'Payout could not be requested.');
      if (result?.ok) await loadReferral();
    } catch { referralMsg = 'Could not reach the payout service.'; }
    finally { payoutBusy = false; }
  }

  async function payWithWallet() {
    if (!userEmail) {
      notify('Sign in first, then pay from your E-WIN wallet.', 'info', 'Wallet Checkout');
      return;
    }
    walletBusy = true;
    walletMsg = '';
    try {
      const res = await fetch('/billing/wallet', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: userEmail, interval: walletInterval })
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body?.ok) {
        walletMsg = body?.message ?? 'The E-WIN wallet checkout did not complete.';
        notify(walletMsg, 'error', 'Wallet Checkout');
        return;
      }
      walletMsg = body.message ?? 'Wallet plan activated.';
      await refreshAccess(true);
      verifyingSuccess = true;
      notify(walletMsg, 'success', 'Subscription Activated!', 6000);
      setTimeout(() => goto('/predictor'), 1500);
    } catch {
      walletMsg = 'Could not reach the E-WIN wallet endpoint.';
      notify(walletMsg, 'error', 'Wallet Checkout');
    } finally {
      walletBusy = false;
    }
  }

  function handleDirectPayment() {
    const active = PLANS[plan];
    // Both tiers now have an official Flutterwave web-checkout link shared from
    // $lib/payments. Master → ₦10,000 link; Punter → ₦5,000 link.
    const link = linkFor(plan);
    notify(`Redirecting to official Flutterwave checkout (${active.label})...`, 'info', 'Payment Checkout');

    // Construct prefilled link with customer details
    const prefilledUrl = new URL(link);
    if (userEmail) prefilledUrl.searchParams.set('email', userEmail);
    if (userName) prefilledUrl.searchParams.set('name', userName);

    if (typeof window !== 'undefined') {
      window.location.assign(prefilledUrl.toString());
    }
  }

  function handleInlineCheckout() {
    notify('Opening Flutterwave secure checkout...', 'info', 'Payment Checkout');

    if (typeof window !== 'undefined' && (window as any).FlutterwaveCheckout) {
      openFlwModal();
    } else {
      // Load Flutterwave script dynamically
      const script = document.createElement('script');
      script.src = 'https://checkout.flutterwave.com/v3.js';
      script.onload = () => openFlwModal();
      script.onerror = () => {
        // Fallback to direct payment link
        handleDirectPayment();
      };
      document.body.appendChild(script);
    }
  }

  function openFlwModal() {
    const active = PLANS[plan];
    const txRef = (plan === 'master' ? 'MASTER_PO_' : 'PO_') + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

    (window as any).FlutterwaveCheckout({
      public_key: FLW_PUBLIC_KEY,
      tx_ref: txRef,
      amount: active.amount,
      currency: 'NGN',
      payment_options: 'card, banktransfer, ussd, qr',
      customer: {
        email: userEmail,
        phone_number: userPhone,
        name: userName
      },
      customizations: {
        title: `PulseOdds ${active.label}`,
        description: `Monthly ${active.label} (₦${active.amount.toLocaleString()} NGN)`,
        logo: 'https://pulseodds.pages.dev/favicon.ico'
      },
      callback: async (data: any) => {
        if (data && (data.status === 'successful' || data.status === 'completed')) {
          await handlePaymentSuccess(data.tx_ref || txRef, data.transaction_id || data.id);
        } else {
          notify('Payment was not completed. Please try again.', 'warning', 'Payment Pending');
        }
      },
      onclose: () => {
        console.log('Checkout modal closed');
      }
    });
  }
</script>

<svelte:head>
  <title>Subscription Checkout | PulseOdds</title>
</svelte:head>

<div class="checkout-root">
  <div class="checkout-card">
    <div class="top-nav">
      <a href="/" class="back-link">
        <ArrowLeft size={16} />
        <span>Return to Homepage</span>
      </a>
    </div>

    <div class="checkout-header">
      <div class="brand">
        <span class="pulse-icon">⚡</span>
        <strong>PulseOdds</strong>
      </div>
      <h2>Complete Subscription Pass</h2>
      <p class="subtitle">
        Choose your monthly pass. Punter unlocks the AI Predictor across all five sports — Master
        adds the full E-WIN ensemble with high-confidence consensus picks.
      </p>
    </div>

    <!-- Plan Selection Cards -->
    <div class="plan-picker" role="radiogroup" aria-label="Choose subscription plan">
      {#each (['punter', 'master'] as const) as key (key)}
        {@const p = PLANS[key]}
        <button
          type="button"
          role="radio"
          aria-checked={plan === key}
          class:is-active={plan === key}
          class:is-master={key === 'master'}
          class="plan-card"
          onclick={() => (plan = key)}
        >
          {#if p.highlight}
            <span class="plan-badge">{p.highlight}</span>
          {/if}
          <span class="plan-label">{p.label}</span>
          <span class="plan-tag">{p.tag}</span>
          <span class="plan-price">
            <span class="currency">₦</span><span class="amount">{p.amount.toLocaleString()}</span>
            <span class="period">/ month</span>
          </span>
          <span class="plan-blurb">{p.blurb}</span>
        </button>
      {/each}
    </div>

    {#if verifying}
      <div class="state-banner loading" role="status">
        <RefreshCw class="spin" size={20} />
        <div>
          <strong>Verifying Payment…</strong>
          <p>Activating your subscription pass. Please hold on a moment.</p>
        </div>
      </div>
    {:else if verifyingSuccess}
      <div class="state-banner success" role="status">
        <CheckCircle2 size={22} />
        <div>
          <strong>Subscription Pass Active! 🎉</strong>
          <p>Redirecting you to the AI Predictor…</p>
        </div>
      </div>
    {:else if verifyingError}
      <div class="state-banner error" role="alert">
        <ShieldCheck size={22} />
        <div>
          <strong>Verification Notice</strong>
          <p>{verifyingError}</p>
        </div>
      </div>
    {/if}

    <!-- User & Order Summary -->
    <div class="summary-box">
      <div class="summary-row">
        <span class="label">Subscriber Account:</span>
        <strong class="value">{userName} ({userEmail || 'Account active'})</strong>
      </div>
      <div class="summary-row">
        <span class="label">Plan:</span>
        <strong class="value">{PLANS[plan].label}</strong>
      </div>
      <div class="summary-row">
        <span class="label">Access Scope:</span>
        <strong class="value highlight">{plan === 'master' ? 'AI Predictor + E-WIN Ensemble' : 'AI Predictor — 5 Sports'}</strong>
      </div>
      <div class="summary-row price-row">
        <span class="label">Monthly Donation Amount:</span>
        <strong class="amount">₦{PLANS[plan].amount.toLocaleString()} <span class="period">/ month</span></strong>
      </div>
    </div>

    <!-- Included Features Checklist -->
    <ul class="features-list">
      {#each PLANS[plan].features as feature}
        <li>
          <CheckCircle2 size={16} class="check-icon" />
          <span>{feature}</span>
        </li>
      {/each}
    </ul>

    <!-- Action Buttons -->
    <div class="actions-group">
      <!-- E-WIN central wallet: ₦1,000/week · ₦3,000/month (shared pricing) -->
      <div class="wallet-box">
        <p class="wallet-title">Pay from your E-WIN central wallet</p>
        <p class="wallet-sub">One wallet across the E-WIN platforms — the same pricing as CaveBettor. No card stored here.</p>
        <div class="wallet-toggle" role="radiogroup" aria-label="Wallet plan interval">
          <button type="button" role="radio" aria-checked={walletInterval === 'week'} class:is-active={walletInterval === 'week'} disabled={walletBusy} onclick={() => (walletInterval = 'week')}>₦1,000 / week</button>
          <button type="button" role="radio" aria-checked={walletInterval === 'month'} class:is-active={walletInterval === 'month'} disabled={walletBusy} onclick={() => (walletInterval = 'month')}>₦3,000 / month</button>
        </div>
        <button type="button" class="btn-primary-checkout" onclick={payWithWallet} disabled={walletBusy || verifying}>
          <Lock size={20} />
          <span>{walletBusy ? 'Charging central wallet…' : 'Pay from E-WIN wallet'}</span>
        </button>
        {#if walletMsg}<p class="wallet-msg" role="status">{walletMsg}</p>{/if}
        {#if walletConfigured === false}<p class="wallet-note">E-WIN wallet bridge not configured on this deployment yet — use Flutterwave below meanwhile.</p>{/if}
      </div>

      <!-- Referrals & earnings: 25% lifetime commission on downline payments -->
      {#if referral}
      <div class="wallet-box referral-box">
        <div class="wallet-title-row">
          <p class="wallet-title">Referrals &amp; earnings</p>
          <span class="referral-badge">25% lifetime</span>
        </div>
        <p class="wallet-sub">Share your code — when someone joins through it and pays, you earn 25% of every payment they make, forever.</p>
        <div class="referral-row">
          <code class="referral-code">{referral.code}</code>
          <button type="button" class="btn-secondary-checkout referral-copy" onclick={() => { try { navigator.clipboard.writeText(`${window.location.origin}/auth?ref=${referral.code}`); referralMsg = 'Referral link copied.'; } catch { referralMsg = `Share: ${window.location.origin}/auth?ref=${referral.code}`; } }}>Copy link</button>
        </div>
        <div class="referral-stats">
          <div><strong>₦{((referral.balanceKobo ?? 0) / 100).toLocaleString()}</strong><span>Available</span></div>
          <div><strong>₦{((referral.lifetimeKobo ?? 0) / 100).toLocaleString()}</strong><span>Lifetime earned</span></div>
          <div><strong>{referral.downlineCount ?? 0}</strong><span>Downline</span></div>
        </div>
        {#if referral.entries?.length}
        <ul class="referral-entries">
          {#each referral.entries.slice(0, 5) as entry}
            <li><span>{entry.from}</span><strong>+₦{(entry.amountKobo / 100).toLocaleString()}</strong></li>
          {/each}
        </ul>
        {/if}
        <button type="button" class="btn-secondary-checkout" disabled={payoutBusy || !(referral.balanceKobo >= 100000)} onclick={requestPayout}>{payoutBusy ? 'Requesting…' : 'Pay out to E-WIN wallet (₦1,000 min)'}</button>
        {#if referralMsg}<p class="wallet-msg" role="status">{referralMsg}</p>{/if}
      </div>
      {/if}

      <!-- Direct Flutterwave Payment Link -->
      <button
        type="button"
        class="btn-primary-checkout"
        onclick={handleDirectPayment}
        disabled={verifying}
      >
        <HeartHandshake size={20} />
        <span>Proceed to Flutterwave Checkout (₦{PLANS[plan].amount.toLocaleString()})</span>
        <ExternalLink size={16} class="ext-icon" />
      </button>

      <!-- Inline Popup Payment Option -->
      <button
        type="button"
        class="btn-secondary-checkout"
        onclick={handleInlineCheckout}
        disabled={verifying}
      >
        <Lock size={16} />
        <span>Pay In-App with Card / Bank Transfer / USSD</span>
      </button>
    </div>

    <p class="secure-note">
      <Lock size={12} class="inline-icon" />
      Secured by Flutterwave · PCI-DSS Compliant Encryption · Instant Pass Activation
    </p>
  </div>
</div>

<style>
  .wallet-box { border: 1px solid var(--c-border, rgba(255,255,255,0.1)); border-radius: 16px; padding: 16px; margin-bottom: 12px; background: color-mix(in srgb, var(--c-orange, #fb923c) 7%, transparent); }
  .referral-box { background: color-mix(in srgb, var(--c-orange, #fb923c) 4%, transparent); }
  .wallet-title-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .referral-badge { font-size: 11px; font-weight: 700; padding: 3px 10px; border-radius: 999px; background: color-mix(in srgb, var(--c-orange, #fb923c) 18%, transparent); color: var(--c-orange, #fb923c); }
  .referral-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 10px 0; }
  .referral-code { font-family: var(--font-mono, monospace); font-weight: 700; padding: 8px 12px; border-radius: 10px; border: 1px solid var(--c-border, rgba(255,255,255,0.12)); }
  .referral-copy { width: auto; padding: 8px 14px; }
  .referral-stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 10px 0; text-align: center; }
  .referral-stats div { border: 1px solid var(--c-border, rgba(255,255,255,0.1)); border-radius: 12px; padding: 10px 6px; display: flex; flex-direction: column; gap: 2px; }
  .referral-stats span { font-size: 11px; opacity: 0.7; }
  .referral-entries { list-style: none; margin: 8px 0 12px; padding: 0; display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
  .referral-entries li { display: flex; justify-content: space-between; gap: 8px; }
  .wallet-title { margin: 0; font-weight: 800; font-size: 14px; }
  .wallet-sub { margin: 4px 0 0; font-size: 12px; color: var(--c-muted, #8899bb); }
  .wallet-toggle { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 12px 0; }
  .wallet-toggle button { border: 1px solid var(--c-border, rgba(255,255,255,0.1)); border-radius: 999px; padding: 10px 8px; font-weight: 700; font-size: 13px; background: transparent; color: inherit; cursor: pointer; }
  .wallet-toggle button.is-active { border-color: var(--c-orange, #fb923c); color: var(--c-orange, #fb923c); }
  .wallet-toggle button:disabled { opacity: 0.5; cursor: wait; }
  .wallet-msg { margin: 10px 0 0; font-size: 12.5px; }
  .wallet-note { margin: 10px 0 0; font-size: 11.5px; color: var(--c-muted, #8899bb); }

  .checkout-root {
    min-height: 100dvh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
    background: radial-gradient(circle at top right, color-mix(in srgb, var(--c-orange) 14%, transparent), transparent 50%),
                radial-gradient(circle at bottom left, color-mix(in srgb, var(--c-rally) 14%, transparent), transparent 50%);
  }

  .checkout-card {
    background: var(--c-surface, #111827);
    border: 1px solid var(--c-border, rgba(255, 255, 255, 0.1));
    border-radius: 24px;
    padding: 28px 32px;
    width: 100%;
    max-width: 560px;
    box-shadow: 0 20px 60px rgba(0,0,0,0.3);
    backdrop-filter: blur(20px);
  }

  .top-nav { margin-bottom: 16px; }

  .back-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--c-muted, #8899bb);
    font-size: 12.5px;
    font-weight: 700;
    text-decoration: none;
    padding: 6px 12px;
    border-radius: 999px;
    background: var(--c-bg, #0b0f17);
    border: 1px solid var(--c-border, rgba(255, 255, 255, 0.08));
    transition: all 180ms ease;
  }
  .back-link:hover { color: var(--c-orange, #fb923c); border-color: var(--c-orange, #fb923c); }

  .brand {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    font-size: 18px;
    margin-bottom: 12px;
    color: var(--c-text, #f1f5ff);
  }
  .pulse-icon { font-size: 24px; filter: drop-shadow(0 0 8px #fb923c); }

  .checkout-header { text-align: center; margin-bottom: 20px; }
  .checkout-header h2 { margin: 0 0 8px; font-size: 22px; font-weight: 900; color: var(--c-text, #f1f5ff); }
  .subtitle { margin: 0; color: var(--c-muted, #8899bb); font-size: 13px; line-height: 1.5; }

  /* Plan Picker */
  .plan-picker {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
    margin-bottom: 20px;
  }
  .plan-card {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 5px;
    padding: 16px 16px 14px;
    border-radius: 16px;
    background: var(--c-bg, #0b0f17);
    border: 1.5px solid var(--c-border, rgba(255, 255, 255, 0.1));
    color: var(--c-text, #f1f5ff);
    text-align: left;
    cursor: pointer;
    transition: border-color 160ms ease, transform 160ms ease, box-shadow 160ms ease;
  }
  .plan-card:hover { border-color: color-mix(in srgb, #fb923c 45%, transparent); }
  .plan-card.is-active { border-color: #fb923c; box-shadow: 0 8px 28px color-mix(in srgb, #fb923c 22%, transparent); }
  .plan-card.is-master.is-active { border-color: #fbbf24; box-shadow: 0 8px 30px color-mix(in srgb, #fbbf24 26%, transparent); }
  .plan-card:active { transform: scale(0.98); }
  .plan-badge {
    position: absolute;
    top: -9px;
    right: 10px;
    padding: 3px 8px;
    border-radius: 999px;
    background: linear-gradient(135deg, #fbbf24, #f59e0b);
    color: #1a1200;
    font-size: 9px;
    font-weight: 900;
    letter-spacing: 0.06em;
  }
  .plan-label { font-size: 14px; font-weight: 900; }
  .plan-tag { font-size: 10.5px; font-weight: 700; color: var(--c-orange, #fb923c); text-transform: uppercase; letter-spacing: 0.05em; }
  .is-master .plan-tag { color: #fbbf24; }
  .plan-price { display: inline-flex; align-items: baseline; gap: 2px; margin-top: 4px; }
  .plan-price .currency { font-size: 15px; font-weight: 800; color: var(--c-orange, #fb923c); }
  .is-master .plan-price .currency { color: #fbbf24; }
  .plan-price .amount { font-size: 22px; font-weight: 900; font-family: var(--font-mono, monospace); color: var(--c-orange, #fb923c); }
  .is-master .plan-price .amount { color: #fbbf24; }
  .plan-price .period { font-size: 11px; color: var(--c-muted, #8899bb); }
  .plan-blurb { font-size: 11px; line-height: 1.45; color: var(--c-muted, #8899bb); margin: 0; }

  @media (max-width: 480px) {
    .plan-picker { grid-template-columns: 1fr; }
  }

  .state-banner {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 12px 16px;
    border-radius: 14px;
    margin-bottom: 20px;
    font-size: 13px;
    line-height: 1.45;
  }
  .state-banner strong { display: block; font-weight: 800; margin-bottom: 2px; }
  .state-banner p { margin: 0; opacity: 0.9; }

  .state-banner.loading {
    background: color-mix(in srgb, var(--c-orange, #fb923c) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--c-orange, #fb923c) 30%, transparent);
    color: var(--c-orange, #fb923c);
  }
  .state-banner.success {
    background: color-mix(in srgb, var(--c-green, #34d399) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--c-green, #34d399) 30%, transparent);
    color: var(--c-green, #34d399);
  }
  .state-banner.error {
    background: color-mix(in srgb, var(--c-red, #ef4444) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--c-red, #ef4444) 30%, transparent);
    color: var(--c-red, #ef4444);
  }

  :global(.spin) { animation: spin 1s linear infinite; flex-shrink: 0; }
  @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

  /* Summary Box */
  .summary-box {
    background: var(--c-bg, #0b0f17);
    border: 1px solid var(--c-border, rgba(255, 255, 255, 0.08));
    border-radius: 16px;
    padding: 16px 18px;
    margin-bottom: 20px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .summary-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 13px;
    gap: 12px;
  }
  .summary-row .label { color: var(--c-muted, #8899bb); font-weight: 600; }
  .summary-row .value { color: var(--c-text, #f1f5ff); font-weight: 700; text-align: right; word-break: break-all; }
  .summary-row .value.highlight { color: var(--c-orange, #fb923c); }

  .price-row {
    border-top: 1px solid rgba(255,255,255,0.06);
    padding-top: 10px;
    margin-top: 4px;
  }
  .price-row .amount {
    font-size: 22px;
    font-weight: 900;
    color: var(--c-orange, #fb923c);
    font-family: var(--font-mono, monospace);
  }
  .price-row .period { font-size: 12px; color: var(--c-muted, #8899bb); font-weight: 600; }

  /* Features List */
  .features-list {
    list-style: none;
    padding: 0;
    margin: 0 0 24px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .features-list li {
    display: flex;
    align-items: center;
    gap: 9px;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--c-text-2, #cbd5e1);
  }
  :global(.check-icon) { color: var(--c-orange, #fb923c); flex-shrink: 0; }

  /* Buttons */
  .actions-group {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-bottom: 16px;
  }

  .btn-primary-checkout {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    width: 100%;
    padding: 14px 20px;
    border-radius: 14px;
    background: linear-gradient(135deg, #bef264 0%, #c2410c 45%, #34d399 100%);
    color: #ffffff;
    border: none;
    font-size: 15px;
    font-weight: 800;
    font-family: var(--font-brand, system-ui);
    cursor: pointer;
    box-shadow: 0 6px 20px color-mix(in srgb, #bef264 35%, transparent);
    transition: transform 140ms ease, box-shadow 140ms ease;
  }
  .btn-primary-checkout:hover:not(:disabled) {
    transform: translateY(-2px);
    box-shadow: 0 10px 28px color-mix(in srgb, #bef264 50%, transparent);
  }
  :global(.ext-icon) { margin-left: auto; opacity: 0.8; }

  .btn-secondary-checkout {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    width: 100%;
    padding: 12px 18px;
    border-radius: 12px;
    background: var(--c-surface-2, #1f2937);
    border: 1px solid var(--c-border, rgba(255, 255, 255, 0.12));
    color: var(--c-text, #f1f5ff);
    font-size: 13.5px;
    font-weight: 700;
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease;
  }
  .btn-secondary-checkout:hover:not(:disabled) {
    background: color-mix(in srgb, var(--c-orange, #fb923c) 12%, var(--c-surface-2, #1f2937));
    border-color: var(--c-orange, #fb923c);
    color: var(--c-orange, #fb923c);
  }

  .btn-primary-checkout:disabled, .btn-secondary-checkout:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .secure-note {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    font-size: 11.5px;
    color: var(--c-muted, #8899bb);
    margin: 0;
    text-align: center;
    font-weight: 600;
  }

  @media (max-width: 480px) {
    .checkout-card { padding: 24px 20px; }
  }
</style>
