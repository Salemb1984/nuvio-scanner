import test from "node:test";
import assert from "node:assert/strict";
import {
  shouldFetchCinemetaForSeriesBadge,
  shouldDeferPriorSeasonPurge,
  createPriorSeasonPurgeController,
  buildCinemetaSeriesOverlay
} from "../src/shared/cinemeta-series.mjs";

function makeSeq(season, count, yearMonth, startDay = 1) {
  return Array.from({ length: count }, (_, idx) => {
    const ep = idx + 1;
    const day = String(Math.min(28, startDay + idx)).padStart(2, "0");
    return { season, episode: ep, title: `S${season}E${ep}`, released: `${yearMonth}-${day}T00:00:00.000Z` };
  });
}

test("buildCinemetaSeriesOverlay maps merged anime (Apothecary Diaries S1E60 -> S3E12) with 1-day timezone drift", () => {
  const videos = [
    ...makeSeq(1, 24, "2023-10"),
    ...makeSeq(2, 24, "2025-01"),
    ...makeSeq(3, 12, "2026-12", 6),
    { season: 4, episode: 1, title: "Future", released: "2027-10-01T00:00:00.000Z" }
  ];
  const details = {
    id: 210506,
    status: "Returning Series",
    original_language: "ja",
    genres: [{ id: 16, name: "Animation" }],
    external_ids: { imdb_id: "tt26743760" },
    seasons: [{ season_number: 1, episode_count: 60 }],
    last_episode_to_air: { season_number: 1, episode_number: 60, air_date: "2026-12-18" },
    next_episode_to_air: { season_number: 1, episode_number: 61, air_date: "2026-12-25" }
  };

  assert.equal(shouldFetchCinemetaForSeriesBadge(details), true);
  const overlay = buildCinemetaSeriesOverlay(details, videos, "2026-12-21");
  assert.ok(overlay);
  assert.equal(overlay.details.last_episode_to_air.season_number, 3);
  assert.equal(overlay.details.last_episode_to_air.episode_number, 12);
  assert.equal(overlay.details.last_episode_to_air.air_date, "2026-12-18");
  assert.equal(overlay.details.next_episode_to_air.season_number, 3);
  assert.equal(overlay.details.next_episode_to_air.episode_number, 13);
});

test("shouldFetchCinemetaForSeriesBadge includes Chinese Donghua and Korean animation while skipping live-action and Western series", () => {
  const donghua = {
    status: "Returning Series",
    original_language: "zh",
    origin_country: ["CN"],
    genres: [{ id: 16, name: "Animation" }],
    external_ids: { imdb_id: "tt14829248" },
    seasons: [{ season_number: 1, episode_count: 18 }],
    last_episode_to_air: { season_number: 1, episode_number: 18, air_date: "2026-12-18" }
  };
  const koreanAnim = { ...donghua, original_language: "ko", origin_country: ["KR"] };
  const liveCdrama = { ...donghua, genres: [{ id: 18, name: "Drama" }] };
  const westernDrama = {
    status: "Returning Series",
    original_language: "en",
    origin_country: ["US"],
    genres: [{ id: 18, name: "Drama" }],
    external_ids: { imdb_id: "tt3581920" },
    seasons: [{ season_number: 1, episode_count: 9 }, { season_number: 2, episode_count: 7 }],
    last_episode_to_air: { season_number: 2, episode_number: 5, air_date: "2026-12-19" }
  };

  assert.equal(shouldFetchCinemetaForSeriesBadge(donghua), true);
  assert.equal(shouldFetchCinemetaForSeriesBadge(koreanAnim), true);
  assert.equal(shouldFetchCinemetaForSeriesBadge(liveCdrama), false);
  assert.equal(shouldFetchCinemetaForSeriesBadge(westernDrama), false);
});

