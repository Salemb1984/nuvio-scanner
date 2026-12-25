import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  POSTER_HISTORY_KV_KEY,
  POSTER_STATE_SCHEMA_VERSION,
  resolveTodayAnchorAndFloor,
  buildValidatedSeriesBadge,
  deriveTimeAwareEpisodePresentation,
  reconcileSeriesPosterState,
  applyUnifiedPosterStateToLive,
  shouldPersistPosterStateDoc,
  validatePosterStateBundle,
  appendPosterHistoryEvent
} from "../src/shared/poster-state.mjs";

test("v9.4.20: today badge never uses yesterday episode as anchor and validates today episodes above prior floor", () => {
  const details = {
    last_episode_to_air: { season_number: 1, episode_number: 16, air_date: "2026-12-24" },
    next_episode_to_air: null
  };
  const seasonData = {
    episodes: [
      { episode_number: 15, air_date: "2026-12-24" },
      { episode_number: 16, air_date: "2026-12-24" },
      { episode_number: 17, air_date: "2026-12-25" },
      { episode_number: 18, air_date: "2026-12-25" }
    ]
  };
  const { todayAnchorEp, minFloorEp } = resolveTodayAnchorAndFloor(details, seasonData, 1, "2026-12-25");
  assert.equal(todayAnchorEp, null);
  assert.equal(minFloorEp, 16);

  const okToday = buildValidatedSeriesBadge({
    prefix: "اليوم", batchInfo: { sameDayEps: [17, 18] }, anchorEpNum: todayAnchorEp,
    minFloorEp, allowExceedAnchor: true, conflictFallbackLabel: "اليوم", color: "0284c7"
  });
  assert.equal(okToday.label, "اليوم ح17-18");
  assert.equal(okToday.lastVerifiedEp, 18);

  const conflictToday = buildValidatedSeriesBadge({
    prefix: "اليوم", batchInfo: { sameDayEps: [5, 6] }, anchorEpNum: todayAnchorEp,
    minFloorEp, allowExceedAnchor: true, conflictFallbackLabel: "اليوم", color: "0284c7"
  });
  assert.equal(conflictToday.label, "اليوم");
  assert.equal(conflictToday.batchDecision, "conflict_generic_below_prior_aired_floor");
});

test("v9.4.20: preserved 'اليوم ح15-16' automatically rolls to 'جديد ح15-16' next day and expires after window", () => {
  const dec24Entry = {
    tmdbId: 999, season: 1, lastVerifiedEp: 16, rangeStart: 15, rangeEnd: 16,
    airDate: "2026-12-24", isFullSeason: false, label: "اليوم ح15-16", color: "0284c7",
    isDynamic: true, stateHash: "1111aaaa", updatedAt: "2026-12-24T20:00:00.000Z"
  };

  const rec = reconcileSeriesPosterState(dec24Entry, {
    tmdbId: 999, season: 1, lastVerifiedEp: 6, rangeStart: 5, rangeEnd: 6,
    airDate: "2026-12-25", label: "جديد ح5-6", color: "ea580c", isDynamic: true
  }, { nowMs: Date.parse("2026-12-25T08:00:00.000Z"), todayStr: "2026-12-25" });

  assert.equal(rec.decision, "preserved_against_regression");
  assert.equal(rec.entry.label, "جديد ح15-16");
  assert.equal(rec.entry.color, "ea580c");
  assert.notEqual(rec.entry.stateHash, dec24Entry.stateHash);

  const liveUnified = applyUnifiedPosterStateToLive(
    { label: "جديد ح5-6", pillColor: "ea580c", textColor: "ea580c", season: 1, lastVerifiedEp: 6 },
    dec24Entry, { id: 999 }, { nowMs: Date.parse("2026-12-25T08:00:00.000Z"), todayStr: "2026-12-25" }
  );
  assert.equal(liveUnified.label, "جديد ح15-16");
  assert.equal(liveUnified.pillColor, "ea580c");

  const expired = deriveTimeAwareEpisodePresentation(dec24Entry, "2027-01-03");
  assert.equal(expired.expired, true);
  assert.equal(expired.entry, null);
});

