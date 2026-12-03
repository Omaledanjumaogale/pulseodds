# 🏆 PulseOdds — AI Predictor (E-WIN ensemble)

[![SvelteKit](https://img.shields.io/badge/SvelteKit-2.70-orange?style=flat-square&logo=svelte)](https://kit.svelte.dev/)
[![Svelte 5](https://img.shields.io/badge/Svelte-5.19-red?style=flat-square&logo=svelte)](https://svelte.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)
[![Convex](https://img.shields.io/badge/Convex-Cloud-purple?style=flat-square)](https://convex.dev/)
[![Cloudflare Pages](https://img.shields.io/badge/Deployment-Cloudflare_Pages-f38020?style=flat-square&logo=cloudflare)](https://pages.cloudflare.com/)

> **Version:** 3.0.0 (E-WIN Ensemble Edition)
> **Architecture:** SvelteKit SPA on Cloudflare Pages + Convex (data, auth, cron) + an optional Cloudflare R2 bulk-data plane + a public Pages Function bridge at `/ewin/*`.

---

## What this application is

PulseOdds is **one prediction surface**: the AI Predictor. The manual per-sport odds screeners
(and their 13 route directories) have been removed. The only things a user sees are:

| Route | Purpose |
|---|---|
| `/` | Landing page — one ensemble, three models, pricing, how-to |
| `/predictor` | AI Predictor schedule, fixture cards, consensus picks |
| `/predictor/[sport]` | Sport-scoped Predictor view |
| `/predictor/[sport]/[matchId]` | Single-fixture analysis |
| `/live` | E-WIN Live bridge — peer health, model version, published fixtures |
| `/betslip`, `/checkout`, `/auth`, `/admin` | Support surfaces (unchanged) |

## The ensemble

Three independent models vote on every selection and are fused in log-odds space:

| Model | Contributes | Weight |
|---|---|---|
| **PulseOdds engine** (`src/lib/engine.ts`) | De-vig, bookmaker margin, EV, confluence ledger, deterministic picks | seeded 0.50 |
| **CaveBettor** | Versioned model forecasts with a drift guardrail | seeded 0.25 |
| **PuntersEdge** | Brier / log-loss walk-forward evaluation + calibration curve | seeded 0.25 |

Fusion lives in `src/lib/ewinModels.ts` (pure maths: `blendForecasts`, `learnWeights`, `scoreRows`,
`poissonMarkets`, `eloProbability`, `applyCalibration`, `reliabilityBuckets`, `shouldRollback`) and
`src/lib/ewinConsensus.ts` (per-pick fusion → fused probability, Δpp, agreement, confidence tier).
`src/lib/ewinScope.ts` converts a peer forecast into the engine's market-scope shape so a peer
fixture can be analysed by the deterministic engine before PulseOdds has scraped it.

## Populating fixtures from the sister platforms

The Predictor schedule is fed from two independent paths:

1. **PulseOdds' own pipeline** — `convex/predictorOrchestrator.ts` scrapes fixtures and odds for a
   7-day window (`predictor-refresh-*`, `predictor-seed-tomorrow`, `predictor-window-fill`).
2. **The E-WIN peer bridge** — `convex/ewinBridge.ts` pulls CaveBettor and PuntersEdge feeds every
   30 minutes (`ewin-peer-pull`). Each pulled fixture is:
   - stored as an `ewinSignals` row (the forecast),
   - inserted into `predictorMatches` when PulseOdds has no row for the same teams
     (`upsertPeerFixtures` → scope built from the peer probabilities, `oddsIsReal: false`),
   - given a deterministic peer-labelled verdict + `predictionEvidence` so it is graded and
     retrained on like any other fixture,
   - reflected in the day cache so the date window shows real fixtures.

Peer rows carry `dataQuality: 'peer-model'` and survive a pipeline refresh that still has no row for
that fixture (`replaceMatches` preserves them; a scraped row with real odds supersedes them).

Three transports, all optional and fail-open:

| Transport | Where |
|---|---|
| HTTP pull | `EWIN_PEER_CAVEBETTOR_URL` / `EWIN_PEER_PUNTERSEDGE_URL` (defaults to `https://<peer>.ewinproject.org/api/ewin/signals`) |
| Shared R2 snapshot | `ewin/peers/<peer>/<sport>/<day>.json` |
| Token push | `POST /ewin/signals` (`convex/http.ts`) or the `pushSignals` action |

An unreachable peer contributes nothing; the ensemble falls back to the engine alone.

## Continuous retraining

`convex/ewinModel.ts`, cron `ewin-model-retrain` (daily 01:20 UTC):

1. Page settled `predictionEvidence` since the stored watermark (cursor-based, bounded,
   with a 3-day settlement overlap).
2. Keep only independently priced picks (`priceVerified !== false`) and skip
   peer-derived fixtures (`dataQuality: 'peer-model'`) — a model never trains on a
   price it produced itself.
3. Grade each retained pick with `gradeSelection` against the final score.
4. Read peer probabilities from the snapshot frozen on the evidence row at publish
   time (never the live signal table), then upsert one observation per
   `(match, selection, source)` — idempotent, 120-day retention.
5. `learnWeights` recomputes weights from Brier/log-loss: **≥40 settled selections** per model,
   **30% learning rate**, **5% drift tolerance** (`shouldRollback`).
6. Promote or hold; every run is recorded in `ewinModelRuns` (ring-buffered to 20).

Admins can trigger a pass immediately with `ewinModel.triggerRetrain`; ops can populate the schedule
from the peers with `ewinBridge.seedFromPeers`.

## Public bridge (`/ewin/*`)

`functions/ewin/[[path]].js` is a Cloudflare Pages Function over the optional `BLOB` R2 binding
(it returns a clear 503 for `/ewin/live` until the bucket is created and bound):

| Route | Description |
|---|---|
| `GET /ewin/manifest` | Peer discovery + endpoint list |
| `GET /ewin/health` | Bridge health and snapshot age |
| `GET /ewin/live` | Published fixtures + promoted model version (`ewin/live/latest.json`) |
| `GET /ewin/signals` | Latest peer signal snapshot |
| `POST /ewin/publish` | Token-guarded snapshot publish (`EWIN_PEER_TOKEN`) |

## Environment variables

| Name | Where | Purpose |
|---|---|---|
| `CONVEX_DEPLOY_KEY` | Build/CI secret | `npx convex deploy` |
| `EWIN_PEER_TOKEN` | Convex env **and** Pages secrets | Bearer token for `/ewin/signals` push and `/ewin/publish` (min 16 chars) |
| `EWIN_PEER_CAVEBETTOR_URL` | Convex env | Override the CaveBettor signal endpoint |
| `EWIN_PEER_PUNTERSEDGE_URL` | Convex env | Override the PuntersEdge signal endpoint |
| `R2_*` / `BLOB` binding | Convex + Pages | Shared snapshot bucket (`pulseodds-blobs`). Optional: the `[[r2_buckets]]` block in `wrangler.toml` stays commented out until the bucket exists — a binding to a missing bucket fails the whole Pages deployment. Create it with `npx wrangler r2 bucket create pulseodds-blobs`, then uncomment. |

Never commit these values. Set them through Settings → Project settings → Secrets (app) and the
Convex dashboard → deployment → Settings → Environment Variables (backend).

## Development

```bash
npm ci
npm run check        # svelte-check
npm test             # vitest
npm run build        # static SPA bundle in dist/
npx tsc --noEmit -p convex/tsconfig.json
```

Deploy the backend and the SPA:

```bash
npx convex deploy --yes      # requires CONVEX_DEPLOY_KEY
npm run wrangler:deploy      # Cloudflare Pages
```

## Storage notes

- `convex/blobStore.ts` + `functions/blob/[[path]].js` move heavy `predictionEvidence` payloads to R2
  (`evidenceArchive.ts` cron every 30 minutes) and leave pointers in Convex.
- `ewinSignals` expire after 3 days (`ewin-signal-sweep`); observations after 120 days
  (`pruneObservations`); model runs are ring-buffered.
- The predictor pipeline is bounded per cycle (LLM verdict budget, 60 fixtures per peer pull).

## License & Disclaimer

**PulseOdds** is proprietary software for informational and analytical use. It does not provide
gambling services, place wagers, or guarantee outcomes. Every published probability is a model
estimate; peer-derived prices are fair value (`1 / probability`), not bookmaker quotes. 18+ only.
