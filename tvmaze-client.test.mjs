import test from "node:test";
import assert from "node:assert/strict";
import {
  stripHtmlTags,
  parseRetryAfterMs,
  collectAlternativeTitles,
  resetTvMazeCircuitBreaker,
  getTvMazeCircuitBreakerState,
  fetchTvMazeJson,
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

test("parseRetryAfterMs supports both numeric seconds and HTTP-date headers with max clamping", () => {
  const now = Date.parse("2026-12-21T19:00:00.000Z");
  assert.equal(parseRetryAfterMs("1", now, 1500), 1000);
  assert.equal(parseRetryAfterMs("10", now, 1500), 1500);
  assert.equal(parseRetryAfterMs("0", now, 1500), 250);
  assert.equal(parseRetryAfterMs("Mon, 21 Dec 2026 19:00:02 GMT", now, 3000), 2000);
  assert.equal(parseRetryAfterMs("Mon, 21 Dec 2026 19:00:10 GMT", now, 1500), 1500);
  assert.equal(parseRetryAfterMs("Mon, 21 Dec 2026 18:59:50 GMT", now, 1500), 250);
  assert.equal(parseRetryAfterMs("invalid-date", now, 1500), null);
});

test("fetchTvMazeJson enforces circuit breaker on repeated 429/5xx failures and resets on cooldown or 404", async () => {
  resetTvMazeCircuitBreaker();
  let now = 1_000_000;
  let calls = 0;

  const fail429 = async () => {
    calls += 1;
    return { ok: false, status: 429, headers: new Headers({ "retry-after": "1" }) };
  };

  for (let i = 0; i < 3; i += 1) {
    const out = await fetchTvMazeJson("https://api.tvmaze.com/test", {
      fetchImpl: fail429,
      maxRetries: 0,
      nowFn: () => now,
      sleepImpl: async () => {}
    });
    assert.equal(out, null);
  }

  assert.equal(calls, 3);
  assert.equal(getTvMazeCircuitBreakerState(now).isOpen, true);

  const skipped = await fetchTvMazeJson("https://api.tvmaze.com/test", {
    fetchImpl: fail429,
    maxRetries: 0,
    nowFn: () => now + 5000,
    sleepImpl: async () => {}
  });
  assert.equal(skipped, null);
  assert.equal(calls, 3);

  const notFoundFetch = async () => {
    calls += 1;
    return { ok: false, status: 404 };
  };
  await fetchTvMazeJson("https://api.tvmaze.com/missing", {
    fetchImpl: notFoundFetch,
    maxRetries: 0,
    nowFn: () => now + 65_000,
    sleepImpl: async () => {}
  });
  assert.equal(calls, 4);
  assert.equal(getTvMazeCircuitBreakerState(now + 65_000).isOpen, false);
  assert.equal(getTvMazeCircuitBreakerState(now + 65_000).consecutiveFailures, 0);
  resetTvMazeCircuitBreaker();
});

test("collectAlternativeTitles extracts deduplicated primary, alternative, romanized, and translated titles", () => {
  const details = {
    name: "Sentencing",
    original_name: "庭审",
    alternative_titles: {
      results: [
        { iso_3166_1: "US", title: "The Verdict" },
        { iso_3166_1: "CN", title: "Ting Shen", type: "Romanized" },
        { iso_3166_1: "US", title: "Sentencing" }
      ]
    },
    translations: {
      translations: [
        { iso_639_1: "en", data: { name: "Courtroom Verdict" } }
      ]
    }
  };
  const titles = collectAlternativeTitles(details);
  assert.deepEqual(titles.slice(0, 4), ["庭审", "Sentencing", "The Verdict", "Ting Shen"]);
  assert.ok(titles.includes("Courtroom Verdict"));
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
  assert.equal(out[2].id, "tt36634761:1:2");
});

test("shouldRescueEpisodesWithTvMaze triggers on 0/1 episode or alternative-title Chinese drama and skips complete shows", () => {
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

test("scoreTvMazeShowCandidate matches via alternative Chinese/English title while rejecting wrong-year/country collisions", () => {
  const details = {
    name: "Sentencing",
    original_name: "庭审",
    alternative_titles: { results: [{ iso_3166_1: "US", title: "The Final Verdict" }] },
    first_air_date: "2026-12-18",
    origin_country: ["CN"],
    original_language: "zh",
    external_ids: {}
  };
  const altTitleMatch = {
    id: 5001,
    name: "The Final Verdict",
    premiered: "2026-12-18",
    language: "Chinese",
    webChannel: { country: { code: "CN" } },
    externals: {}
  };
  const wrongCountry = {
    id: 5002,
    name: "The Final Verdict",
    premiered: "2026-11-01",
    language: "English",
    network: { country: { code: "US" } },
    externals: {}
  };
  assert.ok(scoreTvMazeShowCandidate(altTitleMatch, details) >= 70);
  assert.equal(scoreTvMazeShowCandidate(wrongCountry, details), -1);
});

test("fetchTvMazeSeriesVideos caps alternative-title search at 3 queries, retries HTTP 429 HTTP-date, and requests specials=1", async () => {
  resetTvMazeCircuitBreaker();
  const searchQueries = [];
  let epAttempts = 0;
  const now = Date.parse("2026-12-21T19:00:00.000Z");

  const mockFetch = async (url) => {
    if (url.includes("/search/shows?q=")) {
      searchQueries.push(url);
      if (url.includes("The%20Final%20Verdict")) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            { show: { id: 9002, name: "The Final Verdict", premiered: "2026-12-18", language: "Chinese", webChannel: { country: { code: "CN" } }, externals: {} } }
          ]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    }
    if (url.includes("/shows/9002/episodes?specials=1")) {
      epAttempts += 1;
      if (epAttempts === 1) {
        return {
          ok: false,
          status: 429,
          headers: new Headers({ "retry-after": "Mon, 21 Dec 2026 19:00:01 GMT" })
        };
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
      alternative_titles: {
        results: [
          { iso_3166_1: "US", title: "The Final Verdict" },
          { iso_3166_1: "CN", title: "Extra Unused 4th Title" }
        ]
      },
      first_air_date: "2026-12-18",
      origin_country: ["CN"],
      original_language: "zh",
      external_ids: {}
    },
    fetchImpl: mockFetch,
    nowFn: () => now,
    sleepImpl: async (ms) => { sleptMs += ms; },
    includeMeta: true
  });

  assert.ok(result);
  assert.equal(result.matchedBy, "name");
  assert.equal(result.showId, 9002);
  assert.equal(searchQueries.length, 3);
  assert.equal(epAttempts, 2);
  assert.equal(sleptMs, 1000);
  assert.equal(isTvMazeRescueBetter(result.videos, [{ season: 1, episode: 1 }]), true);
  resetTvMazeCircuitBreaker();
});

test("fetchTvMazeSeriesVideos rescues missing IMDb ID from TVMaze externals for playback compatibility", async () => {
  resetTvMazeCircuitBreaker();
  const mockFetch = async (url) => {
    if (url.includes("/search/shows?q=")) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            show: {
              id: 7771,
              name: "Fire",
              premiered: "2026-05-01",
              language: "Chinese",
              webChannel: { country: { code: "CN" } },
              externals: { imdb: "tt99887766" }
            }
          }
        ]
      };
    }
    if (url.includes("/shows/7771/episodes?specials=1")) {
      return {
        ok: true,
        status: 200,
        json: async () => [{ id: 1, season: 1, number: 1, type: "regular", name: "Ep 1", airdate: "2026-05-01" }]
      };
    }
    return { ok: false, status: 404 };
  };

  const res = await fetchTvMazeSeriesVideos({
    baseContentId: "tmdb:555111",
    details: { name: "Fire", original_name: "火", first_air_date: "2026-05-01", origin_country: ["CN"], original_language: "zh", external_ids: {} },
    fetchImpl: mockFetch,
    includeMeta: true
  });
  assert.ok(res);
  assert.equal(res.imdbId, "tt99887766");
  assert.equal(res.videos[0].id, "tt99887766:1:1");
  resetTvMazeCircuitBreaker();
});
