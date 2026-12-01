// ── Authentication ────────────────────────────────────────────────────────────
// Three ways in, all ending in the SAME @convex-dev/auth session (so every
// existing access gate — `ctx.auth.getUserIdentity()`, `requireAdmin`,
// `requireMasterPass` — keeps working unchanged):
//
//   1. `adminSignIn`  – super-admin login. Credentials are checked against the
//      deployment env (SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD) and the local
//      password account is provisioned or repaired on the spot. This is what
//      makes the admin console reachable on a fresh deployment, after a
//      password rotation, or after a seeding mistake — no manual script needed.
//   2. `hubSignIn`    – E-WIN central hub login, matching the rest of the E-WIN
//      fleet: the hub verifies the password server-to-server and this app keeps
//      only a local account whose password it rotates on every hub login.
//   3. `signIn`       – the stock @convex-dev/auth Password provider, kept for
//      ordinary punters/tester accounts created in this app.
//
// `status` reports which credential sources are configured (booleans only) so
// the login page can explain a failure instead of showing "Server Error".

import {
  convexAuth,
  createAccount,
  retrieveAccount,
  modifyAccountCredentials
} from '@convex-dev/auth/server';
import { Password } from '@convex-dev/auth/providers/Password';
import { action, query } from './_generated/server';
import type { ActionCtx } from './_generated/server';
import { api } from './_generated/api';
import { v, ConvexError } from 'convex/values';
import { hubConfigured, hubAppUrl, hubSignIn as hubVerifyCredentials, HubError } from './hubClient';

declare const process: { env: Record<string, string | undefined> };

function superAdminEmail(): string {
  return (process.env.SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
}

function testerEmail(): string {
  return (process.env.TESTER_EMAIL || '').trim().toLowerCase();
}

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [
    Password({
      profile(params) {
        const email = String(params.email ?? '').trim();
        if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          throw new ConvexError('Please enter a valid email address.');
        }
        if (params.flow === 'signUp') {
          const normalized = email.toLowerCase();
          // Privileged addresses are provisioned, never self-registered. The
          // super admin is created/repaired by `auth:adminSignIn`; the shared
          // tester identity is issued by the administrator.
          const admin = superAdminEmail();
          if (admin && normalized === admin) {
            const secret = process.env.SUPER_ADMIN_PASSWORD || '';
            if (!secret || params.password !== secret) {
              throw new ConvexError(
                'This account is provisioned by the administrator. Use the issued super-admin credentials.'
              );
            }
          }
          const tester = testerEmail();
          if (tester && normalized === tester) {
            const secret = process.env.TESTER_PASSWORD || '';
            if (!secret || params.password !== secret) {
              throw new ConvexError(
                'This account is provisioned by the administrator. Use the issued tester credentials.'
              );
            }
          }
        }
        return { email: params.flow === 'signUp' ? email.toLowerCase() : email };
      }
    })
  ]
});

// ── Shared helpers ────────────────────────────────────────────────────────────

/** A local-only credential for hub-managed accounts (rotated on every hub login). */
function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Read the `sub` claim (`userId|sessionId`) out of an issued Convex Auth JWT. */
function subjectFromToken(token: string): string | null {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const padded = payload.replace(/-/g, '+').replace(/_/g, '/');
    const json = typeof atob === 'function' ? atob(padded) : '';
    if (!json) return null;
    const sub = JSON.parse(json)?.sub;
    return typeof sub === 'string' ? sub : null;
  } catch {
    return null;
  }
}

type SessionTokens = { token: string; refreshToken: string | null; subject: string | null };

/**
 * Run the stock Password sign-in for an account that is known to exist (it was
 * just created or its credentials were just repaired) and return its tokens.
 */
async function signInKnownAccount(
  ctx: ActionCtx,
  email: string,
  password: string
): Promise<SessionTokens> {
  const res: any = await ctx.runAction(api.auth.signIn, {
    provider: 'password',
    params: { flow: 'signIn', email, password },
    calledBy: 'auth.privilegedSignIn'
  });
  const tokens = res?.tokens ?? res?.signedIn?.tokens ?? null;
  let token: string | undefined =
    typeof tokens?.token === 'string' ? tokens.token : undefined;
  let refreshToken: string | null =
    typeof tokens?.refreshToken === 'string' ? tokens.refreshToken : null;
  if (!token && Array.isArray(tokens)) {
    const arr = tokens as any[];
    token = arr.find((t) => t?.name === 'auth')?.value ?? arr[0]?.value;
    refreshToken = arr.find((t) => t?.name === '__refreshToken')?.value ?? null;
  }
  if (!token) {
    throw new ConvexError(
      'The account was verified but no session could be issued. Check that JWT_PRIVATE_KEY and JWKS are set on the Convex deployment.'
    );
  }
  return { token, refreshToken, subject: subjectFromToken(token) };
}

/**
 * Make sure a Password account exists for `email` with exactly `password`.
 * Creating the account is what a fresh deployment was missing: without it
 * `signIn` can only ever fail, which is why privileged logins appeared "broken".
 */
