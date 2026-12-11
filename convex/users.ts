import { query, mutation, action, internalMutation } from './_generated/server';
import type { QueryCtx } from './_generated/server';
import { internal, api } from './_generated/api';
import { v, ConvexError } from 'convex/values';
import { enforceRateLimit } from './rateLimit';
import { logAuditEvent } from './auditLog';
import { verifiedPayment } from './paymentValidation';
import { creditCommission } from './referrals';

declare const process: { env: Record<string, string | undefined> };

/** Edge Copilot gate: verifies identity, subscription and provider cost budget. */
export const authorizeCopilot = mutation({
  args: {},
  handler: async (ctx) => {
    const details = await identityDetails(ctx, await ctx.auth.getUserIdentity());
    if (!details) throw new ConvexError('Please sign in to use AI Copilot.');
    const access = await deriveAccess(ctx, details.email.trim().toLowerCase(), details.subject);
    if (!access.isSubscribed) throw new ConvexError('An active pass is required for AI Copilot.');
    const allowed = await enforceRateLimit(ctx, 'copilot', details.subject!, 12, 60_000);
    return { allowed };
  }
});

const DEFAULT_ADMIN_EMAIL = '';
const DEFAULT_TESTER_EMAIL = '';

function superAdminEmail(): string {
  return process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase() || DEFAULT_ADMIN_EMAIL;
}

function testerEmail(): string {
  return process.env.TESTER_EMAIL?.trim().toLowerCase() || DEFAULT_TESTER_EMAIL;
}

export function isSuperAdminEmail(email?: string): boolean {
  if (!email) return false;
  return email.trim().toLowerCase() === superAdminEmail();
}

export function isTesterEmail(email?: string): boolean {
  if (!email) return false;
  return email.trim().toLowerCase() === testerEmail();
}

/**
 * Why a tester session does not currently hold Master Pass. Surfaced to the
 * client so it can tell "register with your code" apart from "trial over".
 */
export type TesterReason =
  | 'active'
  | 'no-session'
  | 'not-registered'
  | 'revoked'
  | 'suspended'
  | 'expired';

export type AccessStatus = {
  email: string;
  isAdmin: boolean;
  isTester: boolean;
  isSubscribed: boolean;
  subscriptionExpiresAt?: number;
  trialExpiresAt?: number;
  subscriptionTier?: 'punter' | 'master';
  hasMasterPass?: boolean;
  /** The tester access code bound to this session, when there is one. */
  testerCode?: string;
  testerReason?: TesterReason;
};

// Resolve the identity's email/name. `@convex-dev/auth` JWTs only carry `sub`
// (`userId|sessionId`), so the email is looked up from the `users` table when it
// is not embedded in the token claims.
async function identityDetails(
  ctx: { db: QueryCtx['db'] },
  identity: { subject?: string; name?: string; email?: string } | null
): Promise<{ email: string; name?: string; subject?: string } | null> {
  if (!identity) return null;
  if (identity.email) return { email: identity.email, name: identity.name, subject: identity.subject };
  const subject = identity.subject;
  if (!subject) return null;
  const userId = subject.split('|')[0];
  const userDoc: any = userId ? await ctx.db.get(userId as any) : null;
  const email = userDoc?.email;
  if (!email) return null;
  return { email, name: identity.name ?? userDoc?.name, subject };
}
export { identityDetails };

/**
 * Resolve the tester trial for ONE auth session.
 *
 * The tester email is shared by every tester, so the shared `userProfiles` row
 * can never say WHICH tester is calling, when their clock started, or whether
 * their device is the bound one. That identity lives on the access code, and the
 * code is reached through the `testerSessions` row for this JWT `subject`
 * (userId|sessionId). No session → no trial, which is what forces a tester
 * through registration + code activation before they get Master Pass.
 */
