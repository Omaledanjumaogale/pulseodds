/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as access from "../access.js";
import type * as accountAdmin from "../accountAdmin.js";
import type * as actionCache from "../actionCache.js";
import type * as agents_agentDefinitions from "../agents/agentDefinitions.js";
import type * as agents_jevEvaluator from "../agents/jevEvaluator.js";
import type * as agents_jevPolicy from "../agents/jevPolicy.js";
import type * as agents_smoa from "../agents/smoa.js";
import type * as agents_specialists from "../agents/specialists.js";
import type * as apis_basketballPeriods from "../apis/basketballPeriods.js";
import type * as apis_sportsApis from "../apis/sportsApis.js";
import type * as auditLog from "../auditLog.js";
import type * as auth from "../auth.js";
import type * as authMaintenance from "../authMaintenance.js";
import type * as betSlips from "../betSlips.js";
import type * as blobStore from "../blobStore.js";
import type * as cronHealth from "../cronHealth.js";
import type * as crons from "../crons.js";
import type * as diagnostics from "../diagnostics.js";
import type * as drafts from "../drafts.js";
import type * as email from "../email.js";
import type * as errorLog from "../errorLog.js";
import type * as evidenceArchive from "../evidenceArchive.js";
import type * as evidenceMetrics from "../evidenceMetrics.js";
import type * as ewinBridge from "../ewinBridge.js";
import type * as ewinModel from "../ewinModel.js";
import type * as featureFlags from "../featureFlags.js";
import type * as http from "../http.js";
import type * as hygiene from "../hygiene.js";
import type * as internal_retentionProbe from "../internal/retentionProbe.js";
import type * as jev from "../jev.js";
import type * as llm from "../llm.js";
import type * as marketAnalytics from "../marketAnalytics.js";
import type * as paymentValidation from "../paymentValidation.js";
import type * as predictor from "../predictor.js";
import type * as predictorGrading from "../predictorGrading.js";
import type * as predictorOrchestrator from "../predictorOrchestrator.js";
import type * as predictorStats from "../predictorStats.js";
import type * as presence from "../presence.js";
import type * as pushSubscriptions from "../pushSubscriptions.js";
import type * as rateLimit from "../rateLimit.js";
import type * as referrals from "../referrals.js";
import type * as recordOwnership from "../recordOwnership.js";
import type * as releaseOps from "../releaseOps.js";
import type * as retention from "../retention.js";
import type * as retentionPolicy from "../retentionPolicy.js";
import type * as savedScreeners from "../savedScreeners.js";
import type * as scores from "../scores.js";
import type * as scrapers_betwatch from "../scrapers/betwatch.js";
import type * as scrapers_brightdata from "../scrapers/brightdata.js";
import type * as scrapers_dataQuality from "../scrapers/dataQuality.js";
import type * as scrapers_firecrawl from "../scrapers/firecrawl.js";
import type * as scrapers_fixtures from "../scrapers/fixtures.js";
import type * as scrapers_freeRelay from "../scrapers/freeRelay.js";
import type * as scrapers_jinaReader from "../scrapers/jinaReader.js";
import type * as scrapers_normalize from "../scrapers/normalize.js";
import type * as scrapers_opencrab from "../scrapers/opencrab.js";
import type * as scrapers_pages from "../scrapers/pages.js";
import type * as scrapers_scrapegraph from "../scrapers/scrapegraph.js";
import type * as scrapers_selfScrape from "../scrapers/selfScrape.js";
import type * as scrapers_serper from "../scrapers/serper.js";
import type * as scrapers_sources from "../scrapers/sources.js";
import type * as testerCodes from "../testerCodes.js";
import type * as usage from "../usage.js";
import type * as users from "../users.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  access: typeof access;
  accountAdmin: typeof accountAdmin;
  actionCache: typeof actionCache;
  "agents/agentDefinitions": typeof agents_agentDefinitions;
  "agents/jevEvaluator": typeof agents_jevEvaluator;
  "agents/jevPolicy": typeof agents_jevPolicy;
  "agents/smoa": typeof agents_smoa;
  "agents/specialists": typeof agents_specialists;
  "apis/basketballPeriods": typeof apis_basketballPeriods;
  "apis/sportsApis": typeof apis_sportsApis;
  auditLog: typeof auditLog;
  auth: typeof auth;
  authMaintenance: typeof authMaintenance;
  betSlips: typeof betSlips;
  blobStore: typeof blobStore;
  cronHealth: typeof cronHealth;
  crons: typeof crons;
  diagnostics: typeof diagnostics;
  drafts: typeof drafts;
  email: typeof email;
  errorLog: typeof errorLog;
  evidenceArchive: typeof evidenceArchive;
  evidenceMetrics: typeof evidenceMetrics;
  ewinBridge: typeof ewinBridge;
  ewinModel: typeof ewinModel;
  featureFlags: typeof featureFlags;
  http: typeof http;
  hygiene: typeof hygiene;
  "internal/retentionProbe": typeof internal_retentionProbe;
  jev: typeof jev;
  llm: typeof llm;
  marketAnalytics: typeof marketAnalytics;
  paymentValidation: typeof paymentValidation;
  predictor: typeof predictor;
  predictorGrading: typeof predictorGrading;
  predictorOrchestrator: typeof predictorOrchestrator;
  predictorStats: typeof predictorStats;
  presence: typeof presence;
  pushSubscriptions: typeof pushSubscriptions;
  rateLimit: typeof rateLimit;
  referrals: typeof referrals;
  recordOwnership: typeof recordOwnership;
  releaseOps: typeof releaseOps;
  retention: typeof retention;
  retentionPolicy: typeof retentionPolicy;
  savedScreeners: typeof savedScreeners;
  scores: typeof scores;
  "scrapers/betwatch": typeof scrapers_betwatch;
  "scrapers/brightdata": typeof scrapers_brightdata;
  "scrapers/dataQuality": typeof scrapers_dataQuality;
  "scrapers/firecrawl": typeof scrapers_firecrawl;
  "scrapers/fixtures": typeof scrapers_fixtures;
  "scrapers/freeRelay": typeof scrapers_freeRelay;
  "scrapers/jinaReader": typeof scrapers_jinaReader;
  "scrapers/normalize": typeof scrapers_normalize;
  "scrapers/opencrab": typeof scrapers_opencrab;
  "scrapers/pages": typeof scrapers_pages;
  "scrapers/scrapegraph": typeof scrapers_scrapegraph;
  "scrapers/selfScrape": typeof scrapers_selfScrape;
  "scrapers/serper": typeof scrapers_serper;
  "scrapers/sources": typeof scrapers_sources;
  testerCodes: typeof testerCodes;
  usage: typeof usage;
  users: typeof users;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
