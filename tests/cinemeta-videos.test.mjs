import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeCinemetaVideos,
  fetchCinemetaSeriesVideos,
  isCinemetaVideoListComplete,
  applyEarlyEpisodeMarks
} from "../src/shared/cinemeta-client.mjs";

test("normalizeCinemetaVideos preserves multi-season anime structure and deduplicates", () => {
  const raw = [
    { season: 2, number: 1, name: "Hidden Inventory", firstAired: "2023-07-06T00:00:00.000Z", description: "S2 ep1" },
    { season: 1, episode: 1, title: "Ryomen Sukuna", released: "2020-10-03T00:00:00.000Z", overview: "S1 ep1", thumbnail: "https://example.com/1.jpg" },
    { season: 1, episode: 1, title: "Duplicate", released: "2020-10-03T00:00:00.000Z" },
    { season: 0, episode: 1, name: "Special 1" },
    { season: -1, episode: 1, name: "Invalid" }
  ];
  const out = normalizeCinemetaVideos(raw, "tt12343534");
  assert.equal(out.length, 3);
  assert.equal(out[0].id, "tt12343534:0:1");
  assert.equal(out[1].id, "tt12343534:1:1");
  assert.equal(out[1].title, "Ryomen Sukuna");
  assert.equal(out[2].id, "tt12343534:2:1");
  assert.equal(out[2].title, "Hidden Inventory");
  assert.equal(out[2].overview, "S2 ep1");
});

test("fetchCinemetaSeriesVideos returns videos on success and null for fallback on failure", async () => {
  const okFetch = async () => ({
    ok: true,
    json: async () => ({
      meta: { videos: [{ season: 1, episode: 1, name: "Ep 1" }, { season: 2, episode: 1, name: "Ep 2" }] }
    })
  });
  const okRes = await fetchCinemetaSeriesVideos("tt12343534", 900, okFetch);
  assert.equal(okRes.length, 2);
  assert.equal(okRes[1].season, 2);

  const failFetch = async () => ({ ok: false });
  assert.equal(await fetchCinemetaSeriesVideos("tt12343534", 900, failFetch), null);
  assert.equal(await fetchCinemetaSeriesVideos("tmdb:95479", 900, okFetch), null);
});

test("isCinemetaVideoListComplete accepts complete ended/ongoing anime and rejects truncated or missing-season lists", () => {
  const fullEnded = Array.from({ length: 89 }, (_, i) => ({
    season: Math.floor(i / 24) + 1,
    episode: (i % 24) + 1,
    released: "2023-11-04T00:00:00.000Z"
  }));
  assert.equal(
    isCinemetaVideoListComplete(fullEnded, { status: "Ended", seasons: [{ season_number: 1, episode_count: 89 }] }),
    true
  );
  assert.equal(
    isCinemetaVideoListComplete(fullEnded.slice(0, 10), { status: "Ended", seasons: [{ season_number: 1, episode_count: 40 }] }),
    false
  );

  const brandNewAnime = Array.from({ length: 6 }, (_, i) => ({
    season: 1,
    episode: i + 1,
    released: "2026-12-18T00:00:00.000Z"
  }));
  assert.equal(
    isCinemetaVideoListComplete(brandNewAnime, {
      status: "Returning Series",
      seasons: [{ season_number: 1, episode_count: 24 }],
      last_episode_to_air: { season_number: 1, episode_number: 6, air_date: "2026-12-18" }
    }),
    true
  );

  const missingSeasonWestern = [
    ...Array.from({ length: 10 }, (_, i) => ({ season: 1, episode: i + 1, released: "2022-01-01T00:00:00.000Z" })),
    ...Array.from({ length: 10 }, (_, i) => ({ season: 2, episode: i + 1, released: "2024-01-01T00:00:00.000Z" }))
  ];
  assert.equal(
    isCinemetaVideoListComplete(missingSeasonWestern, {
      status: "Returning Series",
      seasons: [
        { season_number: 1, episode_count: 10 },
        { season_number: 2, episode_count: 10 },
        { season_number: 3, episode_count: 8 }
      ],
      last_episode_to_air: { season_number: 3, episode_number: 4, air_date: "2026-12-19" }
    }),
    false
  );
});

test("applyEarlyEpisodeMarks supports direct/merged mapping and is idempotent on repeat calls", () => {
  const videos = [
    { id: "tt1:1:1", title: "S1E1", season: 1, episode: 1, overview: "" },
    { id: "tt1:1:2", title: "S1E2", season: 1, episode: 2, overview: "" },
    { id: "tt1:2:1", title: "S2E1", season: 2, episode: 1, overview: "Desc" }
  ];
  const firstCount = applyEarlyEpisodeMarks(videos, { season: 1, earlyEpisodes: [3] }, { tmdbMergedSingleSeason: true });
  assert.equal(firstCount, 1);
  const titleAfterFirst = videos[2].title;
  const overviewAfterFirst = videos[2].overview;
  assert.equal(videos[2].earlySource, true);
  assert.ok(titleAfterFirst.includes("S2E1"));

  const secondCount = applyEarlyEpisodeMarks(videos, { season: 1, earlyEpisodes: [3] }, { tmdbMergedSingleSeason: true });
  assert.equal(secondCount, 0);
  assert.equal(videos[2].title, titleAfterFirst);
  assert.equal(videos[2].overview, overviewAfterFirst);

  const normalVideos = [
    { id: "tt2:1:1", title: "S1E1", season: 1, episode: 1, overview: "" },
    { id: "tt2:2:1", title: "S2E1", season: 2, episode: 1, overview: "" }
  ];
  assert.equal(applyEarlyEpisodeMarks(normalVideos, { season: 1, earlyEpisodes: [2] }, { tmdbMergedSingleSeason: false }), 0);
  assert.equal(normalVideos[1].earlySource, undefined);
});