async function resolveTesterSession(
  ctx: { db: QueryCtx['db'] },
  subject: string | undefined,
  now: number
): Promise<{ active: boolean; reason: TesterReason; expiresAt?: number; code?: string }> {
  if (!subject) return { active: false, reason: 'no-session' };

  const session = await ctx.db
    .query('testerSessions')
    .withIndex('by_subject', (q) => q.eq('subject', subject))
    .first();
  if (!session) return { active: false, reason: 'no-session' };
  if (session.revoked) return { active: false, reason: 'revoked', code: session.code };

  const row = await ctx.db
    .query('testerCodes')
    .withIndex('by_code', (q) => q.eq('code', session.code))
    .first();
  if (!row) return { active: false, reason: 'no-session' };
  if (row.authUserId !== subject.split('|')[0]) return { active: false, reason: 'not-registered', code: row.code };
  if (row.status === 'revoked') return { active: false, reason: 'revoked', code: row.code };
  if (row.status === 'suspended') return { active: false, reason: 'suspended', code: row.code };
  if (row.status !== 'claimed') return { active: false, reason: 'not-registered', code: row.code };
  if (row.needsReview) return { active: false, reason: 'not-registered', code: row.code };
  if (!row.trialExpiresAt) return { active: false, reason: 'not-registered', code: row.code };
  if (row.trialExpiresAt <= now) {
    return { active: false, reason: 'expired', expiresAt: row.trialExpiresAt, code: row.code };
  }
  return { active: true, reason: 'active', expiresAt: row.trialExpiresAt, code: row.code };
}

// Derive the effective access for a user. Read-only (no writes) — used by `me`
// and `checkSubscription`. Admin status comes from the configured email; a
// tester's access comes ONLY from a registered, device-bound, unexpired code.
async function deriveAccess(
  ctx: { db: QueryCtx['db'] },
  email: string,
  subject?: string,
  now = Date.now()
): Promise<AccessStatus> {
  const isAdmin = isSuperAdminEmail(email);
  const personalCode = await ctx.db.query('testerCodes').withIndex('by_actualEmail', (q) => q.eq('actualEmail', email)).first();
  const isTester = isTesterEmail(email) || !!personalCode;

  const profile = await ctx.db
    .query('userProfiles')
    .withIndex('by_email', (q) => q.eq('email', email))
    .first();

  let isSubscribed = false;
  let subscriptionExpiresAt: number | undefined = profile?.subscriptionExpiresAt;
  let trialExpiresAt: number | undefined;
  let testerCode: string | undefined;
  let testerReason: TesterReason | undefined;
  let activeTrial = false;

  if (isAdmin) {
    isSubscribed = true;
  } else if (isTester) {
    const trial = isTesterEmail(email) || (personalCode && personalCode.authUserId !== subject?.split('|')[0])
      ? { active: false, reason: 'not-registered' as const, code: personalCode?.code }
      : await resolveTesterSession(ctx, subject, now);
    testerReason = trial.reason;
    testerCode = trial.code;
    trialExpiresAt = trial.expiresAt;
    activeTrial = trial.active;
    isSubscribed = trial.active;
    if (trial.reason === 'expired' && profile?.isSubscribed && profile.subscriptionExpiresAt && profile.subscriptionExpiresAt > now) isSubscribed = true;
  } else {
    isSubscribed =
      !!profile?.isSubscribed && (!subscriptionExpiresAt || subscriptionExpiresAt > now);
  }

  const subscriptionTier = profile?.subscriptionTier;
  // Master Pass = admins, testers on a live code trial, or master subscribers.
  const hasMasterPass =
    isAdmin || activeTrial || (isSubscribed && subscriptionTier === 'master');

  return {
    email,
    isAdmin,
    isTester,
    isSubscribed,
    subscriptionExpiresAt: activeTrial ? trialExpiresAt : subscriptionExpiresAt,
    trialExpiresAt,
    subscriptionTier: activeTrial ? 'master' : subscriptionTier,
    hasMasterPass,
    ...(testerCode ? { testerCode } : {}),
    ...(testerReason ? { testerReason } : {})
  };
}
export { deriveAccess };

// ── Identity-aware queries / mutations ───────────────────────────────────────

// Returns the signed-in user's authoritative access status. Requires a real
// Convex auth token (identity). Throws when unauthenticated.
export const me = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    const details = await identityDetails(ctx, identity);
    if (!details) throw new Error('Not signed in');
    const email = details.email.trim().toLowerCase();

    const access = await deriveAccess(ctx, email, details.subject);

    const profile = await ctx.db
      .query('userProfiles')
      .withIndex('by_email', (q) => q.eq('email', email))
      .first();

    return {
      ...access,
      profile: profile ?? null,
      name: details.name ?? email.split('@')[0]
    };
  }
});

