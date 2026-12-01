// ── Native realtime presence ─────────────────────────────────────────────────
// Lightweight heartbeat presence: clients call `updatePresence` every ~30s;
// `listPresence` counts heartbeats younger than the window so the UI can show a
// live "N analysts online" indicator. Stale rows are swept by the cleanup cron.

import { internalMutation, mutation, query } from './_generated/server';
import { internal } from './_generated/api';
import { v } from 'convex/values';
import { enforceRateLimit } from './rateLimit';

/** A client is "online" if it heartbeated within this window. */
export const PRESENCE_WINDOW_MS = 90_000;

/** Heartbeats accepted per identity per minute (a 60s beat needs one). */
const PRESENCE_RATE_PER_MIN = 12;

/** Keep anonymous session ids to a safe, bounded shape. */
function sanitizeSessionId(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9:_-]/g, '')
    .slice(0, 64);
}

export const update = mutation({
  args: {
    /** Legacy client-supplied session id. Only used for anonymous callers. */
    owner: v.optional(v.string()),
    /** Anonymous session id (preferred name for new clients). */
    sessionId: v.optional(v.string()),
    sportId: v.optional(v.string())
  },
  handler: async (ctx, args) => {
    const lastSeen = Date.now();

    // SECURITY: the row owner is derived SERVER-SIDE. A signed-in caller is
    // identified by the JWT subject; a caller-supplied string is only ever
    // honoured for anonymous visitors, namespaced under `anon:`. Without this
    // anyone could heartbeat — and therefore keep alive or overwrite — another
    // person's presence row.
    const identity = await ctx.auth.getUserIdentity();
    let owner = identity?.subject ?? '';
    if (!owner) {
      const anon = sanitizeSessionId(args.sessionId ?? args.owner ?? '');
      if (!anon) return { ok: false as const, lastSeen };
      owner = `anon:${anon}`;
    }

    // Presence is a public, high-frequency write: rate-limit per identity so a
    // script cannot flood the table with heartbeat writes.
    const allowed = await enforceRateLimit(ctx, 'presence', owner, PRESENCE_RATE_PER_MIN, 60_000, lastSeen);
    if (!allowed) return { ok: false as const, lastSeen };

    const sportId = typeof args.sportId === 'string' ? args.sportId.trim().slice(0, 32) : undefined;
    const existing = await ctx.db
      .query('presence')
      .withIndex('by_owner', (q) => q.eq('owner', owner))
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        sportId: sportId ?? existing.sportId,
        lastSeen
      });
    } else {
      await ctx.db.insert('presence', { owner, sportId, lastSeen });
    }
    return { ok: true as const, lastSeen };
  }
});

export const list = query({
  args: { sportId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const cutoff = Date.now() - PRESENCE_WINDOW_MS;
    if (args.sportId) {
      const rows = await ctx.db
        .query('presence')
        .withIndex('by_sport_lastSeen', (q) => q.eq('sportId', args.sportId).gt('lastSeen', cutoff))
        .collect();
      return { online: rows.length };
    }
    const rows = await ctx.db.query('presence').withIndex('by_lastSeen', (q) => q.gt('lastSeen', cutoff)).collect();
    return { online: rows.length };
  }
});

/** Cron helper: delete heartbeats older than the window. */
export const sweepStalePresence = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - PRESENCE_WINDOW_MS;
    const stale = await ctx.db.query('presence').withIndex('by_lastSeen', (q) => q.lt('lastSeen', cutoff)).collect();
    for (const row of stale) await ctx.db.delete(row._id);
    await ctx.runMutation(internal.cronHealth.stampCron, {
      job: 'presence',
      ok: true,
      note: `swept:${stale.length}`
    });
    return { swept: stale.length };
  }
});
