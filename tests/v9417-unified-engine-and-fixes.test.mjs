import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import {
  evaluateUnifiedPosterDecision,
  reconcileSeriesPosterState,
  applyUnifiedPosterStateToLive,
  canPersistPosterStateEntries
} from "../src/shared/poster-state.mjs";
import { buildMergedSeriesCacheKey, SERIES_CACHE_SCHEMA_VERSION } from "../src/worker/series-cache.mjs";
import { detectSeasonDistributionConflict } from "../src/shared/episode-resolver.mjs";

test("v9.4.19: expired badge on Day 9 rejects 5-6 regression in BOTH Scanner and Live Worker and transitions safely to مستمر", () => {
  const day1Entry = {
    tmdbId: 404, season: 1, lastVerifiedEp: 16, highestVerifiedEp: 16,
    highestVerifiedSeason: 1, highestVerifiedRangeStart: 15, highestVerifiedRangeEnd: 16,
    highestVerifiedAirDate: "2026-12-24", rangeStart: 15, rangeEnd: 16,
    airDate: "2026-12-24", label: "جديد ح15-16", color: "ea580c",
    changedAt: "2026-12-24T12:00:00.000Z", verifiedAt: "2027-01-01T12:00:00.000Z",
    updatedAt: "2026-12-24T12:00:00.000Z"
  };

  const day9Now = Date.parse("2027-01-02T10:00:00.000Z");
  const badCand = {
    tmdbId: 404, season: 1, lastVerifiedEp: 6, rangeStart: 5, rangeEnd: 6,
    airDate: "2027-01-02", label: "جديد ح5-6", color: "ea580c", isDynamic: true
  };

  const scanRes = reconcileSeriesPosterState(day1Entry, badCand, { nowMs: day9Now, todayStr: "2027-01-02", sourceState: "ok" });
  assert.equal(scanRes.decision, "preserved_against_regression");
  assert.equal(scanRes.entry.label, "مستمر");
  assert.equal(scanRes.entry.highestVerifiedEp, 16);
  assert.equal(scanRes.entry.rejectedCandidateLabel, "جديد ح5-6");

  const liveRes = applyUnifiedPosterStateToLive(
    { label: "جديد ح5-6", pillColor: "ea580c", textColor: "ea580c", season: 1, lastVerifiedEp: 6 },
    day1Entry, { id: 404, status: "Returning Series" }, { nowMs: day9Now, todayStr: "2027-01-02" }
  );
  assert.equal(liveRes.label, "مستمر");
  assert.equal(liveRes.lastVerifiedEp, 16);

  const day10Res = reconcileSeriesPosterState(scanRes.entry, {
    tmdbId: 404, season: 1, lastVerifiedEp: 18, rangeStart: 17, rangeEnd: 18,
    airDate: "2027-01-03", label: "اليوم ح17-18", color: "0284c7", isDynamic: true
  }, { nowMs: Date.parse("2027-01-03T10:00:00.000Z"), todayStr: "2027-01-03", sourceState: "ok" });
  assert.equal(day10Res.decision, "updated");
  assert.equal(day10Res.entry.label, "اليوم ح17-18");
  assert.equal(day10Res.entry.highestVerifiedEp, 18);
});

