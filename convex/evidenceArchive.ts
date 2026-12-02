// ── Evidence archive offload: Convex → Cloudflare R2 ─────────────────────────
//
// `predictionEvidence` is the single largest table in the deployment (the
// Convex usage dashboard showed ~276 MB / 68.8% of database storage). Almost all
// of that weight is two write-once JSON blobs per row:
//
//   report  the full AI verdict text for the match
//   odds    the odds/scores snapshot captured with the prediction
//
// Neither is needed for reading, grading or the admin analytics aggregation:
// grading uses `publishedPicks` + the scoreline, and the analytics response
// deliberately strips raw odds/reports. So the blobs move to R2 and Convex
// keeps a small pointer:
//
//   payloadKey / payloadBytes / payloadArchivedAt   (+ reportTop3 fallback)
//
// The migration is incremental, resumable and fail-open: a row is only stripped
// AFTER its upload succeeded, so a missing R2 configuration (or a transient R2
// error) leaves the row exactly as it was and the next pass retries it.

import { v } from 'convex/values';
import { action, internalAction, internalMutation, mutation, query } from './_generated/server';
import { internal } from './_generated/api';
import { requireAdmin, requireAdminInAction } from './access';
import { blobConfigured, evidenceKey, getJson, putJson } from './blobStore';

/** Rows read per page; each carries a full report/odds payload. */
const PAGE_SIZE = 40;
/** Pages processed per action invocation before yielding. */
const DEFAULT_BATCHES = 6;
const MAX_CHAIN = 400;

function topSelections(report: any): any[] | undefined {
  const top3 = report?.top3Selections;
  return Array.isArray(top3) && top3.length > 0 ? top3 : undefined;
}

/**
 * One page of evidence rows that still hold their heavy payload.
 * Read-only: the caller uploads, then calls `markArchived`.
 */
export const evidenceBatch = internalMutation({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.limit ?? PAGE_SIZE, 5), 100);
    const page = await ctx.db
      .query('predictionEvidence')
      .paginate({ cursor: args.cursor ?? null, numItems: limit });

    const rows: {
      id: any;
      key: string;
      payload: any;
      reportTop3?: any[];
    }[] = [];

    for (const row of page.page) {
      if (row.payloadKey) continue; // already archived
      const hasReport = row.report !== undefined && row.report !== null;
      const hasOdds = row.odds !== undefined && row.odds !== null;
      if (!hasReport && !hasOdds) continue;
      rows.push({
        id: row._id,
        key: evidenceKey(row.sportId, row.dayKey, row.matchId),
        payload: {
          version: 1,
          sportId: row.sportId,
          dayKey: row.dayKey,
          matchId: row.matchId,
          capturedAt: row.capturedAt,
          startTime: row.startTime,
          modelVersion: row.modelVersion,
          source: row.source,
          report: hasReport ? row.report : null,
          odds: hasOdds ? row.odds : null
        },
        reportTop3: topSelections(row.report)
      });
    }

    return {
      rows,
      scanned: page.page.length,
      cursor: page.continueCursor,
      isDone: page.isDone
    };
  }
});

/** Strip the payload from rows whose objects are safely in R2. */
export const markArchived = internalMutation({
  args: {
    items: v.array(
      v.object({
        id: v.id('predictionEvidence'),
        key: v.string(),
        bytes: v.number(),
        reportTop3: v.optional(v.any())
      })
    )
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    let archived = 0;
    for (const item of args.items) {
      const row = await ctx.db.get(item.id);
      if (!row) continue;
      await ctx.db.patch(item.id, {
        report: undefined,
        odds: undefined,
        ...(item.reportTop3 ? { reportTop3: item.reportTop3 } : {}),
        payloadKey: item.key,
        payloadBytes: item.bytes,
        payloadArchivedAt: now
      });
      archived++;
    }
    return archived;
  }
});

/**
 * Drain the backlog in bounded pages, uploading each payload before stripping
 * it. Continues from a cursor across invocations and re-scans when a full pass
 * completes, so rows written while it runs are picked up too.
 */
