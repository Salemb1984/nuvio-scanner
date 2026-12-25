import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { getBatchInfoFromSeason } from "../src/shared/calendar.mjs";
import {
  MAX_HISTORY_EVENTS_PER_SERIES,
  getExpectedSeasonEpisodeCount,
  resolveTodayAnchorAndFloor,
  validateEpisodeBatchRange,
  buildValidatedSeriesBadge,
  deriveTimeAwareEpisodePresentation,
  reconcileSeriesPosterState,
  applyUnifiedPosterStateToLive,
  canPersistPosterStateEntries,
  prunePosterHistoryEntries,
  appendPosterHistoryEvent
} from "../src/shared/poster-state.mjs";

test("v9.4.18: monotonic highestVerifiedEp survives generic 'اليوم' and 'مستمر' and blocks subsequent 5-6 regression", () => {
  const t0 = Date.parse("2026-12-24T20:00:00.000Z");
  const t1 = Date.parse("2026-12-25T06:00:00.000Z");
  const t2 = Date.parse("2026-12-25T08:00:00.000Z");

  const s1 = reconcileSeriesPosterState(null, {
    tmdbId: 777, season: 1, lastVerifiedEp: 16, rangeStart: 15, rangeEnd: 16,
    airDate: "2026-12-24", label: "اليوم ح15-16", color: "0284c7", isDynamic: true
  }, { nowMs: t0, todayStr: "2026-12-24", sourceState: "ok" });
  assert.equal(s1.entry.highestVerifiedEp, 16);

  const s2 = reconcileSeriesPosterState(s1.entry, {
    tmdbId: 777, season: 1, lastVerifiedEp: null, rangeStart: null, rangeEnd: null,
    airDate: "2026-12-25", label: "اليوم", color: "0284c7", isDynamic: true
  }, { nowMs: t1, todayStr: "2026-12-25", sourceState: "conflict" });
  assert.equal(s2.entry.label, "اليوم");
  assert.equal(s2.entry.displayEpisode, null);
  assert.equal(s2.entry.highestVerifiedEp, 16);
  assert.equal(s2.entry.verificationStatus, "conflict");

  const s3 = reconcileSeriesPosterState(s2.entry, {
    tmdbId: 777, season: 1, lastVerifiedEp: 6, rangeStart: 5, rangeEnd: 6,
    airDate: "2026-12-25", label: "جديد ح5-6", color: "ea580c", isDynamic: true
  }, { nowMs: t2, todayStr: "2026-12-25", sourceState: "ok" });
  assert.equal(s3.decision, "preserved_against_regression");
  assert.equal(s3.entry.highestVerifiedEp, 16);
  assert.equal(s3.entry.label, "جديد ح15-16");

  const sOngoing = reconcileSeriesPosterState(s1.entry, {
    tmdbId: 777, season: 1, lastVerifiedEp: null, airDate: "2026-12-24",
    label: "مستمر", color: "059669", isDynamic: false
  }, { nowMs: Date.parse("2027-01-05T08:00:00.000Z"), todayStr: "2027-01-05", sourceState: "ok" });
  assert.equal(sOngoing.entry.highestVerifiedEp, 16);
  const liveProtected = applyUnifiedPosterStateToLive(
    { label: "جديد ح5-6", pillColor: "ea580c", textColor: "ea580c", season: 1, lastVerifiedEp: 6 },
    sOngoing.entry, { id: 777 }, { nowMs: Date.parse("2027-01-06T08:00:00.000Z"), todayStr: "2027-01-06" }
  );
  assert.equal(liveProtected.label, "مستمر");
  assert.equal(liveProtected.unifiedDecision, "preserved_central_against_live_regression");

  const sCorr = reconcileSeriesPosterState(s1.entry, {
    tmdbId: 777, season: 1, lastVerifiedEp: 14, rangeStart: 14, rangeEnd: 14,
    airDate: "2026-12-24", label: "جديد ح14", color: "ea580c", isDynamic: true
  }, { nowMs: t2, todayStr: "2026-12-25", sourceState: "corrected" });
  assert.equal(sCorr.decision, "official_correction");
  assert.equal(sCorr.entry.highestVerifiedEp, 14);
});

