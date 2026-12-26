import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { shouldSkipBackupScheduledRun, computeNextHalfHourIso } from "../src/shared/cron-guard.mjs";
import {
  detectSeasonDistributionConflict,
  isCrossSeasonDateDuplicate,
  findActiveSeasonNeedingSupplement,
  mergeTvMazeRescueVideos,
  shouldScannerRescueSeasonWithTvMaze
} from "../src/shared/episode-resolver.mjs";
import { computeMergedEpisodesCacheTtl, SERIES_CACHE_TTLS } from "../src/worker/series-cache.mjs";
import { buildCronStatusReport, recordCronDispatchState, CRON_STATE_KV_KEY } from "../src/worker/cron-dispatcher.mjs";
import { releaseDay } from "../src/shared/calendar.mjs";

test("v9.4.21: backup schedule guard prevents duplicate runs when heartbeat is fresh", () => {
  const now = Date.parse("2026-12-22T12:17:00.000Z");
  const freshHb = { healthy: true, finishedAt: "2026-12-22T12:04:00.000Z" };
  const staleHb = { healthy: true, finishedAt: "2026-12-22T11:10:00.000Z" };
  const unhealthyHb = { healthy: false, finishedAt: "2026-12-22T12:04:00.000Z" };

  assert.equal(shouldSkipBackupScheduledRun(freshHb, now, { eventName: "schedule" }).skip, true);
  assert.equal(shouldSkipBackupScheduledRun(staleHb, now, { eventName: "schedule" }).skip, false);
  assert.equal(shouldSkipBackupScheduledRun(unhealthyHb, now, { eventName: "schedule" }).skip, false);
  assert.equal(shouldSkipBackupScheduledRun(freshHb, now, { eventName: "workflow_dispatch" }).skip, false);
  assert.equal(computeNextHalfHourIso(now), "2026-12-22T12:30:00.000Z");
});

test("v9.4.21: prevents episode duplication when season count matches but distribution differs (S1=3,S2=1 vs S1=2,S2=2)", () => {
  const cinemeta = [
    { id: "tt1:1:1", season: 1, episode: 1, title: "Episode 1", released: "2026-11-01T00:00:00.000Z" },
    { id: "tt1:1:2", season: 1, episode: 2, title: "Episode 2", released: "2026-11-08T00:00:00.000Z" },
    { id: "tt1:1:3", season: 1, episode: 3, title: "Episode 3", released: "2026-11-15T00:00:00.000Z" },
    { id: "tt1:2:1", season: 2, episode: 1, title: "Episode 1", released: "2026-11-22T00:00:00.000Z" }
  ];
  const tmdb = [
    { id: "tt1:1:1", season: 1, episode: 1, title: "Episode 1", released: "2026-11-01T00:00:00.000Z" },
    { id: "tt1:1:2", season: 1, episode: 2, title: "Episode 2", released: "2026-11-08T00:00:00.000Z" },
    { id: "tt1:2:1", season: 2, episode: 1, title: "Episode 1", released: "2026-11-15T00:00:00.000Z" },
    { id: "tt1:2:2", season: 2, episode: 2, title: "Episode 2", released: "2026-11-22T00:00:00.000Z" }
  ];
  const details = {
    status: "Returning Series",
    seasons: [{ season_number: 1, episode_count: 2 }, { season_number: 2, episode_count: 2 }]
  };

  assert.equal(detectSeasonDistributionConflict(cinemeta, details).conflict, true);
  assert.equal(findActiveSeasonNeedingSupplement(cinemeta, details, "2026-11-25"), null);
  const merged = mergeTvMazeRescueVideos({ currentVideos: cinemeta, tvMazeVideos: tmdb, details, todayStr: "2026-11-25" });
  assert.equal(merged.rescued, false);
  assert.equal(merged.videos.length, 4);
  assert.equal(
    isCrossSeasonDateDuplicate({ season: 2, episode: 1, title: "Episode 1", released: "2026-11-15T00:00:00.000Z" }, cinemeta),
    true
  );
});