test("v9.4.19: unified engine blocks season regression in Live Worker identically to Scanner and prevents range shrinkage (15-16 -> 16)", () => {
  const nowMs = Date.parse("2026-12-25T10:00:00.000Z");
  const s2Central = {
    tmdbId: 505, season: 2, lastVerifiedEp: 16, highestVerifiedEp: 16, highestVerifiedSeason: 2,
    highestVerifiedRangeStart: 15, highestVerifiedRangeEnd: 16, highestVerifiedAirDate: "2026-12-24",
    rangeStart: 15, rangeEnd: 16, airDate: "2026-12-24",
    label: "جديد ح15-16", color: "ea580c", stateHash: "abc12345",
    verifiedAt: "2026-12-25T09:00:00.000Z", updatedAt: "2026-12-24T20:00:00.000Z"
  };

  const liveSeasonReg = applyUnifiedPosterStateToLive(
    { label: "جديد ح5-6", pillColor: "ea580c", textColor: "ea580c", season: 1, lastVerifiedEp: 6 },
    s2Central, { id: 505, status: "Returning Series" }, { nowMs, todayStr: "2026-12-25" }
  );
  assert.equal(liveSeasonReg.label, "جديد ح15-16");
  assert.equal(liveSeasonReg.season, 2);
  assert.equal(liveSeasonReg.unifiedDecision, "preserved_central_against_season_regression");

  const shrunk = evaluateUnifiedPosterDecision(s2Central, {
    tmdbId: 505, season: 2, lastVerifiedEp: 16, rangeStart: 16, rangeEnd: 16,
    airDate: "2026-12-24", label: "جديد ح16", color: "ea580c", isDynamic: true
  }, { nowMs, todayStr: "2026-12-25", sourceState: "ok", dataCompleteness: "partial_no_season" });
  assert.equal(shrunk.decision, "preserved_range_against_shrinkage");
  assert.equal(shrunk.entry.label, "جديد ح15-16");

  const splitOk = evaluateUnifiedPosterDecision(s2Central, {
    tmdbId: 505, season: 2, lastVerifiedEp: 16, rangeStart: 16, rangeEnd: 16,
    airDate: "2026-12-24", label: "جديد ح16", color: "ea580c", isDynamic: true
  }, { nowMs, todayStr: "2026-12-25", sourceState: "ok", dataCompleteness: "complete", rangeSplitConfirmed: true });
  assert.equal(splitOk.entry.label, "جديد ح16");
});

test("v9.4.19: near-empty mass-drop guard, ended series cache key stability, and Cinemeta+TVMaze two-source consensus", () => {
  assert.equal(canPersistPosterStateEntries({ entryCount: 12, prevEntryCount: 500, catalogsBuilt: 5, checkedCount: 100, errorCount: 30 }).allowed, false);
  assert.equal(canPersistPosterStateEntries({ entryCount: 12, prevEntryCount: 500, catalogsBuilt: 5, checkedCount: 100, errorCount: 0, consecutiveMassDrops: 0 }).allowed, false);
  assert.equal(canPersistPosterStateEntries({ entryCount: 12, prevEntryCount: 500, catalogsBuilt: 5, checkedCount: 100, errorCount: 0, consecutiveMassDrops: 1 }).allowed, true);

  const endedSeries = { id: 100, status: "Ended", last_episode_to_air: { air_date: "2024-05-01" } };
  const kDay1 = buildMergedSeriesCacheKey(endedSeries, "tt0100000", "2026-12-25");
  const kDay2 = buildMergedSeriesCacheKey(endedSeries, "tt0100000", "2026-12-26");
  assert.equal(kDay1, kDay2);
  assert.ok(kDay1.startsWith(`${SERIES_CACHE_SCHEMA_VERSION}:ended:`));

  const liveSeries = { id: 101, status: "Returning Series", last_episode_to_air: { air_date: "2026-12-24" } };
  assert.notEqual(
    buildMergedSeriesCacheKey(liveSeries, "tt0100001", "2026-12-25"),
    buildMergedSeriesCacheKey(liveSeries, "tt0100001", "2026-12-26")
  );

  const cinemeta = [
    { season: 1, episode: 1 }, { season: 1, episode: 2 },
    { season: 2, episode: 1 }
  ];
  const tvmaze = [
    { season: 1, episode: 1 }, { season: 1, episode: 2 },
    { season: 2, episode: 1 }, { season: 2, episode: 2 }
  ];
  const tmdbMerged = { seasons: [{ season_number: 1, episode_count: 4 }] };
  const consensus = detectSeasonDistributionConflict(cinemeta, tmdbMerged, tvmaze);
  assert.equal(consensus.conflict, false);
  assert.equal(consensus.consensus, "cinemeta_tvmaze");
});

test("v9.4.19: /meta/series/invalid.json returns HTTP 200 {meta:null} (no 503) and /status includes cronStatus", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    const env = { STATUS_KEY: "test-secret-key", TMDB_API_KEY: "test-tmdb-key" };

    const invalidMetaRes = await worker.fetch(new Request("https://nuvio-s.workers.dev/meta/series/invalid.json"), env, { waitUntil() {} });
    assert.equal(invalidMetaRes.status, 200);
    assert.deepEqual(await invalidMetaRes.json(), { meta: null });

    const statusRes = await worker.fetch(
      new Request("https://nuvio-s.workers.dev/status", { headers: { "X-Status-Key": "test-secret-key" } }),
      env,
      { waitUntil() {} }
    );
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.ok(statusBody.cronStatus && typeof statusBody.cronStatus === "object");
  } finally {
    globalThis.fetch = origFetch;
  }
});
