// E-WIN central wallet billing — the CaveBettor pricing system, replicated.
//
// Route: /billing/wallet (deliberately OUTSIDE functions/api/, whose
// middleware is scoped to AI Copilot payloads).
//   GET  -> { configured, plans }                    (no charge)
//   POST { email, interval } -> charge the subscriber's E-WIN central wallet
//          through the hub bridge (quote -> hold, fail-closed on price),
//          then grant the pass via the secret-gated Convex mutation
//          `users:grantWalletPass`.
//
// Env (Pages secrets/vars, server-side only):
//   EWIN_CONVEX_SITE_URL        hub wallet bridge base (...convex.site)
//   EWIN_WALLET_KEY_PULSEODDS   this platform's hub signing key
//   WALLET_GRANT_SECRET         shared secret with the Convex deployment
//   PUBLIC_CONVEX_URL           this app's Convex deployment URL
//
// The hub must price plan.weekly at 100000 kobo and plan.monthly at
// 300000 kobo for the pulseodds platform; checkout refuses to charge unless
// the quoted total matches exactly.

const PLANS = {
  week: { id: 'pro-weekly', name: 'PulseOdds Pro · Weekly', priceNgn: 1000, actionKey: 'plan.weekly' },
  month: { id: 'pro', name: 'PulseOdds Pro · Monthly', priceNgn: 3000, actionKey: 'plan.monthly' }
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS }
  });
}

function toHex(bytes) {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

async function sign(key, timestamp, body) {
  const cryptoKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(`${timestamp}.${body}`));
  return toHex(new Uint8Array(mac));
}

async function walletCall(env, operation, subject, args = {}) {
  const site = (env.EWIN_CONVEX_SITE_URL || '').replace(/\/$/, '');
  const key = env.EWIN_WALLET_KEY_PULSEODDS || '';
  if (!site || !key) {
    return { ok: false, reason: 'not_configured', message: 'The E-WIN wallet bridge is not configured for PulseOdds yet (EWIN_WALLET_KEY_PULSEODDS + EWIN_CONVEX_SITE_URL).' };
  }
  const body = JSON.stringify({ version: 1, platformId: 'pulseodds', subject, operation, ...args });
  const timestamp = String(Date.now());
  try {
    const signature = await sign(key, timestamp, body);
    const res = await fetch(`${site}/wallet/v1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ewin-timestamp': timestamp, 'x-ewin-signature': signature },
      body,
      signal: AbortSignal.timeout(15_000)
    });
    if (!res.ok) {
      return {
        ok: false,
        reason: res.status === 400 ? 'bridge_rejected' : 'unavailable',
        message:
          res.status === 401
            ? 'The wallet bridge rejected this platform signature — the EWIN_WALLET_KEY_PULSEODDS secret on the hub does not match this app.'
            : res.status === 400
              ? 'The E-WIN central wallet declined the request. Link this account to PulseOdds in the E-WIN app, endorse the Naira wallet agreement, and make sure the balance covers the plan.'
              : `The E-WIN wallet bridge is unavailable (HTTP ${res.status}).`
      };
    }
    return { ok: true, data: await res.json() };
  } catch (error) {
    return { ok: false, reason: 'unavailable', message: error instanceof Error ? error.message : 'Wallet bridge call failed.' };
  }
}

async function grantPass(env, { email, interval, amountKobo, receipt }) {
  const convexUrl = (env.PUBLIC_CONVEX_URL || env.CONVEX_URL || '').replace(/\/$/, '');
  const secret = env.WALLET_GRANT_SECRET || '';
  if (!convexUrl || !secret) {
    return { ok: false, message: 'Subscription grant is not configured (PUBLIC_CONVEX_URL / WALLET_GRANT_SECRET).' };
  }
  const res = await fetch(`${convexUrl}/api/mutation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: 'users:grantWalletPass',
      args: { secret, email, interval, amountKobo, receipt },
      format: 'json'
    }),
    signal: AbortSignal.timeout(15_000)
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.status !== 'success') {
    return { ok: false, message: body?.errorMessage || `Subscription grant failed (HTTP ${res.status}).` };
  }
  return { ok: true, value: body.value };
}

export async function onRequest({ request, env }) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const configured = Boolean(env.EWIN_CONVEX_SITE_URL && env.EWIN_WALLET_KEY_PULSEODDS);

  if (request.method === 'GET') {
    return json(200, { ok: true, walletConfigured: configured, plans: PLANS });
  }
  if (request.method !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });

  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json(403, { ok: false, error: 'Origin not allowed' });

  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { ok: false, error: 'Invalid JSON body' });
  }
  const email = String(body?.email ?? '').trim().toLowerCase();
  const interval = body?.interval === 'week' ? 'week' : 'month';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return json(400, { ok: false, error: 'A valid subscriber email is required.' });
  }

  const plan = PLANS[interval];
  const expectedKobo = plan.priceNgn * 100;

  const quote = await walletCall(env, 'quote', email, {
    key: `quote:${email.slice(0, 60)}:${plan.actionKey}:${Math.floor(Date.now() / 60_000)}`,
    actionKey: plan.actionKey
  });
  if (!quote.ok) return json(400, { ok: false, stage: 'quote', message: quote.message, reason: quote.reason });

  const totalKobo = quote.data?.totalKobo;
  if (typeof totalKobo !== 'number' || totalKobo !== expectedKobo) {
    return json(400, {
      ok: false,
      stage: 'quote',
      message: `The hub priced ${plan.name} at ${totalKobo ? `₦${(totalKobo / 100).toLocaleString()}` : 'an unknown amount'}, but PulseOdds sells it at ₦${plan.priceNgn.toLocaleString()}. The hub catalogue needs the ${plan.actionKey} action updated to ${expectedKobo} kobo before checkout can proceed.`
    });
  }
  const quoteId = quote.data?.quoteId;
  if (!quoteId) return json(400, { ok: false, stage: 'quote', message: 'The hub returned no quote id.' });

  const hold = await walletCall(env, 'hold', email, {
    key: `hold:${email.slice(0, 60)}:${quoteId}`,
    quoteId
  });
  if (!hold.ok) return json(400, { ok: false, stage: 'hold', message: hold.message, reason: hold.reason });

  const grant = await grantPass(env, { email, interval, amountKobo: expectedKobo, receipt: String(quoteId) });
  if (!grant.ok) {
    // Money moved but the pass did not land: refund the settled charge so the
    // subscriber never pays for access they did not receive.
    await walletCall(env, 'refund', email, { key: `refund:${email.slice(0, 60)}:${quoteId}`, quoteId }).catch(() => null);
    return json(500, { ok: false, stage: 'hold', message: `Activation failed after the wallet debit (${grant.message}); the charge was refunded to the central wallet.` });
  }

  return json(200, {
    ok: true,
    stage: 'activated',
    message: `${plan.name} activated — ₦${plan.priceNgn.toLocaleString()} deducted from the E-WIN central wallet.`,
    expiresAt: grant.value?.expiresAt ?? null,
    receipt: String(quoteId)
  });
}
