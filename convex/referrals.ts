/**
 * Referral (downline) engine — the CaveBettor system, replicated.
 *
 * Every PulseOdds account carries a unique `PO-XXXXXXXX` referral code,
 * derived from the account email exactly as on CaveBettor (`CB-…`) and
 * PuntersEdge (`PE-…`). When a downline signs up through a code and pays
 * (E-WIN wallet grant or Flutterwave settlement), 25% of every payment is
 * credited to the referrer's earnings wallet — continuously, on every
 * payment, idempotently per receipt. Payouts are request-based to the
 * E-WIN central wallet (₦1,000 minimum).
 *
 * Commissions credit inside the settlement mutations in users.ts
 * (grantWalletPass / markSubscribed) via `creditCommission` below, so the
 * money movement is atomic with the payment it derives from.
 */
import { mutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import { v } from 'convex/values';

export const REFERRAL_RATE = 0.25;
const CODE_RE = /^PO-[A-Z2-9]{8}$/;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 confusables

const emailKey = (email: string) => email.trim().toLowerCase();

/** Stable referral code for an account, derived from its email. */
export async function referralCodeFor(email: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(emailKey(email)));
  const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  let code = 'PO-';
  for (let i = 0; i < 8; i += 1) {
    code += ALPHABET[parseInt(hex[i] + hex[i + 8], 16) % ALPHABET.length];
  }
  return code;
}

async function codeDocByCode(ctx: MutationCtx, code: string) {
  return await ctx.db.query('referralCodes').withIndex('by_code', (q) => q.eq('code', code)).first();
}

async function ensureCodeDoc(ctx: MutationCtx, ownerEmail: string) {
  const owner = emailKey(ownerEmail);
  const code = await referralCodeFor(owner);
  const existing = await codeDocByCode(ctx, code);
  if (existing) return existing;
  const id = await ctx.db.insert('referralCodes', {
    code,
    ownerEmail: owner,
    createdAt: Date.now(),
    downline: []
  });
  return await ctx.db.get(id);
}

/**
 * Attribute a new account to a referral code. Called by the signup flow.
 * Idempotent; refuses self-referral and unknown codes.
 */
export const captureReferral = mutation({
  args: { code: v.string(), email: v.string() },
  handler: async (ctx, args) => {
    const code = args.code.trim().toUpperCase();
    const email = emailKey(args.email);
    if (!CODE_RE.test(code) || !email) return { captured: false };
    const doc = await codeDocByCode(ctx, code);
    if (!doc || emailKey(doc.ownerEmail) === email) return { captured: false };

    if (!doc.downline.some((entry) => entry.email === email)) {
      await ctx.db.patch(doc._id, {
        downline: [...doc.downline, { email, joinedAt: new Date().toISOString() }]
      });
    }
    const existing = await ctx.db
      .query('referralAttributions')
      .withIndex('by_email', (q) => q.eq('email', email))
      .first();
    if (!existing) {
      await ctx.db.insert('referralAttributions', {
        email,
        referredBy: code,
        joinedAt: new Date().toISOString()
      });
    }
    return { captured: true };
  }
});

/**
 * Credit 25% of a settled payment to the payer's referrer. Idempotent per
 * (receipt, payer). Called from the settlement mutations in users.ts —
 * same transaction, so a commission can never be lost or doubled by a
 * retried webhook/grant.
 */
