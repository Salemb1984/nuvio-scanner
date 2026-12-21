import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeCinemetaVideos,
  fetchCinemetaSeriesVideos,
  applyEarlyEpisodeMarks
} from "../src/worker/cinemeta-videos.mjs";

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

test("applyEarlyEpisodeMarks supports direct match and merged-season anime absolute mapping", () => {
  const videos = [
    { id: "tt1:1:1", title: "S1E1", season: 1, episode: 1, overview: "" },
    { id: "tt1:1:2", title: "S1E2", season: 1, episode: 2, overview: "" },
    { id: "tt1:2:1", title: "S2E1", season: 2, episode: 1, overview: "" }
  ];
  const count = applyEarlyEpisodeMarks(videos, { season: 1, earlyEpisodes: [3] }, { tmdbMergedSingleSeason: true });
  assert.equal(count, 1);
  assert.equal(videos[2].earlySource, true);
  assert.ok(videos[2].title.includes("S2E1"));
  assert.equal(videos[0].earlySource, undefined);

  const normalVideos = [
    { id: "tt2:1:1", title: "S1E1", season: 1, episode: 1, overview: "" },
    { id: "tt2:2:1", title: "S2E1", season: 2, episode: 1, overview: "" }
  ];
  const normalCount = applyEarlyEpisodeMarks(normalVideos, { season: 1, earlyEpisodes: [2] }, { tmdbMergedSingleSeason: false });
  assert.equal(normalCount, 0);
  assert.equal(normalVideos[1].earlySource, undefined);
});