test("v9.4.20: 72h validity with 12h periodic refresh, outage vs natural expiry, compact history, and wiring", () => {
  const t0 = Date.parse("2026-12-25T00:00:00.000Z");
  const prevDoc = {
    schema: POSTER_STATE_SCHEMA_VERSION,
    changedAt: "2026-12-24T00:00:00.000Z", verifiedAt: "2026-12-25T00:00:00.000Z",
    generatedAt: "2026-12-25T00:00:00.000Z", updatedAt: "2026-12-25T00:00:00.000Z", entries: {}
  };

  assert.equal(shouldPersistPosterStateDoc(prevDoc, false, t0 + 6 * 3600 * 1000).persist, false);
  assert.equal(shouldPersistPosterStateDoc(prevDoc, false, t0 + 13 * 3600 * 1000).persist, true);
  assert.equal(validatePosterStateBundle(prevDoc, t0 + 60 * 3600 * 1000), true);
  assert.equal(validatePosterStateBundle(prevDoc, t0 + 75 * 3600 * 1000), false);

  const prevEntry = {
    tmdbId: 500, season: 1, lastVerifiedEp: 8, rangeStart: 8, rangeEnd: 8,
    airDate: "2026-12-24", label: "جديد ح8", color: "ea580c", updatedAt: "2026-12-25T00:00:00.000Z"
  };
  const onErr = reconcileSeriesPosterState(prevEntry, null, { nowMs: t0 + 24 * 3600 * 1000, todayStr: "2026-12-26", sourceState: "error" });
  assert.equal(onErr.decision, "preserved_on_source_error");
  assert.equal(onErr.entry.label, "جديد ح8");

  const onExpire = reconcileSeriesPosterState(prevEntry, null, { nowMs: t0 + 24 * 3600 * 1000, todayStr: "2026-12-26", sourceState: "expired" });
  assert.equal(onExpire.decision, "expired_naturally");
  assert.equal(onExpire.entry.posterPresentation, null);
  assert.equal(onExpire.entry.episodeProgress.highestVerifiedEp, 8);

  assert.equal(applyUnifiedPosterStateToLive(null, prevEntry, { id: 500 }, { nowMs: t0 + 1000, todayStr: "2026-12-25", sourceFailed: false }), null);
  assert.equal(applyUnifiedPosterStateToLive(null, prevEntry, { id: 500 }, { nowMs: t0 + 1000, todayStr: "2026-12-25", sourceFailed: true }).label, "جديد ح8");

  const hist = {};
  for (let i = 1; i <= 7; i++) {
    appendPosterHistoryEvent(hist, 500, { at: `2026-12-25T0${i}:00:00Z`, incoming: `جديد ح${i}`, final: `جديد ح${i}`, decision: "updated" }, 5);
  }
  assert.equal(hist["500"].length, 5);
  assert.equal(hist["500"][0].final, "جديد ح3");
  assert.equal(appendPosterHistoryEvent(hist, 500, { at: "2026-12-25T08:00:00Z", incoming: "جديد ح7", final: "جديد ح7", decision: "updated" }), false);

  const wSrc = fs.readFileSync("worker.js", "utf8");
  const sSrc = fs.readFileSync("scanner.mjs", "utf8");
  const bannerCalls = [...wSrc.matchAll(/buildCinematicTopBanner\(/g)].length;
  const hashPasses = [...wSrc.matchAll(/(status\.stateHash|row\.stateHash)/g)].length;
  assert.ok(bannerCalls >= 6 && hashPasses >= 6);
  assert.ok(((wSrc.includes("_posterStateInflight") || wSrc.includes("snapshot-store.mjs")) || wSrc.includes("snapshot-store.mjs")) && wSrc.includes("resolveTodayAnchorAndFloor"));
  assert.ok(sSrc.includes("shouldPersistPosterStateDoc") && sSrc.includes("POSTER_HISTORY_KV_KEY") && sSrc.includes("resolveTodayAnchorAndFloor"));
  assert.ok(POSTER_HISTORY_KV_KEY.includes("poster_history"));
});
