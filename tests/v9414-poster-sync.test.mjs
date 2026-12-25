import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { getBatchInfoFromSeason } from "../src/shared/calendar.mjs";
import {
  POSTER_STATE_KV_KEY,
  POSTER_STATE_SCHEMA_VERSION,
  computePosterFingerprint,
  validateEpisodeBatchRange,
  buildValidatedSeriesBadge,
  extractEpisodeMetaFromLabel,
  reconcileSeriesPosterState,
  applyUnifiedPosterStateToLive,
  validatePosterStateBundle,
  prunePosterStateEntries
} from "../src/shared/poster-state.mjs";
import { buildCinematicTopBanner } from "../src/poster-engine.mjs";

test("v9.4.20: strict episode batch validation rejects 5-6 regression and unconfirmed 15-18 range", () => {
  assert.equal(validateEpisodeBatchRange({ sameDayEps: [15, 16] }, 16).valid, true);
  assert.equal(validateEpisodeBatchRange({ sameDayEps: [14, 15, 16] }, 16).valid, true);
  assert.equal(validateEpisodeBatchRange({ sameDayEps: [16] }, 16).valid, true);

  const badOlder = buildValidatedSeriesBadge({ prefix: "جديد", batchInfo: { sameDayEps: [5, 6] }, anchorEpNum: 16, allowExceedAnchor: false, color: "ea580c" });
  assert.equal(badOlder.label, "جديد ح16");
  assert.equal(badOlder.batchDecision, "fallback_anchor_not_in_batch");

  const badFuture = buildValidatedSeriesBadge({ prefix: "جديد", batchInfo: { sameDayEps: [15, 16, 17, 18] }, anchorEpNum: 16, allowExceedAnchor: false, color: "ea580c" });
  assert.equal(badFuture.label, "جديد ح16");
  assert.equal(badFuture.batchDecision, "fallback_exceeds_confirmed_anchor");

  const badGap = buildValidatedSeriesBadge({ prefix: "جديد", batchInfo: { sameDayEps: [14, 16] }, anchorEpNum: 16, allowExceedAnchor: false, color: "ea580c" });
  assert.equal(badGap.label, "جديد ح16");
  assert.equal(badGap.batchDecision, "fallback_non_sequential_range");

  const goodBatch = buildValidatedSeriesBadge({ prefix: "جديد", batchInfo: { sameDayEps: [15, 16] }, anchorEpNum: 16, allowExceedAnchor: false, color: "ea580c" });
  assert.equal(goodBatch.label, "جديد ح15-16");
  assert.equal(goodBatch.lastVerifiedEp, 16);

  const dedup = getBatchInfoFromSeason({
    episodes: [
      { episode_number: 15, air_date: "2026-12-24" },
      { episode_number: 15, air_date: "2026-12-24" },
      { episode_number: 16, air_date: "2026-12-24" },
      { episode_number: 0, air_date: "2026-12-24" }
    ]
  }, "2026-12-24");
  assert.deepEqual(dedup.sameDayEps, [15, 16]);
});

test("v9.4.20: central KV state prevents episode regression, preserves on outage, and allows season/forward updates", () => {
  const t0 = Date.parse("2026-12-24T20:00:00.000Z");
  const t1 = Date.parse("2026-12-25T06:00:00.000Z");
  const t2 = Date.parse("2026-12-25T07:00:00.000Z");
  const t3 = Date.parse("2026-12-25T08:00:00.000Z");

  const s0 = reconcileSeriesPosterState(null, {
    tmdbId: 999, season: 1, lastVerifiedEp: 16, rangeStart: 15, rangeEnd: 16,
    airDate: "2026-12-24", label: "جديد ح15-16", color: "ea580c", isDynamic: true
  }, { nowMs: t0 });
  assert.equal(s0.entry.label, "جديد ح15-16");

  const s1 = reconcileSeriesPosterState(s0.entry, {
    tmdbId: 999, season: 1, lastVerifiedEp: 6, rangeStart: 5, rangeEnd: 6,
    airDate: "2026-12-24", label: "جديد ح5-6", color: "ea580c", isDynamic: true
  }, { nowMs: t1 });
  assert.equal(s1.decision, "preserved_against_regression");
  assert.equal(s1.entry.label, "جديد ح15-16");
  assert.equal(s1.entry.rejectedCandidateLabel, "جديد ح5-6");

  const s2 = reconcileSeriesPosterState(s1.entry, null, { nowMs: t2 });
  assert.equal(s2.decision, "preserved_on_source_error");
  assert.equal(s2.entry.label, "جديد ح15-16");

  const s3 = reconcileSeriesPosterState(s2.entry, {
    tmdbId: 999, season: 1, lastVerifiedEp: 18, rangeStart: 17, rangeEnd: 18,
    airDate: "2026-12-25", label: "جديد ح17-18", color: "ea580c", isDynamic: true
  }, { nowMs: t3 });
  assert.equal(s3.decision, "updated");
  assert.equal(s3.entry.label, "جديد ح17-18");
  assert.equal(s3.entry.prevLabel, "جديد ح15-16");

  const s4 = reconcileSeriesPosterState(s3.entry, {
    tmdbId: 999, season: 2, lastVerifiedEp: 1, rangeStart: 1, rangeEnd: 1,
    airDate: "2027-01-15", label: "جديد ح1", color: "ea580c", isDynamic: true
  }, { nowMs: t3 + 86400000 });
  assert.equal(s4.decision, "season_reset");
  assert.equal(s4.entry.season, 2);
});

