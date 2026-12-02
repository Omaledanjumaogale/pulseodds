// ── Convex Auth token housekeeping ────────────────────────────────────────────
//
// WHY THIS EXISTS
//
// `@convex-dev/auth` refreshes a session by INSERTING a new `authRefreshTokens`
// row and only marking the previous one `firstUsedTime` (it keeps the chain for
// a 10-second reuse window and for subtree revocation). It never deletes the
// used rows, and a session lives for 30 days. The live deployment reached
// 4.2 million refresh-token documents (~85 MB) — the second-largest table.
//
// The previous sweep tried `ctx.db.query('authRefreshTokens').collect()`, which
// cannot read millions of documents inside one mutation: the read threw, the
// `catch` swallowed it, and NOTHING was ever deleted. That is why the table grew
// without bound.
//
// This module reads and deletes in small cursor pages instead, so a pass always
// stays inside transaction limits, and it is safe to run often:
//
//   • a token is deleted only once it is EXPIRED, or once it has been USED and
//     is far past the library's 10-second reuse window — never the active
//     (never-used) token a live client is holding;
//   • the action chains itself until the backlog is drained, then the cron keeps
//     it flat;
//   • a missing optional column never aborts the pass.

import { v } from 'convex/values';
import { action, internalAction, internalMutation, mutation } from './_generated/server';
import { internal } from './_generated/api';
import { requireAdmin, requireAdminInAction } from './access';

/** Comfortably beyond @convex-dev/auth's 10s refresh-token reuse window. */
const USED_TOKEN_GRACE_MS = 10 * 60 * 1000;
const PAGE_SIZE = 250;
const MAX_CHAIN = 5000;

type BatchResult = {
  deleted: number;
  scanned: number;
  cursor: string | null;
  isDone: boolean;
};

/** One bounded page of used/expired refresh tokens. */
export const pruneAuthTokensBatch = internalMutation({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<BatchResult> => {
    const now = Date.now();
    const limit = Math.min(Math.max(args.limit ?? PAGE_SIZE, 25), 500);
    const page = await ctx.db.query('authRefreshTokens').paginate({
      cursor: args.cursor ?? null,
      numItems: limit
    });

    let deleted = 0;
    for (const token of page.page) {
      const usedAt = typeof (token as any).firstUsedTime === 'number' ? (token as any).firstUsedTime : null;
      const expiresAt = typeof token.expirationTime === 'number' ? token.expirationTime : null;
      const expired = expiresAt !== null && expiresAt < now;
      const usedLongAgo = usedAt !== null && usedAt < now - USED_TOKEN_GRACE_MS;
      if (!expired && !usedLongAgo) continue;
      await ctx.db.delete(token._id);
      deleted++;
    }

    return { deleted, scanned: page.page.length, cursor: page.continueCursor, isDone: page.isDone };
  }
});

/** One bounded page of expired auth sessions (their tokens are pruned too). */
export const pruneAuthSessionsBatch = internalMutation({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<BatchResult> => {
    const now = Date.now();
    const limit = Math.min(Math.max(args.limit ?? 100, 10), 300);
    const page = await ctx.db.query('authSessions').paginate({
      cursor: args.cursor ?? null,
      numItems: limit
    });

    let deleted = 0;
    for (const session of page.page) {
      const expiresAt = typeof (session as any).expirationTime === 'number' ? (session as any).expirationTime : null;
      if (expiresAt === null || expiresAt >= now) continue;
      const tokens = await ctx.db
        .query('authRefreshTokens')
        .withIndex('sessionId', (q: any) => q.eq('sessionId', session._id))
        .take(100);
      for (const token of tokens) await ctx.db.delete(token._id);
      await ctx.db.delete(session._id);
      deleted++;
    }

    return { deleted, scanned: page.page.length, cursor: page.continueCursor, isDone: page.isDone };
  }
});

/**
 * Drain refresh tokens in bounded passes, chaining until the table is clean.
 * Triggered every 15 minutes by the cron and on demand from the admin console.
 */
export const pruneAuthTokens = internalAction({
  args: { batches: v.optional(v.number()), chain: v.optional(v.number()) },
  handler: async (
    ctx,
    args
  ): Promise<{ deletedTokens: number; deletedSessions: number; done: boolean; passes: number }> => {
    const budget = Math.min(Math.max(args.batches ?? 20, 1), 200);
    const chain = args.chain ?? 0;
    let cursor: string | undefined;
    let deletedTokens = 0;
    let deletedSessions = 0;
    let done = false;
    let passes = 0;

    for (let i = 0; i < budget; i++) {
      const result: BatchResult = await ctx.runMutation(internal.authMaintenance.pruneAuthTokensBatch, {
        cursor
      });
      deletedTokens += result.deleted;
      passes++;
      cursor = result.cursor ?? undefined;
      if (result.isDone) {
        done = true;
        break;
      }
    }

    // Sessions are far fewer than tokens; one bounded pass per invocation.
    try {
      const sessions: BatchResult = await ctx.runMutation(
        internal.authMaintenance.pruneAuthSessionsBatch,
        {}
      );
      deletedSessions = sessions.deleted;
    } catch {
      /* session table empty or column missing — nothing to do */
    }

    if (!done && chain < MAX_CHAIN) {
      await ctx.scheduler.runAfter(1_000, internal.authMaintenance.pruneAuthTokens, {
        batches: budget,
        chain: chain + 1
      });
    } else if (deletedTokens > 0 || deletedSessions > 0) {
      await ctx.runMutation(internal.cronHealth.stampCron, {
        job: 'authTokens',
        ok: true,
        note: `tokens:${deletedTokens} sessions:${deletedSessions}`
      });
    }

    return { deletedTokens, deletedSessions, done, passes };
  }
});

/** Admin console entry point for an immediate drain. */
export const drainAuthTokens = mutation({
  args: { batches: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    await ctx.scheduler.runAfter(0, internal.authMaintenance.pruneAuthTokens, {
      batches: Math.min(Math.max(args.batches ?? 40, 1), 200)
    });
    return { scheduled: true };
  }
});

/** Admin probe: bounded counts so the console can show the live token backlog. */
export const tokenStatus = action({
  args: {},
  handler: async (ctx): Promise<{ sampled: number; stale: number; note: string }> => {
    await requireAdminInAction(ctx);
    const sample: any = await ctx.runMutation(internal.authMaintenance.sampleTokens, {});
    return sample;
  }
});

export const sampleTokens = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db.query('authRefreshTokens').take(1000);
    let stale = 0;
    for (const token of rows) {
      const usedAt = typeof (token as any).firstUsedTime === 'number' ? (token as any).firstUsedTime : null;
      const expiresAt = typeof token.expirationTime === 'number' ? token.expirationTime : null;
      if ((expiresAt !== null && expiresAt < now) || (usedAt !== null && usedAt < now - USED_TOKEN_GRACE_MS)) {
        stale++;
      }
    }
    return {
      sampled: rows.length,
      stale,
      note: 'Bounded sample of the oldest 1,000 refresh-token rows.'
    };
  }
});