test("buildCinemetaSeriesOverlay detects equal-season-count distribution mismatch without touching normal Western shows", () => {
  const mismatchedAnime = {
    status: "Returning Series",
    seasons: [
      { season_number: 1, episode_count: 36 },
      { season_number: 2, episode_count: 6 }
    ],
    last_episode_to_air: { season_number: 2, episode_number: 6, air_date: "2026-12-18" },
    next_episode_to_air: null
  };
  const cinemetaSplit = [
    ...makeSeq(1, 24, "2024-01"),
    ...makeSeq(2, 18, "2026-12", 1)
  ];
  const overlay = buildCinemetaSeriesOverlay(mismatchedAnime, cinemetaSplit, "2026-12-21");
  assert.ok(overlay);
  assert.equal(overlay.details.last_episode_to_air.season_number, 2);
  assert.equal(overlay.details.last_episode_to_air.episode_number, 18);

  const normalWestern = {
    status: "Returning Series",
    seasons: [
      { season_number: 1, episode_count: 10 },
      { season_number: 2, episode_count: 8 }
    ],
    last_episode_to_air: { season_number: 2, episode_number: 5, air_date: "2026-12-15" }
  };
  const westernCinemeta = [
    ...makeSeq(1, 10, "2023-01"),
    ...makeSeq(2, 9, "2026-12", 11)
  ];
  assert.equal(buildCinemetaSeriesOverlay(normalWestern, westernCinemeta, "2026-12-21"), null);
});

test("buildCinemetaSeriesOverlay ignores phantom future episodes when TMDB marks series Ended", () => {
  const videos = [
    ...makeSeq(1, 12, "2023-01"),
    ...makeSeq(2, 12, "2024-01"),
    { season: 3, episode: 1, title: "Phantom", released: "2027-08-01T00:00:00.000Z" }
  ];
  const endedDetails = {
    status: "Ended",
    seasons: [{ season_number: 1, episode_count: 24 }],
    last_episode_to_air: { season_number: 1, episode_number: 24, air_date: "2024-01-12" },
    next_episode_to_air: null
  };
  const overlay = buildCinemetaSeriesOverlay(endedDetails, videos, "2026-12-21");
  assert.ok(overlay);
  assert.equal(overlay.details.last_episode_to_air.season_number, 2);
  assert.equal(overlay.details.last_episode_to_air.episode_number, 12);
  assert.equal(overlay.details.next_episode_to_air, null);
});

test("buildCinemetaSeriesOverlay sorts upcoming by air_date first and never duplicates last/next match", () => {
  const closeVideos = [
    { season: 1, episode: 1, title: "S1E1", released: "2024-01-01T00:00:00.000Z" },
    { season: 2, episode: 1, title: "S2E1", released: "2025-01-01T00:00:00.000Z" },
    { season: 3, episode: 11, title: "S3E11", released: "2026-12-20T00:00:00.000Z" },
    { season: 3, episode: 12, title: "S3E12", released: "2026-12-21T00:00:00.000Z" }
  ];
  const closeOverlay = buildCinemetaSeriesOverlay(
    {
      seasons: [{ season_number: 1, episode_count: 2 }, { season_number: 2, episode_count: 2 }],
      last_episode_to_air: { season_number: 2, episode_number: 1, air_date: "2026-12-20" },
      next_episode_to_air: { season_number: 2, episode_number: 2, air_date: "2026-12-21" }
    },
    closeVideos,
    "2026-12-20"
  );
  assert.equal(closeOverlay.details.last_episode_to_air.episode_number, 11);
  assert.equal(closeOverlay.details.next_episode_to_air.episode_number, 12);

  const outOfOrderVideos = [
    { season: 1, episode: 1, title: "S1E1", released: "2024-01-01T00:00:00.000Z" },
    { season: 2, episode: 1, title: "S2E1", released: "2025-01-01T00:00:00.000Z" },
    { season: 3, episode: 12, title: "S3E12", released: "2026-12-18T00:00:00.000Z" },
    { season: 3, episode: 13, title: "Delayed", released: "2027-02-01T00:00:00.000Z" },
    { season: 4, episode: 1, title: "Earlier S4", released: "2027-01-05T00:00:00.000Z" }
  ];
  const ooOverlay = buildCinemetaSeriesOverlay(
    {
      seasons: [{ season_number: 1, episode_count: 5 }],
      last_episode_to_air: { season_number: 1, episode_number: 3, air_date: "2026-12-18" },
      next_episode_to_air: null
    },
    outOfOrderVideos,
    "2026-12-21"
  );
  assert.equal(ooOverlay.details.next_episode_to_air.season_number, 4);
  assert.equal(ooOverlay.details.next_episode_to_air.air_date, "2027-01-05");
});

