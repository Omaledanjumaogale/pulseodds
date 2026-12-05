// ── Auth token housekeeping (no-op after better-auth migration) ──────────────
// @convex-dev/better-auth manages its own session/account tables inside the
// `betterAuth` component database, so the legacy @convex-dev/auth refresh-token
// sweeps no longer apply. These exports are retained as no-ops so callers
// (crons, hygiene, retention) keep compiling.

import { v } from 'convex/values';
import { action, internalAction, internalMutation, mutation } from './_generated/server';
import { internal } from './_generated/api';
import { requireAdmin, requireAdminInAction } from './access';

export const pruneAuthTokensBatch = internalMutation({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async () => ({ deleted: 0, scanned: 0, cursor: null, isDone: true })
});

export const pruneAuthSessionsBatch = internalMutation({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async () => ({ deleted: 0, scanned: 0, cursor: null, isDone: true })
});

export const pruneAuthTokens = internalAction({
  args: { batches: v.optional(v.number()), chain: v.optional(v.number()) },
  handler: async () => ({ deletedTokens: 0, deletedSessions: 0, done: true, passes: 0 })
});

export const drainAuthTokens = mutation({
  args: { batches: v.optional(v.number()) },
  handler: async (ctx) => {
    await requireAdmin(ctx);
    return { scheduled: true };
  }
});

export const tokenStatus = action({
  args: {},
  handler: async (ctx) => {
    await requireAdminInAction(ctx);
    return { sampled: 0, stale: 0, note: 'better-auth manages sessions; legacy sweep disabled.' };
  }
});

export const sampleTokens = internalMutation({
  args: {},
  handler: async () => ({ sampled: 0, stale: 0, note: 'better-auth manages sessions; legacy sweep disabled.' })
});
