// ── Account administration (super-admin only) ─────────────────────────────────
// After the better-auth migration, accounts live in the better-auth component
// database and are managed through its API. This legacy reset helper is retained
// as a no-op stub so callers keep compiling.

import { action } from './_generated/server';
import { v } from 'convex/values';
import { ConvexError } from 'convex/values';
import { requireAdminInAction } from './access';

export const resetAccountPassword = action({
  args: { email: v.string(), newPassword: v.string() },
  handler: async (ctx) => {
    await requireAdminInAction(ctx);
    throw new ConvexError('Account password reset is managed by better-auth; use the auth component admin API.');
  }
});