async function ensurePasswordAccount(
  ctx: ActionCtx,
  email: string,
  password: string,
  name: string
): Promise<void> {
  const mail = email.trim();
  let existing = false;
  try {
    await retrieveAccount(ctx, { provider: 'password', account: { id: mail } });
    existing = true;
  } catch {
    existing = false;
  }

  if (existing) {
    await modifyAccountCredentials(ctx, {
      provider: 'password',
      account: { id: mail, secret: password }
    });
    return;
  }

  try {
    await createAccount(ctx, {
      provider: 'password',
      account: { id: mail, secret: password },
      profile: { email: mail, name },
      // An existing `users` row with this verified email (for example one
      // created by a previous seeding attempt) is reused instead of duplicated.
      shouldLinkViaEmail: true
    });
  } catch (error: any) {
    // A concurrent sign-in may have created it between the check and the insert.
    try {
      await modifyAccountCredentials(ctx, {
        provider: 'password',
        account: { id: mail, secret: password }
      });
    } catch {
      throw new ConvexError(
        `Could not provision the account for ${mail}: ${String(error?.message || error).slice(0, 160)}`
      );
    }
  }
}

// ── 1. Super-admin login ──────────────────────────────────────────────────────

/**
 * Super-admin sign-in.
 *
 * The deployment env is authoritative: the configured SUPER_ADMIN_PASSWORD
 * always works, and the local account is created or repaired to match it. This
 * removes every previous failure mode — missing seed, wrong stored hash,
 * rotated password, casing mismatch.
 */
export const adminSignIn = action({
  args: { email: v.string(), password: v.string() },
  handler: async (ctx, args): Promise<SessionTokens & { email: string; isAdmin: true }> => {
    const adminEmail = superAdminEmail();
    if (!adminEmail) {
      throw new ConvexError(
        'Super-admin sign-in is not configured on this deployment. Set SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD in the Convex dashboard (Settings → Environment Variables).'
      );
    }
    const adminPassword = process.env.SUPER_ADMIN_PASSWORD || '';
    if (!adminPassword) {
      throw new ConvexError(
        'Super-admin sign-in is not configured: SUPER_ADMIN_PASSWORD is missing on this Convex deployment.'
      );
    }

    const mail = args.email.trim().toLowerCase();
    if (!mail) throw new ConvexError('Enter your super-admin email address.');
    if (mail !== adminEmail) throw new ConvexError('These credentials are not the super-admin account.');

    if (args.password !== adminPassword) {
      // Not the configured password: still allow the account's own current
      // password (e.g. one set from the admin console) instead of locking the
      // owner out, but never provision anything from an unverified secret.
      const tokens = await signInKnownAccount(ctx, adminEmail, args.password).catch(() => null);
      if (!tokens) {
        throw new ConvexError('That email and password do not match the super-admin account.');
      }
      return { ...tokens, email: adminEmail, isAdmin: true };
    }

    await ensurePasswordAccount(ctx, adminEmail, adminPassword, 'Super Admin');
    const tokens = await signInKnownAccount(ctx, adminEmail, adminPassword);
    return { ...tokens, email: adminEmail, isAdmin: true };
  }
});

// ── 2. E-WIN central hub login ────────────────────────────────────────────────

/**
 * Sign in with the central E-WIN Hub identity used across the whole fleet.
 * The hub is the single source of truth for the password; this app stores only
 * a local secret it rotates on every successful hub sign-in.
 */
export const hubSignIn = action({
  args: { email: v.string(), password: v.string() },
  handler: async (ctx, args): Promise<SessionTokens & { email: string }> => {
    if (!hubConfigured()) {
      throw new ConvexError(
        `E-WIN Hub sign-in is disabled on this deployment. Sign in with your PulseOdds password, or use the hub at ${hubAppUrl()}.`
      );
    }
    const mail = args.email.trim().toLowerCase();
    if (!mail) throw new ConvexError('Enter your email address.');

    let identity;
    try {
      identity = await hubVerifyCredentials(mail, args.password);
    } catch (error) {
      if (error instanceof HubError) throw new ConvexError(error.message);
      throw new ConvexError('E-WIN Hub could not verify those credentials. Please try again.');
    }

    const localSecret = randomSecret();
    await ensurePasswordAccount(
      ctx,
      identity.email,
      localSecret,
      identity.name || identity.email.split('@')[0]
    );
    const tokens = await signInKnownAccount(ctx, identity.email, localSecret);
    return { ...tokens, email: identity.email };
  }
});

// ── 3. Diagnostics ────────────────────────────────────────────────────────────

/**
 * Which credential sources are usable on this deployment. Booleans only — no
 * secret values — so the login screen can tell the operator exactly what is
 * missing instead of failing with an opaque "Server Error".
 */
export const status = query({
  args: {},
  handler: async () => ({
    password: true,
    superAdmin: Boolean(superAdminEmail()) && Boolean(process.env.SUPER_ADMIN_PASSWORD),
    superAdminEmailConfigured: Boolean(superAdminEmail()),
    superAdminPasswordConfigured: Boolean(process.env.SUPER_ADMIN_PASSWORD),
    tester: Boolean(testerEmail()) && Boolean(process.env.TESTER_PASSWORD),
    hub: hubConfigured(),
    hubUrl: hubConfigured() ? hubSiteUrlSafe() : null,
    tokens: Boolean(process.env.JWKS) && Boolean(process.env.JWT_PRIVATE_KEY)
  })
});

function hubSiteUrlSafe(): string {
  // Never expose credentials — this is just an origin used for the UI hint.
  return (process.env.EWIN_HUB_SITE_URL || 'https://affable-dragon-883.eu-west-1.convex.site').replace(/\/+$/, '');
}