test("v9.4.21: keeps two episodes airing on the same day in the same season and handles empty sources", () => {
  const current = [
    { id: "tt2:1:1", season: 1, episode: 1, title: "Ep 1", released: "2024-11-29T00:00:00.000Z" },
    { id: "tt2:2:1", season: 2, episode: 1, title: "A Good Deed", released: "2026-12-18T00:00:00.000Z" },
    { id: "tt2:2:2", season: 2, episode: 2, title: "Monster", released: "2026-12-18T00:00:00.000Z" }
  ];
  const tmdbS2 = [
    { id: "tt2:2:3", season: 2, episode: 3, title: "Episode 3", released: "2026-12-25T00:00:00.000Z" },
    { id: "tt2:2:4", season: 2, episode: 4, title: "Episode 4", released: "2026-12-25T00:00:00.000Z" }
  ];
  const details = {
    status: "Returning Series",
    seasons: [{ season_number: 1, episode_count: 1 }, { season_number: 2, episode_count: 4 }]
  };
  const merged = mergeTvMazeRescueVideos({ currentVideos: current, tvMazeVideos: tmdbS2, details, todayStr: "2026-12-22" });
  assert.equal(merged.rescued, true);
  assert.equal(merged.videos.length, 5);

  const allEmpty = mergeTvMazeRescueVideos({ currentVideos: [], tvMazeVideos: [], details, todayStr: "2026-12-22" });
  assert.deepEqual(allEmpty.videos, []);
});

test("v9.4.21: tightened 8-35d hiatus window, Edge Cache TTLs, Riyadh midnight, cron state, and wiring", async () => {
  const hiatusDetails = {
    status: "Returning Series",
    seasons: [{ season_number: 1, episode_count: 10 }],
    last_episode_to_air: { season_number: 1, episode_number: 10, air_date: "2026-10-15" }
  };
  const hiatusVideos = Array.from({ length: 10 }, (_, i) => ({
    season: 1, episode: i + 1, released: "2026-10-15T00:00:00.000Z"
  }));
  assert.equal(findActiveSeasonNeedingSupplement(hiatusVideos, hiatusDetails, "2026-12-22"), null);
  assert.equal(
    shouldScannerRescueSeasonWithTvMaze(
      { episodes: Array.from({ length: 10 }, (_, i) => ({ episode_number: i + 1, air_date: "2026-10-15" })) },
      hiatusDetails, 1, "2026-12-22"
    ),
    false
  );

  assert.equal(computeMergedEpisodesCacheTtl(hiatusVideos, { status: "Ended" }, "2026-12-22"), SERIES_CACHE_TTLS.ENDED);
  assert.equal(computeMergedEpisodesCacheTtl(hiatusVideos, hiatusDetails, "2026-12-22"), SERIES_CACHE_TTLS.HIATUS);
  assert.equal(
    computeMergedEpisodesCacheTtl([{ season: 1, episode: 1, released: "2026-12-22T00:00:00.000Z" }], { status: "Returning Series" }, "2026-12-22"),
    SERIES_CACHE_TTLS.AIRING_TODAY
  );
  assert.equal(
    computeMergedEpisodesCacheTtl([{ season: 1, episode: 1, released: "2026-12-18T00:00:00.000Z" }], { status: "Returning Series" }, "2026-12-22"),
    SERIES_CACHE_TTLS.ONGOING
  );

  assert.equal(releaseDay(new Date("2026-12-22T20:59:00.000Z")), "2026-12-22");
  assert.equal(releaseDay(new Date("2026-12-22T21:05:00.000Z")), "2026-12-23");

  const store = new Map();
  const fakeEnv = {
    GH_DISPATCH_TOKEN: "github_pat_secret",
    EARLY_KV: {
      get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
      put: async (k, v) => { store.set(k, v); }
    }
  };
  const saved = await recordCronDispatchState(fakeEnv, { cron: "*/30 * * * *" }, { ok: true, status: 204 }, "2026-12-22T12:00:00.000Z");
  assert.equal(saved.lastStatus, "accepted");
  assert.ok(store.has(CRON_STATE_KV_KEY));
  const report = buildCronStatusReport(saved, { healthy: true, finishedAt: "2026-12-22T12:03:00.000Z", durationSec: 180 }, fakeEnv);
  assert.equal(report.tokenConfigured, true);
  assert.equal(report.consecutiveDispatchFailures, 0);
  assert.equal(report.lastScanDurationSec, 180);

  const workerSrc = fs.readFileSync("worker.js", "utf8");
  assert.ok(workerSrc.includes("debugSeriesMatch") && workerSrc.includes("buildSeriesDiagnosticReport"));
  assert.ok(workerSrc.includes("readMergedVideosEdgeCache"));
  assert.ok(workerSrc.includes("buildCronStatusReport"));
  const yml = fs.readFileSync(".github/workflows/scanner.yml", "utf8");
  assert.ok(yml.includes('cron: "17,47 * * * *"'));
  assert.ok(yml.includes("GITHUB_EVENT_NAME"));
});
