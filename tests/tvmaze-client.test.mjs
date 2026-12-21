import test from "node:test";
import assert from "node:assert/strict";
import {
  stripHtmlTags,
  normalizeTvMazeEpisodes,
  shouldRescueEpisodesWithTvMaze,
  isTvMazeRescueBetter,
  fetchTvMazeSeriesVideos
} from "../src/shared/tvmaze-client.mjs";

test("stripHtmlTags cleans TVMaze HTML summaries safely", () => {
  assert.equal(stripHtmlTags("<p>Hello <b>world</b> &amp; friends!</p>"), "Hello world & friends!");
  assert.equal(stripHtmlTags(null), "");
});

test("normalizeTvMazeEpisodes preserves IMDb playback IDs and filters invalid/special entries", () => {
  const raw = [
    { season: 1, number: 2, name: "Ep Two", airdate: "2026-12-17", summary: "<p>Second</p>", image: { original: "https://img/2.jpg" } },
    { season: 1, number: 1, name: "Ep One", airstamp: "2026-12-17T08:00:00+00:00", summary: "<p>First</p>", image: { medium: "https://img/1m.jpg" } },
    { season: 1, number: 1, name: "Duplicate" },
    { season: 1, number: null, name: "TVMaze Special" }
  ];
  const out = normalizeTvMazeEpisodes(raw, "tt36634761");
  assert.equal(out.length, 2);
  assert.equal(out[0].id, "tt36634761:1:1");
  assert.equal(out[0].title, "Ep One");
  assert.equal(out[0].overview, "First");
  assert.equal(out[0].thumbnail, "https://img/1m.jpg");
  assert.equal(out[1].id, "tt36634761:1:2");
  assert.equal(out[1].released, "2026-12-17T00:00:00.000Z");
  assert.equal(out[1].thumbnail, "https://img/2.jpg");
});

test("shouldRescueEpisodesWithTvMaze triggers on 0/1 episode (Unaccustomed Earth) and skips complete shows", () => {
  const details = {
    first_air_date: "2026-12-17",
    external_ids: { imdb_id: "tt36634761", tvdb_id: 462914 },
    seasons: [{ season_number: 1, episode_count: 1 }]
  };
  assert.equal(shouldRescueEpisodesWithTvMaze([{ season: 1, episode: 1 }], details, "2026-12-21"), true);
  assert.equal(shouldRescueEpisodesWithTvMaze([], details, "2026-12-21"), true);
  assert.equal(
    shouldRescueEpisodesWithTvMaze(
      Array.from({ length: 8 }, (_, i) => ({ season: 1, episode: i + 1 })),
      { ...details, seasons: [{ season_number: 1, episode_count: 8 }] },
      "2026-12-21"
    ),
    false
  );
  assert.equal(shouldRescueEpisodesWithTvMaze([], { external_ids: {} }, "2026-12-21"), false);
});

test("fetchTvMazeSeriesVideos rescues episodes via IMDb or falls back to TVDB ID and handles outages", async () => {
  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    if (url.includes("imdb=tt36634761")) return { ok: false, status: 404 };
    if (url.includes("thetvdb=462914")) return { ok: true, json: async () => ({ id: 88991 }) };
    if (url.includes("/shows/88991/episodes")) {
      return {
        ok: true,
        json: async () =>
          Array.from({ length: 8 }, (_, i) => ({
            season: 1,
            number: i + 1,
            name: `Episode ${i + 1}`,
            airdate: "2026-12-17",
            summary: `<p>Plot ${i + 1}</p>`
          }))
      };
    }
    return { ok: false, status: 404 };
  };

  const rescued = await fetchTvMazeSeriesVideos({
    imdbId: "tt36634761",
    tvdbId: 462914,
    baseContentId: "tt36634761",
    fetchImpl: mockFetch
  });
  assert.equal(rescued.length, 8);
  assert.equal(rescued[0].id, "tt36634761:1:1");
  assert.equal(rescued[7].id, "tt36634761:1:8");
  assert.equal(isTvMazeRescueBetter(rescued, [{ season: 1, episode: 1 }]), true);
  assert.equal(isTvMazeRescueBetter(rescued.slice(0, 1), [{ season: 1, episode: 1 }]), false);
  assert.equal(calls.length, 3);

  const downFetch = async () => {
    throw new Error("timeout");
  };
  assert.equal(
    await fetchTvMazeSeriesVideos({ imdbId: "tt36634761", baseContentId: "tt36634761", fetchImpl: downFetch }),
    null
  );
});