test("v9.4.20: live catalog unification, poster URL fingerprint v=hash, bundle validation, and wiring", () => {
  const nowMs = Date.parse("2026-12-25T09:00:00.000Z");
  const central = {
    tmdbId: 999, season: 1, lastVerifiedEp: 16, rangeStart: 15, rangeEnd: 16,
    airDate: "2026-12-24", label: "جديد ح15-16", color: "ea580c",
    stateHash: "8ac152f0", updatedAt: "2026-12-25T08:00:00.000Z"
  };

  const unified = applyUnifiedPosterStateToLive(
    { label: "جديد ح5-6", pillColor: "ea580c", textColor: "ea580c", season: 1, lastVerifiedEp: 6 },
    central, { id: 999 }, { nowMs }
  );
  assert.equal(unified.label, "جديد ح15-16");
  assert.equal(unified.stateHash, "8ac152f0");
  assert.equal(unified.unifiedDecision, "preserved_central_against_live_regression");

  const urlA1 = buildCinematicTopBanner("https://nuvio-s.workers.dev", {}, "https://image.tmdb.org/t/p/w500/abc12345.jpg", "جديد ح15-16", "ea580c", null, "8ac152f0");
  const urlA2 = buildCinematicTopBanner("https://nuvio-s.workers.dev", {}, "https://image.tmdb.org/t/p/w500/abc12345.jpg", "جديد ح15-16", "ea580c", null, "8ac152f0");
  const urlB = buildCinematicTopBanner("https://nuvio-s.workers.dev", {}, "https://image.tmdb.org/t/p/w500/abc12345.jpg", "اليوم ح17-18", "0284c7", null, "b7f391aa");
  assert.equal(urlA1, urlA2);
  assert.ok(urlA1.includes("&v=8ac152f0"));
  assert.ok(urlB.includes("&v=b7f391aa"));
  assert.notEqual(computePosterFingerprint({ label: "جديد ح15-16", airDate: "2026-12-24" }), computePosterFingerprint({ label: "اليوم ح17-18", airDate: "2026-12-25" }));
  assert.equal(extractEpisodeMetaFromLabel("جديد ح15–16").lastVerifiedEp, 16);

  assert.equal(validatePosterStateBundle({ schema: POSTER_STATE_SCHEMA_VERSION, updatedAt: new Date(nowMs).toISOString(), entries: { "999": central } }, nowMs), true);
  assert.equal(validatePosterStateBundle({ schema: 99, updatedAt: new Date(nowMs).toISOString(), entries: {} }, nowMs), false);
  const pruned = prunePosterStateEntries({ fresh: central, old: { ...central, updatedAt: "2025-01-01T00:00:00.000Z" } }, nowMs);
  assert.ok(pruned.fresh && !pruned.old);

  const workerSrc = fs.readFileSync("worker.js", "utf8");
  const scannerSrc = fs.readFileSync("scanner.mjs", "utf8");
  assert.ok(workerSrc.includes("buildValidatedSeriesBadge"));
  assert.ok(workerSrc.includes("readPosterStateBundle"));
  assert.ok(workerSrc.includes("buildPosterDiagnosticReport") && workerSrc.includes("debugPosterMatch"));
  assert.ok(scannerSrc.includes("buildValidatedSeriesBadge"));
  assert.ok(scannerSrc.includes("reconcileSeriesPosterState") && scannerSrc.includes("POSTER_STATE_KV_KEY"));
  assert.ok(POSTER_STATE_KV_KEY.includes("poster_state"));
});
