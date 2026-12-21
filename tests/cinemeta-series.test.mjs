import test from "node:test";
import assert from "node:assert/strict";
import {
  shouldFetchCinemetaForSeriesBadge,
  shouldDeferPriorSeasonPurge,
  buildCinemetaSeriesOverlay
} from "../src/shared/cinemeta-series.mjs";

function makeSeq(season, count, yearMonth, startDay = 1) {
  return Array.from({ length: count }, (_, idx) => {
    const ep = idx + 1;
    const day = String(Math.min(28, startDay + idx)).padStart(2, "0");
    return { season, episode: ep, title: `S${season}E${ep}`, released: `${yearMonth}-${day}T00:00:00.000Z` };
  });
}

test("buildCinemetaSeriesOverlay maps merged anime (Apothecary Diaries S1E60 -> S3E12) and handles S4 placeholder", () => {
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
  assert.equal(overlay.details.next_episode_to_air.air_date, "2026-12-25");
  assert.equal(overlay.seasonSnapshot.get(3).episodes.length, 13);
});

test("buildCinemetaSeriesOverlay synthesizes latest episode when Cinemeta is 1 episode behind TMDB", () => {
  const videos = [
    ...makeSeq(1, 24, "2023-10"),
    ...makeSeq(2, 24, "2025-01"),
    ...makeSeq(3, 11, "2026-12", 1)
  ];
  const details = {
    id: 210506,
    status: "Returning Series",
    seasons: [{ season_number: 1, episode_count: 60 }],
    last_episode_to_air: { season_number: 1, episode_number: 60, air_date: "2026-12-18" },
    next_episode_to_air: { season_number: 1, episode_number: 61, air_date: "2026-12-25" }
  };

  const overlay = buildCinemetaSeriesOverlay(details, videos, "2026-12-21");
  assert.ok(overlay);
  assert.equal(overlay.details.last_episode_to_air.season_number, 3);
  assert.equal(overlay.details.last_episode_to_air.episode_number, 12);
  assert.equal(overlay.details.next_episode_to_air.season_number, 3);
  assert.equal(overlay.details.next_episode_to_air.episode_number, 13);
});

test("buildCinemetaSeriesOverlay sorts upcoming by air_date first and never matches last and next to the same episode", () => {
  const closeVideos = [
    { season: 1, episode: 1, title: "S1E1", released: "2024-01-01T00:00:00.000Z" },
    { season: 2, episode: 1, title: "S2E1", released: "2025-01-01T00:00:00.000Z" },
    { season: 3, episode: 11, title: "S3E11", released: "2026-12-20T00:00:00.000Z" },
    { season: 3, episode: 12, title: "S3E12", released: "2026-12-21T00:00:00.000Z" }
  ];
  const closeDetails = {
    seasons: [{ season_number: 1, episode_count: 2 }, { season_number: 2, episode_count: 2 }],
    last_episode_to_air: { season_number: 2, episode_number: 1, air_date: "2026-12-20" },
    next_episode_to_air: { season_number: 2, episode_number: 2, air_date: "2026-12-21" }
  };
  const closeOverlay = buildCinemetaSeriesOverlay(closeDetails, closeVideos, "2026-12-20");
  assert.equal(closeOverlay.details.last_episode_to_air.season_number, 3);
  assert.equal(closeOverlay.details.last_episode_to_air.episode_number, 11);
  assert.equal(closeOverlay.details.next_episode_to_air.season_number, 3);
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
  assert.equal(ooOverlay.details.next_episode_to_air.episode_number, 1);
  assert.equal(ooOverlay.details.next_episode_to_air.air_date, "2027-01-05");
});

test("shouldDeferPriorSeasonPurge protects active prior locks during Cinemeta season transition", () => {
  assert.equal(
    shouldDeferPriorSeasonPurge({ cinemetaOverlay: {}, existingLock: null, priorSeasonKeys: ["k:s1:range"] }),
    true
  );
  assert.equal(
    shouldDeferPriorSeasonPurge({ cinemetaOverlay: {}, existingLock: { ok: true }, priorSeasonKeys: ["k:s1:range"] }),
    false
  );
  assert.equal(
    shouldDeferPriorSeasonPurge({ cinemetaOverlay: null, existingLock: null, priorSeasonKeys: ["k:s1:range"] }),
    false
  );
});

test("shouldFetchCinemetaForSeriesBadge and overlay skip normal Western/ended series", () => {
  const normal = {
    id: 100088,
    status: "Returning Series",
    original_language: "en",
    genres: [{ id: 18, name: "Drama" }],
    external_ids: { imdb_id: "tt3581920" },
    seasons: [{ season_number: 1, episode_count: 9 }, { season_number: 2, episode_count: 7 }],
    last_episode_to_air: { season_number: 2, episode_number: 5, air_date: "2026-12-19" }
  };
  assert.equal(shouldFetchCinemetaForSeriesBadge(normal), false);
  assert.equal(
    buildCinemetaSeriesOverlay(normal, [...makeSeq(1, 9, "2023-01"), ...makeSeq(2, 7, "2026-12")], "2026-12-21"),
    null
  );
  assert.equal(shouldFetchCinemetaForSeriesBadge({ ...normal, status: "Ended", original_language: "ja", genres: [{ id: 16 }] }), false);
});