test("createPriorSeasonPurgeController simulates full KV lock lifecycle across failure, retry, save, and clean purge", async () => {
  const kv = new Map([["v-lock-kv-v1:tv:210506:s1:range", { season: 1, episodes: [60] }]]);
  const kvDelete = async (key) => kv.delete(key);
  let purgedCount = 0;

  assert.equal(
    shouldDeferPriorSeasonPurge({ cinemetaOverlay: {}, existingLock: null, priorSeasonKeys: ["v-lock-kv-v1:tv:210506:s1:range"] }),
    true
  );

  // Run 1: Season 3 fetch fails -> S1 lock MUST remain in KV
  const run1 = createPriorSeasonPurgeController({
    cinemetaOverlay: { details: {} },
    existingLock: null,
    priorSeasonKeys: ["v-lock-kv-v1:tv:210506:s1:range"],
    kvDelete,
    onPurged: () => { purgedCount += 1; }
  });
  await run1.purgeIfImmediate();
  await run1.finalizeAfterSeasonCheck({ seasonFetched: false, savedNewLock: false, cleanCompletion: false });
  assert.equal(kv.has("v-lock-kv-v1:tv:210506:s1:range"), true);

  // Run 2: Season 3 fetched, transient stream failure -> S1 lock MUST remain in KV
  const run2 = createPriorSeasonPurgeController({
    cinemetaOverlay: { details: {} },
    existingLock: null,
    priorSeasonKeys: ["v-lock-kv-v1:tv:210506:s1:range"],
    kvDelete,
    onPurged: () => { purgedCount += 1; }
  });
  await run2.purgeIfImmediate();
  await run2.finalizeAfterSeasonCheck({ seasonFetched: true, savedNewLock: false, cleanCompletion: false });
  assert.equal(kv.has("v-lock-kv-v1:tv:210506:s1:range"), true);

  // Run 3: Season 3 fetched and new S3 lock saved -> old S1 lock is DELETED
  const run3 = createPriorSeasonPurgeController({
    cinemetaOverlay: { details: {} },
    existingLock: null,
    priorSeasonKeys: ["v-lock-kv-v1:tv:210506:s1:range"],
    kvDelete,
    onPurged: () => { purgedCount += 1; }
  });
  await run3.purgeIfImmediate();
  kv.set("v-lock-kv-v1:tv:210506:s3:range", { season: 3, episodes: [13] });
  await run3.finalizeAfterSeasonCheck({ seasonFetched: true, savedNewLock: true, cleanCompletion: true });
  assert.equal(kv.has("v-lock-kv-v1:tv:210506:s1:range"), false);
  assert.equal(kv.has("v-lock-kv-v1:tv:210506:s3:range"), true);
  assert.equal(purgedCount, 1);

  // Clean completion with no early episode found -> purges stale prior key safely
  kv.set("v-lock-kv-v1:tv:999:s1:range", { season: 1, episodes: [24] });
  const runClean = createPriorSeasonPurgeController({
    cinemetaOverlay: { details: {} },
    existingLock: null,
    priorSeasonKeys: ["v-lock-kv-v1:tv:999:s1:range"],
    kvDelete
  });
  await runClean.purgeIfImmediate();
  assert.equal(kv.has("v-lock-kv-v1:tv:999:s1:range"), true);
  await runClean.finalizeAfterSeasonCheck({ seasonFetched: true, savedNewLock: false, cleanCompletion: true });
  assert.equal(kv.has("v-lock-kv-v1:tv:999:s1:range"), false);
});
