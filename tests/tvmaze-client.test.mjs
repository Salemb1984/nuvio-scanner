import test from "node:test";
import assert from "node:assert/strict";
import {
  stripHtmlTags,
  normalizeTvMazeEpisodes,
  shouldRescueEpisodesWithTvMaze,
  scoreTvMazeShowCandidate,
  isTvMazeRescueBetter,
  fetchTvMazeSeriesVideos
} from "../src/shared/tvmaze-client.mjs";

test("stripHtmlTags cleans TVMaze HTML summaries safely", () => {
  assert.equal(stripHtmlTags("<p>Hello <b>world</b> &amp; friends!</p>"), "Hello world & friends!");
  assert.equal(stripHtmlTags(null), "");
});

test("normalizeTvMazeEpisodes isolates specials=1 to Season 0 and preserves IMDb playback IDs", () => {
  const raw = [
    { id: 102, season: 1, number: 2, type: "regular", name: "Ep Two", airdate: "2026-12-17", summary: "<p>Second</p>", image: { original: "https://img/2.jpg" } },
    { id: 101, season: 1, number: 1, type: "regular", name: "Ep One", airstamp: "2026-12-17T08:00:00+00:00", summary: "<p>First</p>", image: { medium: "https://img/1m.jpg" } },
    { id: 101, season: 1, number: 1, type: "regular", name: "Duplicate" },
    { id: 201, season: 1, number: null, type: "significant_special", name: "Holiday OVA", airdate: "2026-12-25", summary: "<p>Special</p>" },
    { id: 202, season: 1, number: null, type: "insignificant_special", name: "Undated Special", airdate: "" }
  ];
  const out = normalizeTvMazeEpisodes(raw, "tt36634761");
  assert.equal(out.length, 3);
  assert.equal(out[0].season, 0);
  assert.equal(out[0].episode, 1);
  assert.equal(out[0].isSpecial, true);
  assert.equal(out[0].id, "tt36634761:0:1");
  assert.equal(out[1].id, "tt36634761:1:1");
  assert.equal(out[1].overview, "First");
  assert.equal(out[2].id, "tt36634761:1:2");
  assert.equal(out[2].thumbnail, "https://img/2.jpg");
});

test("shouldRescueEpisodesWithTvMaze triggers on 0/1 episode or name-only Chinese drama and skips complete shows", () => {
  const details = {
    name: "Unaccustomed Earth",
    first_air_date: "2026-12-17",
    external_ids: { imdb_id: "tt36634761", tvdb_id: 462914 },
    seasons: [{ season_number: 1, episode_count: 1 }]
  };
  assert.equal(shouldRescueEpisodesWithTvMaze([{ season: 1, episode: 1 }], details, "2026-12-21"), true);
  assert.equal(shouldRescueEpisodesWithTvMaze([], { name: "Sentencing", original_name: "庭审", external_ids: {} }, "2026-12-21"), true);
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

test("scoreTvMazeShowCandidate accepts verified Chinese drama match and rejects wrong-year/wrong-country collisions", () => {
  const details = {
    name: "Sentencing",
    original_name: "庭审",
    first_air_date: "2026-12-18",
    origin_country: ["CN"],
    original_language: "zh",
    external_ids: {}
  };
  const validMatch = {
    id: 5001,
    name: "Sentencing",
    premiered: "2026-12-18",
    language: "Chinese",
    webChannel: { country: { code: "CN" } },
    externals: {}
  };
  const wrongCountry = {
    id: 5002,
    name: "Sentencing",
    premiered: "2026-11-01",
    language: "English",
    network: { country: { code: "US" } },
    externals: {}
  };
  const wrongYear = {
    id: 5003,
    name: "Sentencing",
    premiered: "2018-05-01",
    language: "Chinese",
    webChannel: { country: { code: "CN" } },
    externals: {}
  };
  assert.ok(scoreTvMazeShowCandidate(validMatch, details) >= 70);
  assert.equal(scoreTvMazeShowCandidate(wrongCountry, details), -1);
  assert.equal(scoreTvMazeShowCandidate(wrongYear, details), -1);
});

test("fetchTvMazeSeriesVideos retries HTTP 429, supports name fallback without IMDb/TVDB, and requests specials=1", async () => {
  const calls = [];
  let epAttempts = 0;
  const mockFetch = async (url) => {
    calls.push(url);
    if (url.includes("/search/shows?q=")) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          { show: { id: 9001, name: "Sentencing", premiered: "2019-01-01", language: "English", network: { country: { code: "US" } }, externals: {} } },
          { show: { id: 9002, name: "Sentencing", premiered: "2026-12-18", language: "Chinese", webChannel: { country: { code: "CN" } }, externals: {} } }
        ]
      };
    }
    if (url.includes("/shows/9002/episodes?specials=1")) {
      epAttempts += 1;
      if (epAttempts === 1) {
        return { ok: false, status: 429, headers: new Headers({ "retry-after": "1" }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () =>
          Array.from({ length: 4 }, (_, i) => ({
            id: i + 1,
            season: 1,
            number: i + 1,
            type: "regular",
            name: `Episode ${i + 1}`,
            airdate: "2026-12-18"
          }))
      };
    }
    return { ok: false, status: 404 };
  };

  let sleptMs = 0;
  const result = await fetchTvMazeSeriesVideos({
    baseContentId: "tmdb:777888",
    details: {
      name: "Sentencing",
      original_name: "庭审",
      first_air_date: "2026-12-18",
      origin_country: ["CN"],
      original_language: "zh",
      external_ids: {}
    },
    fetchImpl: mockFetch,
    sleepImpl: async (ms) => { sleptMs += ms; },
    includeMeta: true
  });

  assert.ok(result);
  assert.equal(result.matchedBy, "name");
  assert.equal(result.showId, 9002);
  assert.equal(result.videos.length, 4);
  assert.equal(result.videos[0].id, "tmdb:777888:1:1");
  assert.equal(epAttempts, 2);
  assert.ok(sleptMs >= 250);
  assert.equal(isTvMazeRescueBetter(result.videos, [{ season: 1, episode: 1 }]), true);
  assert.ok(calls.some((u) => u.includes("?specials=1")));
});