export async function creditCommission(
  ctx: MutationCtx,
  payerEmail: string,
  amountKoboPaid: number,
  receipt: string,
  planId?: string
): Promise<{ credited: boolean; referrer?: string; amountKobo?: number }> {
  if (!Number.isFinite(amountKoboPaid) || amountKoboPaid <= 0) return { credited: false };
  const payer = emailKey(payerEmail);
  const attribution = await ctx.db
    .query('referralAttributions')
    .withIndex('by_email', (q) => q.eq('email', payer))
    .first();
  if (!attribution) return { credited: false };

  const doc = await codeDocByCode(ctx, attribution.referredBy);
  if (!doc) return { credited: false };
  const owner = emailKey(doc.ownerEmail);

  const commissionKobo = Math.round(amountKoboPaid * REFERRAL_RATE);
  if (commissionKobo <= 0) return { credited: false, referrer: owner };

  const prior = await ctx.db
    .query('referralLedger')
    .withIndex('by_owner', (q) => q.eq('ownerEmail', owner))
    .filter((q) => q.and(q.eq(q.field('receipt'), receipt), q.eq(q.field('fromEmail'), payer)))
    .first();
  if (prior) return { credited: false, referrer: owner };

  const now = Date.now();
  await ctx.db.insert('referralLedger', {
    ownerEmail: owner,
    fromEmail: payer,
    amountKobo: commissionKobo,
    receipt,
    planId,
    at: now
  });

  const wallet = await ctx.db
    .query('referralWallets')
    .withIndex('by_email', (q) => q.eq('email', owner))
    .first();
  if (wallet) {
    await ctx.db.patch(wallet._id, {
      balanceKobo: wallet.balanceKobo + commissionKobo,
      lifetimeKobo: wallet.lifetimeKobo + commissionKobo,
      updatedAt: now
    });
  } else {
    await ctx.db.insert('referralWallets', {
      email: owner,
      balanceKobo: commissionKobo,
      lifetimeKobo: commissionKobo,
      updatedAt: now
    });
  }
  return { credited: true, referrer: owner, amountKobo: commissionKobo };
}

/** The earnings summary the checkout/account UI renders (seeds the code doc). */
export const ensureReferral = mutation({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const owner = emailKey(args.email);
    const doc = await ensureCodeDoc(ctx, owner);
    if (!doc) return null;
    const wallet = await ctx.db
      .query('referralWallets')
      .withIndex('by_email', (q) => q.eq('email', owner))
      .first();
    const entries = await ctx.db
      .query('referralLedger')
      .withIndex('by_owner', (q) => q.eq('ownerEmail', owner))
      .order('desc')
      .take(20);
    const lifetimeKobo = entries.reduce((sum, e) => sum + e.amountKobo, 0);
    return {
      code: doc.code,
      ratePct: REFERRAL_RATE * 100,
      balanceKobo: wallet?.balanceKobo ?? 0,
      lifetimeKobo: Math.max(wallet?.lifetimeKobo ?? 0, lifetimeKobo),
      downlineCount: doc.downline.length,
      downline: [...doc.downline].sort((a, b) => b.joinedAt.localeCompare(a.joinedAt)),
      entries: entries.map((e) => ({
        at: new Date(e.at).toISOString(),
        from: e.fromEmail,
        amountKobo: e.amountKobo,
        receipt: e.receipt,
        planId: e.planId
      }))
    };
  }
});

/** Request a payout of the referral balance to the E-WIN central wallet. */
export const requestPayout = mutation({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const owner = emailKey(args.email);
    const wallet = await ctx.db
      .query('referralWallets')
      .withIndex('by_email', (q) => q.eq('email', owner))
      .first();
    if (!wallet || wallet.balanceKobo <= 0) {
      return { ok: false, error: 'No referral balance to pay out yet.' };
    }
    const minimumKobo = 100_000; // ₦1,000 minimum, as on CaveBettor
    if (wallet.balanceKobo < minimumKobo) {
      return { ok: false, error: `Payouts start at ₦${(minimumKobo / 100).toLocaleString()} — keep earning.` };
    }
    const amountKobo = wallet.balanceKobo;
    await ctx.db.insert('referralPayouts', {
      email: owner,
      amountKobo,
      status: 'requested',
      at: Date.now()
    });
    await ctx.db.patch(wallet._id, { balanceKobo: 0, updatedAt: Date.now() });
    return { ok: true, amountKobo };
  }
});