export const runEvidenceBackfill = internalAction({
  args: {
    batches: v.optional(v.number()),
    cursor: v.optional(v.string()),
    chain: v.optional(v.number())
  },
  handler: async (
    ctx,
    args
  ): Promise<{ archived: number; failed: number; scanned: number; done: boolean; configured: boolean }> => {
    if (!blobConfigured()) {
      return { archived: 0, failed: 0, scanned: 0, done: true, configured: false };
    }

    const budget = Math.min(Math.max(args.batches ?? DEFAULT_BATCHES, 1), 40);
    const chain = args.chain ?? 0;
    let cursor: string | undefined = args.cursor;
    let archived = 0;
    let failed = 0;
    let scanned = 0;
    let passComplete = false;

    for (let i = 0; i < budget; i++) {
      const page: any = await ctx.runMutation(internal.evidenceArchive.evidenceBatch, {
        cursor,
        limit: PAGE_SIZE
      });
      scanned += page.scanned;

      const uploads = page.rows.map((row: any) => ({
        row,
        pending: putJson(row.key, row.payload)
      }));
      const ready: { id: any; key: string; bytes: number; reportTop3?: any[] }[] = [];
      for (const upload of uploads) {
        const result = await upload.pending;
        if (result.ok) {
          ready.push({
            id: upload.row.id,
            key: upload.row.key,
            bytes: result.bytes,
            reportTop3: upload.row.reportTop3
          });
        } else {
          failed++;
          if (result.error && result.error !== 'not configured') {
            console.warn('[evidenceArchive] upload failed:', upload.row.key, result.error);
          }
        }
      }

      if (ready.length > 0) {
        archived += await ctx.runMutation(internal.evidenceArchive.markArchived, { items: ready });
      }

      cursor = page.cursor;
      if (page.isDone) {
        passComplete = true;
        break;
      }
    }

    const done = passComplete && archived === 0;
    if (!passComplete && chain < MAX_CHAIN) {
      // Yield between passes so a large backlog never holds one action open.
      await ctx.scheduler.runAfter(15_000, internal.evidenceArchive.runEvidenceBackfill, {
        batches: budget,
        cursor,
        chain: chain + 1
      });
    } else if (passComplete && archived > 0 && chain < MAX_CHAIN) {
      // A fresh pass catches rows created while the previous one scanned.
      await ctx.scheduler.runAfter(60_000, internal.evidenceArchive.runEvidenceBackfill, {
        batches: budget,
        cursor: undefined,
        chain: chain + 1
      });
    }

    return { archived, failed, scanned, done, configured: true };
  }
});

/** Admin console entry point: start/continue the offload immediately. */
export const startEvidenceBackfill = mutation({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    if (!blobConfigured()) {
      return {
        scheduled: false,
        configured: false,
        message:
          'R2 offload is not configured. Set R2_PROXY_URL and R2_PROXY_TOKEN on the Convex deployment, and BLOB + R2_PROXY_TOKEN on the Pages project.'
      };
    }
    await ctx.scheduler.runAfter(0, internal.evidenceArchive.runEvidenceBackfill, {
      batches: DEFAULT_BATCHES
    });
    return { scheduled: true, configured: true, message: 'Evidence offload scheduled.' };
  }
});

/**
 * Read one archived payload back (super admin only). The heavy JSON never
 * returns to the database — this is a pass-through read from R2.
 */
export const getEvidencePayload = action({
  args: { key: v.string() },
  handler: async (ctx, args): Promise<unknown> => {
    await requireAdminInAction(ctx);
    if (!blobConfigured()) {
      throw new Error('R2 offload is not configured on this deployment.');
    }
    if (!args.key.startsWith('evidence/')) throw new Error('Not an evidence object key.');
    const payload = await getJson(args.key);
    if (!payload) throw new Error('Archived payload not found in R2.');
    return payload;
  }
});

/** Bounded archive progress sample for the admin console. */
export const archiveStatus = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const sample = await ctx.db
      .query('predictionEvidence')
      .withIndex('by_captured')
      .order('desc')
      .take(500);
    let archived = 0;
    let pending = 0;
    let bytes = 0;
    for (const row of sample) {
      if (row.payloadKey) {
        archived++;
        bytes += row.payloadBytes ?? 0;
      } else if (row.report !== undefined || row.odds !== undefined) {
        pending++;
      }
    }
    return {
      configured: blobConfigured(),
      sampled: sample.length,
      archived,
      pending,
      archivedBytes: bytes,
      note: 'Bounded sample of the 500 most recent evidence rows.'
    };
  }
});