test("v9.4.18: strict full-season detection rejects partial drops (17-18/30, 1-8/10, 1,2,4,5/5) and accepts complete 1..N", () => {
  const mkEps = (nums, date = "2026-12-25") => ({ episodes: nums.map((n) => ({ episode_number: n, air_date: date })) });

  const partial30 = getBatchInfoFromSeason(mkEps([17, 18]), "2026-12-25", 30);
  assert.equal(partial30.isFullSeasonSingleDrop, false);
  assert.equal(partial30.reachesSeasonEnd, false);

  assert.equal(getBatchInfoFromSeason(mkEps([1, 2, 3, 4, 5, 6, 7, 8]), "2026-12-25", 10).isFullSeasonSingleDrop, false);
  assert.equal(getBatchInfoFromSeason(mkEps([1, 2, 4, 5]), "2026-12-25", 5).isFullSeasonSingleDrop, false);
  assert.equal(getBatchInfoFromSeason(mkEps([1, 2]), "2026-12-25", null).isFullSeasonSingleDrop, false);

  const full10 = getBatchInfoFromSeason(mkEps([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), "2026-12-25", 10);
  assert.equal(full10.isFullSeasonSingleDrop, true);
  assert.equal(full10.reachesSeasonEnd, true);
  assert.equal(getExpectedSeasonEpisodeCount({ seasons: [{ season_number: 1, episode_count: 30 }] }, 1), 30);
});

test("v9.4.18: corrupt today anchor below floor rejected, per-series verifiedAt, empty guard, 7d history, and future airDate", () => {
  const details = {
    last_episode_to_air: { season_number: 1, episode_number: 16, air_date: "2026-12-24" },
    next_episode_to_air: { season_number: 1, episode_number: 5, air_date: "2026-12-25" }
  };
  const seasonData = {
    episodes: [
      { episode_number: 16, air_date: "2026-12-24" },
      { episode_number: 17, air_date: "2026-12-25" },
      { episode_number: 18, air_date: "2026-12-25" }
    ]
  };
  const { todayAnchorEp, minFloorEp, rejectedAnchorEp } = resolveTodayAnchorAndFloor(details, seasonData, 1, "2026-12-25");
  assert.equal(todayAnchorEp, null);
  assert.equal(rejectedAnchorEp, 5);
  assert.equal(minFloorEp, 16);

  assert.equal(validateEpisodeBatchRange({ sameDayEps: [17, 18] }, 5, { allowExceedAnchor: true, minFloorEp: 16 }).reason, "anchor_below_prior_aired_floor");
  const badge = buildValidatedSeriesBadge({
    prefix: "اليوم", batchInfo: { sameDayEps: [17, 18] }, anchorEpNum: 5,
    minFloorEp: 16, allowExceedAnchor: true, conflictFallbackLabel: "اليوم", color: "0284c7"
  });
  assert.equal(badge.label, "اليوم ح17-18");

  const wrongSeason = resolveTodayAnchorAndFloor(
    { next_episode_to_air: { season_number: 2, episode_number: 1, air_date: "2026-12-25" } },
    null, 1, "2026-12-25"
  );
  assert.equal(wrongSeason.todayAnchorEp, null);

  const stableEntry = {
    tmdbId: 800, season: 1, lastVerifiedEp: 10, highestVerifiedEp: 10, rangeStart: 10, rangeEnd: 10,
    airDate: "2026-12-22", label: "جديد ح10", color: "ea580c",
    changedAt: "2026-12-22T08:00:00.000Z", updatedAt: "2026-12-22T08:00:00.000Z",
    verifiedAt: "2026-12-25T05:20:00.000Z", lastSuccessfulFetchAt: "2026-12-25T05:20:00.000Z"
  };
  const onOutage = reconcileSeriesPosterState(stableEntry, null, {
    nowMs: Date.parse("2026-12-25T05:30:00.000Z"), todayStr: "2026-12-25", sourceState: "source_error"
  });
  assert.equal(onOutage.decision, "preserved_on_source_error");
  assert.equal(onOutage.entry.label, "جديد ح10");

  const futureCheck = deriveTimeAwareEpisodePresentation({ ...stableEntry, airDate: "2026-12-27", label: "اليوم ح10" }, "2026-12-25");
  assert.equal(futureCheck.expired, true);
  assert.equal(futureCheck.reason, "future_air_date");

  assert.equal(canPersistPosterStateEntries({ entryCount: 0, catalogsBuilt: 5, checkedCount: 20, errorCount: 0 }).allowed, true);
  assert.equal(canPersistPosterStateEntries({ entryCount: 0, catalogsBuilt: 5, checkedCount: 20, errorCount: 10 }).allowed, false);

  assert.equal(MAX_HISTORY_EVENTS_PER_SERIES, 8);
  const hist = {};
  for (let i = 1; i <= 10; i++) {
    appendPosterHistoryEvent(hist, 900, { at: `2026-12-25T0${i % 10}:00:00.000Z`, incoming: `جديد ح${i}`, final: `جديد ح${i}`, decision: "updated" });
  }
  assert.equal(hist["900"].length, 8);
  const prunedHist = prunePosterHistoryEntries({
    recentExpiredSeries: [{ at: "2026-12-22T00:00:00.000Z", incoming: null, final: null, decision: "expired_naturally" }],
    staleSeries: [{ at: "2026-12-10T00:00:00.000Z", incoming: null, final: null, decision: "expired_naturally" }]
  }, Date.parse("2026-12-25T10:00:00.000Z"));
  assert.ok(prunedHist.recentExpiredSeries && !prunedHist.staleSeries);

  const wSrc = fs.readFileSync("worker.js", "utf8");
  const sSrc = fs.readFileSync("scanner.mjs", "utf8");
  assert.ok(wSrc.includes("getExpectedSeasonEpisodeCount"));
  assert.ok(sSrc.includes("getExpectedSeasonEpisodeCount") && sSrc.includes("canPersistPosterStateEntries") && sSrc.includes("prunePosterHistoryEntries"));
});
