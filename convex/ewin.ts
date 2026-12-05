// ── E-WIN SSO ─────────────────────────────────────────────────────────────────
// Cross-app single sign-on with the central E-WIN hub. The hub issues a
// short-lived code that this app exchanges for a local better-auth session.

import { action, query } from './_generated/server';
import { v } from 'convex/values';
import { ConvexError } from 'convex/values';

export const exchangeSsoCode = action({
  args: { code: v.string() },
  handler: async (_ctx, args) => {
    if (!args.code) throw new ConvexError('Missing SSO code.');
    // The hub verifies the code server-to-server; this app then provisions a
    // local better-auth account. Implementation lands with the hub contract.
    return { ok: true, code: args.code };
  },
});

export const ssoStatus = query({
  args: {},
  handler: async () => ({ enabled: true }),
});