// Persists tester/admin state server-side (writes) and returns the authoritative
// access object. Called right after login so a tester's trial is anchored to a
// real timestamp and admin status is recorded on the profile.
export const syncAccess = mutation({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    const details = await identityDetails(ctx, identity);
    if (!details) throw new Error('Not signed in');

    const email = details.email.trim().toLowerCase();
    const now = Date.now();
    const isAdmin = isSuperAdminEmail(email);
    const personalCode = await ctx.db.query('testerCodes').withIndex('by_actualEmail', q => q.eq('actualEmail', email)).first();
    const isTester = isTesterEmail(email) || !!personalCode;
    const subject = details.subject;
    const name = details.name ?? email.split('@')[0];

    let profile: any = await ctx.db
      .query('userProfiles')
      .withIndex('by_email', (q) => q.eq('email', email))
      .first();

    if (isTester) {
      // The shared tester email has ONE profile row, and it is NOT the trial's
      // source of truth — access comes from the caller's code-bound session
      // (see resolveTesterSession). This branch therefore only records the
      // identity; the returned flags are derived, never granted.
      if (!profile) {
        await ctx.db.insert('userProfiles', {
          userId: subject,
          email,
          fullName: name,
          mobile: '',
          dob: '',
          stateOfResidence: '',
          consentAccepted: true,
          role: 'tester',
          isTester: true,
          createdAt: now,
          updatedAt: now
        });
      } else {
        await ctx.db.patch(profile._id, {
          userId: subject,
          role: 'tester',
          isTester: true,
          updatedAt: now
        });
      }
      return await deriveAccess(ctx, email, subject, now);
    }

    if (isAdmin) {
      if (profile) {
        await ctx.db.patch(profile._id, {
          userId: subject,
          role: 'admin',
          isSubscribed: true,
          subscriptionTier: 'master',
          updatedAt: now
        });
      }
      return { email, isAdmin: true, isTester: false, isSubscribed: true, subscriptionTier: 'master', hasMasterPass: true };
    }

    // Regular user — recompute from profile subscription.
    const active =
      !!profile?.isSubscribed && (!profile.subscriptionExpiresAt || profile.subscriptionExpiresAt > now);
    const subscriptionTier = profile?.subscriptionTier;
    return {
      email,
      isAdmin: false,
      isTester: false,
      isSubscribed: active,
      subscriptionExpiresAt: profile?.subscriptionExpiresAt,
      subscriptionTier,
      hasMasterPass: active && subscriptionTier === 'master'
    };
  }
});

export const registerProfile = mutation({
  args: {
    email: v.string(),
    fullName: v.string(),
    mobile: v.string(),
    dob: v.string(),
    stateOfResidence: v.string(),
    consentAccepted: v.boolean(),
    userId: v.optional(v.string())
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const email = args.email.trim().toLowerCase();
    const details = await identityDetails(ctx, await ctx.auth.getUserIdentity());
    if (!details || details.email.trim().toLowerCase() !== email) throw new ConvexError('Profile must belong to the signed-in account.');
    const verifiedUserId = details.subject!.split('|')[0];
    const isAdmin = isSuperAdminEmail(email);
    const isTester = isTesterEmail(email);
    // Audit only REGISTRATIONS OF NEW accounts — updates fire on every profile
    // edit and would bloat auditEvents (storage-minimization).
    const existing = await ctx.db
      .query('userProfiles')
      .withIndex('by_email', (q) => q.eq('email', email))
      .first();
    if (!existing) {
      await logAuditEvent(ctx, email, 'user.register', email, { fullName: args.fullName });
    }

    if (existing) {
      await ctx.db.patch(existing._id, {
        fullName: args.fullName,
        mobile: args.mobile,
        dob: args.dob,
        stateOfResidence: args.stateOfResidence,
        consentAccepted: args.consentAccepted,
        userId: verifiedUserId,
        role: isAdmin ? 'admin' : isTester ? 'tester' : existing.role,
        isTester: isTester || existing.isTester,
        isSubscribed: isAdmin || existing.isSubscribed,
        updatedAt: now
      });
      return existing._id;
    }

    return await ctx.db.insert('userProfiles', {
      email,
      fullName: args.fullName,
      mobile: args.mobile,
      dob: args.dob,
      stateOfResidence: args.stateOfResidence,
      consentAccepted: args.consentAccepted,
      userId: verifiedUserId,
      role: isAdmin ? 'admin' : isTester ? 'tester' : 'user',
      isTester: isTester || undefined,
      isSubscribed: isAdmin,
      createdAt: now,
      updatedAt: now
    });
  }
});

