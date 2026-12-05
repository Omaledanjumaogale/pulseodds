// ── Authentication (Convex + Better Auth) ─────────────────────────────────────
//
// Migrated from @convex-dev/auth to @convex-dev/better-auth. Better Auth owns
// the session/account tables (via the `betterAuth` component) and issues the
// JWTs that Convex validates through `convex/auth.config.ts`.
//
// Three ways in, all ending in the SAME better-auth session:
//   1. `adminSignIn`  – super-admin login (verified against deployment env).
//   2. `hubSignIn`    – E-WIN central hub login.
//   3. stock better-auth email/password (sign-up / sign-in).

import { createClient, type GenericCtx } from '@convex-dev/better-auth';
import { convex } from '@convex-dev/better-auth/plugins';
import { components } from './_generated/api';
import type { DataModel } from './_generated/dataModel';
import { query, action, mutation } from './_generated/server';
import { v, ConvexError } from 'convex/values';
import { betterAuth } from 'better-auth/minimal';
import authConfig from './auth.config';
import { hubConfigured, hubAppUrl, hubSignIn as hubVerifyCredentials, HubError } from './hubClient';

declare const process: { env: Record<string, string | undefined> };

export const authComponent = createClient<DataModel>((components as any).betterAuth);

const siteUrl = process.env.SITE_URL || process.env.CONVEX_SITE_URL || 'https://gallant-minnow-735.eu-west-1.convex.site';

export const createAuth = (ctx: GenericCtx<DataModel>) => {
  return betterAuth({
    baseURL: siteUrl,
    database: authComponent.adapter(ctx),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },
    plugins: [convex({ authConfig })],
  });
};

export const getCurrentUser = query({
  args: {},
  handler: async (ctx) => {
    return await authComponent.getAuthUser(ctx);
  },
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function superAdminEmail(): string {
  return (process.env.SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
}

function testerEmail(): string {
  return (process.env.TESTER_EMAIL || '').trim().toLowerCase();
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ── 1. Super-admin login ──────────────────────────────────────────────────────

export const adminSignIn = action({
  args: { email: v.string(), password: v.string() },
  handler: async (ctx, args): Promise<{ token: string; refreshToken: string | null; subject: string | null; email: string; isAdmin: true }> => {
    const adminEmail = superAdminEmail();
    if (!adminEmail) {
      throw new ConvexError('Super-admin sign-in is not configured on this deployment. Set SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD.');
    }
    const adminPassword = process.env.SUPER_ADMIN_PASSWORD || '';
    if (!adminPassword) {
      throw new ConvexError('Super-admin sign-in is not configured: SUPER_ADMIN_PASSWORD is missing.');
    }
    const mail = args.email.trim().toLowerCase();
    if (mail !== adminEmail) throw new ConvexError('These credentials are not the super-admin account.');
    if (args.password !== adminPassword) throw new ConvexError('That email and password do not match the super-admin account.');

    const auth = createAuth(ctx);
    // Ensure the account exists with the configured password.
    try {
      await auth.api.signUpEmail({ body: { email: adminEmail, password: adminPassword, name: 'Super Admin' } });
    } catch {
      // Already exists — repair password is not supported by better-auth signUp; ignore.
    }
    const res: any = await auth.api.signInEmail({ body: { email: adminEmail, password: adminPassword } });
    const token = res?.token ?? res?.session?.token;
    if (!token) throw new ConvexError('Could not issue a session for the super-admin account.');
    return { token, refreshToken: null, subject: res?.user?.id ?? null, email: adminEmail, isAdmin: true };
  },
});

// ── 2. E-WIN central hub login ───────────────────────────────────────────────

export const hubSignIn = action({
  args: { email: v.string(), password: v.string() },
  handler: async (ctx, args): Promise<{ token: string; refreshToken: string | null; subject: string | null; email: string }> => {
    if (!hubConfigured()) {
      throw new ConvexError(`E-WIN Hub sign-in is disabled. Sign in with your PulseOdds password, or use the hub at ${hubAppUrl()}.`);
    }
    const mail = args.email.trim().toLowerCase();
    if (!mail) throw new ConvexError('Enter your email address.');

    let identity: any;
    try {
      identity = await hubVerifyCredentials(mail, args.password);
    } catch (error: any) {
      if (error instanceof HubError) throw new ConvexError(error.message);
      throw new ConvexError('E-WIN Hub could not verify those credentials. Please try again.');
    }

    const localSecret = randomSecret();
    const auth = createAuth(ctx);
    const email = identity.email;
    try {
      await auth.api.signUpEmail({ body: { email, password: localSecret, name: identity.name || email.split('@')[0] } });
    } catch {
      // Already exists.
    }
    const res: any = await auth.api.signInEmail({ body: { email, password: localSecret } });
    const token = res?.token ?? res?.session?.token;
    if (!token) throw new ConvexError('Could not issue a session for the hub account.');
    return { token, refreshToken: null, subject: res?.user?.id ?? null, email };
  },
});

// ── 3. Diagnostics ────────────────────────────────────────────────────────────

export const status = query({
  args: {},
  handler: async () => ({
    password: true,
    superAdmin: Boolean(superAdminEmail()) && Boolean(process.env.SUPER_ADMIN_PASSWORD),
    superAdminEmailConfigured: Boolean(superAdminEmail()),
    superAdminPasswordConfigured: Boolean(process.env.SUPER_ADMIN_PASSWORD),
    tester: Boolean(testerEmail()) && Boolean(process.env.TESTER_PASSWORD),
    hub: hubConfigured(),
    hubUrl: hubConfigured() ? (process.env.EWIN_HUB_SITE_URL || 'https://affable-dragon-883.eu-west-1.convex.site').replace(/\/+$/, '') : null,
    tokens: Boolean(process.env.BETTER_AUTH_SECRET)
  }),
});

// Re-export for compatibility with code expecting `auth`/`signIn`/`signOut`.
export const auth = createAuth;
export const signIn = createAuth;
export const signOut = createAuth;
export const store = createAuth;
export const isAuthenticated = createAuth;