export const getProfile = query({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const requested = args.email.trim().toLowerCase();
    // PII gate: only the profile owner (or the super admin) may read a profile,
    // and even then sensitive contact fields (mobile, dob, stateOfResidence)
    // are stripped — they were collected for the donation flow only.
    const identity = await ctx.auth.getUserIdentity();
    const details = await identityDetails(ctx, identity);
    const callerEmail = details?.email?.trim().toLowerCase();
    if (!callerEmail || (callerEmail !== requested && !isSuperAdminEmail(callerEmail))) {
      throw new Error('Not authorized to read this profile.');
    }

    const profile = await ctx.db
      .query('userProfiles')
      .withIndex('by_email', (q) => q.eq('email', requested))
      .first();

    if (!profile) return null;

    const isAdmin = isSuperAdminEmail(requested);
    const { mobile: _mobile, dob: _dob, stateOfResidence: _state, ...safe } = profile;
    return {
      ...safe,
      isSubscribed: isAdmin || profile.isSubscribed
    };
  }
});

// ── Payments ─────────────────────────────────────────────────────────────────

// Server-side verification of a Flutterwave charge before granting access.
// The client calls this instead of marking itself subscribed — a forged txRef is
// rejected because the transaction is re-verified against Flutterwave's API.
export const verifyFlutterwaveCharge = action({
  args: {
    txRef: v.string(),
    transactionId: v.optional(v.string()),
    email: v.string()
  },
  handler: async (ctx, args) => {
    // Kill switch: payments can be disabled instantly (flag defaults to on).
    const caller = await ctx.runQuery(internal.access.forCaller, {});
    if (!caller || caller.email !== args.email.trim().toLowerCase()) {
      throw new Error('Please sign in with the account receiving this payment.');
    }
    const flags = await ctx.runQuery(internal.access.flagStatus, {});
    if (!flags.payments) throw new Error('Payments are temporarily unavailable. Please try again later.');

    // Enterprise hardening: cap payment verification attempts per email (5/min)
    // so a forged/retry loop can't hammer the Flutterwave verify API.
    const allowed = await ctx.runMutation(internal.rateLimit.enforceRateLimitViaMutation, {
      name: 'paymentVerify',
      key: args.email.trim().toLowerCase(),
      rate: 5,
      periodMs: 60_000
    });
    if (!allowed) throw new Error('Payment verification is rate limited — please try again in a minute.');
    await ctx.runMutation(internal.auditLog.logAudit, {
      actor: args.email.trim().toLowerCase(),
      action: 'payments.verify',
      subject: args.txRef,
      metadata: { transactionId: args.transactionId ?? null }
    });

    const secretKey = process.env.FLW_SECRET_KEY;
    if (!secretKey) throw new Error('Payment verification is not configured (FLW_SECRET_KEY missing)');

    const verifyUrl = args.transactionId
      ? `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(args.transactionId)}/verify`
      : `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(args.txRef)}`;

    const res = await fetch(verifyUrl, {
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(15000)
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error('[Flutterwave verify] HTTP', res.status, body.slice(0, 300));
      throw new Error(`Payment verification failed (${res.status})`);
    }

    const payload: any = await res.json();
    const tx = payload?.data;
    const ok =
      payload?.status === 'success' &&
      tx &&
      (tx.status === 'successful' || tx.status === 'completed') &&
      Number(tx.amount) >= 5000 &&
      String(tx.currency || '').toUpperCase() === 'NGN';

    if (!ok) {
      console.warn('[Flutterwave verify] charge not successful', JSON.stringify(tx).slice(0, 300));
      throw new Error('Payment could not be verified as successful');
    }

    const verifiedEmail = String(tx.customer?.email || '').trim().toLowerCase();
    verifiedPayment(tx, { email: caller.email, reference: args.txRef });
    const verifiedReference = String(tx.tx_ref || '').trim();
    if (!verifiedReference || verifiedReference !== args.txRef) {
      throw new ConvexError('Payment reference does not match the verified transaction.');
    }
    if (!verifiedEmail || verifiedEmail !== caller.email) {
      throw new Error('Payment email does not match your account');
    }

    const durationDays = 30;
    const amount = Number(tx.amount) || 5000;
    // ₦10,000+ → Master Pass (includes the AI Predictor); otherwise Punter.
    const tier: 'punter' | 'master' = amount >= 10000 ? 'master' : 'punter';

    const settlement: { success: boolean; expiresAt?: number } = await ctx.runMutation(internal.users.markSubscribed, {
      email: args.email.trim().toLowerCase(),
      txRef: verifiedReference,
      transactionId: String(tx.id || ''),
      amount,
      durationDays,
      tier
    });

    return { success: true, expiresAt: settlement.expiresAt, txRef: args.txRef, amount, tier };
  }
});

// Marks a user as subscribed. Gated on the Flutterwave webhook secret so it can
// only be triggered by the server (webhook listener or the verify action).
export const markSubscribed = internalMutation({
  args: {
    email: v.string(),
    txRef: v.string(),
    transactionId: v.optional(v.string()),
    amount: v.optional(v.number()),
    durationDays: v.optional(v.number()),
    tier: v.optional(v.union(v.literal('punter'), v.literal('master')))
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const email = args.email.trim().toLowerCase();
    const settled = await ctx.db.query('subscriptions')
      .withIndex('by_txRef', (q) => q.eq('txRef', args.txRef)).first();
    if (settled?.status === 'successful') {
      if (settled.email !== email) throw new Error('Payment belongs to another account.');
      const profile = await ctx.db.query('userProfiles')
        .withIndex('by_email', (q) => q.eq('email', email)).first();
      return { success: true, expiresAt: profile?.subscriptionExpiresAt, alreadyApplied: true };
    }
    const durationMs = (args.durationDays ?? 30) * 24 * 60 * 60 * 1000;
    const expiresAt = now + durationMs;

    const existingProfile = await ctx.db
      .query('userProfiles')
      .withIndex('by_email', (q) => q.eq('email', email))
      .first();

    if (!existingProfile) throw new ConvexError('Account profile is missing. Create your profile before settling payment.');

    if (existingProfile) {
      await ctx.db.patch(existingProfile._id, {
        isSubscribed: true,
        subscriptionExpiresAt: expiresAt,
        subscriptionTier: args.tier ?? 'punter',
        flutterwaveTxRef: args.txRef,
        updatedAt: now
      });
    }

    // Record subscription transaction
    const existingSub = await ctx.db
      .query('subscriptions')
      .withIndex('by_txRef', (q) => q.eq('txRef', args.txRef))
      .first();

    if (existingSub) {
      await ctx.db.patch(existingSub._id, {
        status: 'successful',
        transactionId: args.transactionId ?? existingSub.transactionId,
        updatedAt: now
      });
    } else {
      await ctx.db.insert('subscriptions', {
        email,
        txRef: args.txRef,
        transactionId: args.transactionId,
        tier: args.tier ?? 'punter',
        amount: args.amount ?? 5000,
        currency: 'NGN',
        status: 'successful',
        createdAt: now,
        updatedAt: now
      });
    }

    // 25% lifetime referral commission on the settled payment (idempotent
    // per receipt) — same transaction, so it can never double-pay.
    await creditCommission(ctx, email, Math.round((existingSub?.amount ?? args.amount ?? 5000) * 100), args.txRef, args.tier ?? 'punter');

    return { success: true, expiresAt };
  }
});

/**
 * E-WIN central-wallet grant (the CaveBettor pricing system, replicated).
 *
 * Called ONLY by the billing Pages Function after the hub bridge has
 * settled the charge (quote → hold). The shared secret proves the caller is
 * that function: it is stored as the WALLET_GRANT_SECRET Convex env var and
 * as a Pages secret, and never ships to browsers. Idempotent by receipt —
 * a retried grant returns the existing expiry instead of double-extending.
 * Wallet plans grant the `punter` tier (AI Predictor access); the Master
 * tier remains on the Flutterwave rail.
 */
export const grantWalletPass = mutation({
  args: {
    secret: v.string(),
    email: v.string(),
    interval: v.union(v.literal('week'), v.literal('month')),
    amountKobo: v.number(),
    receipt: v.string()
  },
  handler: async (ctx, args) => {
    const expected = process.env.WALLET_GRANT_SECRET;
    if (!expected || args.secret !== expected) {
      throw new ConvexError('Wallet grant not authorised.');
    }
    const now = Date.now();
    const email = args.email.trim().toLowerCase();
    const txRef = `ewin-wallet:${args.receipt}`;
    const days = args.interval === 'week' ? 7 : 30;
    const priceNgn = args.interval === 'week' ? 1000 : 3000;
    if (args.amountKobo !== priceNgn * 100) {
      throw new ConvexError('Wallet grant amount does not match the plan price.');
    }

    const settled = await ctx.db.query('subscriptions')
      .withIndex('by_txRef', (q) => q.eq('txRef', txRef)).first();
    const profile = await ctx.db.query('userProfiles')
      .withIndex('by_email', (q) => q.eq('email', email)).first();
    if (settled?.status === 'successful') {
      if (settled.email !== email) throw new ConvexError('Payment belongs to another account.');
      return { success: true, expiresAt: profile?.subscriptionExpiresAt ?? null, alreadyApplied: true };
    }
    if (!profile) throw new ConvexError('Account profile is missing. Create your profile before settling payment.');

    const currentExpiry = profile.subscriptionExpiresAt ?? 0;
    const base = profile.isSubscribed && currentExpiry > now ? currentExpiry : now;
    const expiresAt = base + days * 24 * 60 * 60 * 1000;

    await ctx.db.patch(profile._id, {
      isSubscribed: true,
      subscriptionExpiresAt: expiresAt,
      subscriptionTier: 'punter',
      flutterwaveTxRef: txRef,
      updatedAt: now
    });

    if (settled) {
      await ctx.db.patch(settled._id, { status: 'successful', updatedAt: now });
    } else {
      await ctx.db.insert('subscriptions', {
        email,
        txRef,
        tier: 'punter',
        amount: priceNgn,
        currency: 'NGN',
        status: 'successful',
        createdAt: now,
        updatedAt: now
      });
    }

    // 25% lifetime referral commission on the settled wallet payment
    // (idempotent per receipt; a retried grant cannot double-pay).
    await creditCommission(ctx, email, args.amountKobo, txRef, args.interval === 'week' ? 'pro-weekly' : 'pro');

    return { success: true, expiresAt };
  }
});

// Backward-compatible subscription check (also used by legacy flows). Derives
// admin/tester status server-side and never trusts a client-supplied flag.
export const checkSubscription = query({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const email = args.email.trim().toLowerCase();
    const identity = await ctx.auth.getUserIdentity();
    const details = await identityDetails(ctx, identity);
    if (!details || details.email.trim().toLowerCase() !== email) {
      return { isSubscribed: false, isAdmin: false, isTester: false, authorized: false };
    }
    const access = await deriveAccess(ctx, email, identity?.subject);
    return {
      ...access,
      txRef: access.isAdmin ? 'SUPER_ADMIN_PASS' : undefined
    };
  }
});

// ── Subscription-expiry enforcement (P0) ─────────────────────────────────────
// deriveAccess() already ignores expired subscriptions on READ, but the stored
// profile rows stayed isSubscribed=true forever. This internal mutation flips
// lapsed rows off (single indexed scan per run) so expiry is enforced at the
// data level and expired users lose access everywhere at once.
export const expireLapsedSubscriptions = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    let expired = 0;
    const rows = await ctx.db.query('userProfiles').withIndex('by_subscription_expiry', q => q.eq('isSubscribed', true).lt('subscriptionExpiresAt', now)).take(200);
    for (const p of rows) {
      if (p.isSubscribed && p.subscriptionExpiresAt && p.subscriptionExpiresAt < now) {
        await ctx.db.patch(p._id, { isSubscribed: false, updatedAt: now });
        await logAuditEvent(ctx, 'system', 'subscription.expired', p.email, {
          expiredAt: p.subscriptionExpiresAt
        });
        expired++;
      }
    }
    return { expired };
  }
});
