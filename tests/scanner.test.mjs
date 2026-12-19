import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateMovieStreams,
  evaluateSeriesEpisodeStreams,
  isCompleteStreamResponse,
  rotationPage,
  negativeDelayMs,
  loadSchedule,
  schedulePayload,
  shouldSkipNegative,
  dueBacklog
} from "../scanner.mjs";

test("evaluateMovieStreams requires 2 distinct valid digital streams and blocks CAM/TS", () => {
  const details = {
    title: "The Running Man",
    original_title: "The Running Man",
    release_date: "2026-11-20",
    original_language: "en"
  };
  const camOnly = [
    { url: "https://cdn.example/1.mkv", title: "The.Running.Man.2026.HDCAM.1080p.mkv", behaviorHints: { filename: "The.Running.Man.2026.HDCAM.1080p.mkv", videoSize: 2 * 1024 ** 3 } },
    { url: "https://cdn.example/2.mkv", title: "The.Running.Man.2026.HDTS.1080p.mkv", behaviorHints: { filename: "The.Running.Man.2026.HDTS.1080p.mkv", videoSize: 2.1 * 1024 ** 3 } }
  ];
  assert.equal(evaluateMovieStreams(camOnly, details, false, true).passed, false);

  const twoValidDigital = [
    { url: "https://cdn.example/a.mkv", infoHash: "aaa111", title: "The.Running.Man.2026.1080p.AMZN.WEB-DL.DDP5.1.H.264.mkv", behaviorHints: { filename: "The.Running.Man.2026.1080p.AMZN.WEB-DL.mkv", videoSize: 4.5 * 1024 ** 3 } },
    { url: "https://cdn.example/b.mkv", infoHash: "bbb222", title: "The.Running.Man.2026.2160p.WEB-DL.DV.HEVC.mkv", behaviorHints: { filename: "The.Running.Man.2026.2160p.WEB-DL.mkv", videoSize: 11.2 * 1024 ** 3 } }
  ];
  const res = evaluateMovieStreams(twoValidDigital, details, true, true);
  assert.equal(res.passed, true);
  assert.equal(res.distinctCount, 2);
  assert.equal(res.strongSource, true);
});

test("evaluateSeriesEpisodeStreams handles leading 'The' and prevents wrong-year spin-offs", () => {
  const details = {
    name: "The Pitt",
    original_name: "The Pitt",
    first_air_date: "2025-01-09",
    last_air_date: "2026-04-01",
    original_language: "en",
    origin_country: ["US"],
    genres: [{ id: 18 }],
    seasons: [{ season_number: 1, air_date: "2025-01-09", episode_count: 15 }]
  };
  const seasonData = {
    season_number: 1,
    air_date: "2025-01-09",
    episodes: [{ episode_number: 5, air_date: "2026-12-25" }]
  };

  const validStreams = [
    {
      url: "https://cdn.example/ep5.mkv",
      title: "Pitt.2025.S01E05.1080p.WEB-DL.DDP5.1.H264.mkv",
      behaviorHints: { filename: "Pitt.2025.S01E05.1080p.WEB-DL.mkv", videoSize: 1.4 * 1024 ** 3 }
    }
  ];
  assert.equal(evaluateSeriesEpisodeStreams(validStreams, details, 1, 5, seasonData).matched, true);

  const wrongYearStreams = [
    {
      url: "https://cdn.example/old.mkv",
      title: "The.Pitt.1999.S01E05.1080p.WEB-DL.mkv",
      behaviorHints: { filename: "The.Pitt.1999.S01E05.1080p.WEB-DL.mkv", videoSize: 1.4 * 1024 ** 3 }
    }
  ];
  const bad = evaluateSeriesEpisodeStreams(wrongYearStreams, details, 1, 5, seasonData);
  assert.equal(bad.matched, false);
  assert.equal(bad.reasons.YEAR, 1);
});

test("isCompleteStreamResponse flags transient error notices when no playable stream exists", () => {
  assert.equal(isCompleteStreamResponse({ streams: [] }), true);
  assert.equal(isCompleteStreamResponse({ streams: [{ title: "Still searching..." }] }), false);
  assert.equal(isCompleteStreamResponse({ error: "timeout", streams: [] }), false);
  assert.equal(isCompleteStreamResponse({ streams: [{ url: "https://cdn.example/v.mkv", title: "Movie.2026.1080p.WEB-DL.mkv" }] }), true);
});

test("smart schedule rotation, delays, and corrupted KV schedule rejection", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(rotationPage), [2, 3, 4, 5, 6, 2]);
  assert.equal(negativeDelayMs("movie", 45, false), 12 * 3600000);
  assert.equal(negativeDelayMs("movie", 45, true), 30 * 60000);
  assert.equal(negativeDelayMs("series", 3), 30 * 60000);

  const now = Date.parse("2026-12-19T12:00:00Z");
  assert.throws(() => loadSchedule({ schema: 99, entries: [] }, now));

  loadSchedule({
    schema: 1,
    entries: [
      ["movie:100", { fingerprint: "fp1", checkedAt: now - 1000, nextAt: now + 3 * 3600000, seenAt: now - 1000 }],
      ["movie:200", { fingerprint: "fp2", checkedAt: now - 4 * 3600000, nextAt: now - 1000, seenAt: now - 3600000 }]
    ]
  }, now);

  assert.equal(shouldSkipNegative("movie", "100", "fp1", now), true);
  assert.equal(shouldSkipNegative("movie", "100", "fp-changed", now), false);
  assert.deepEqual(dueBacklog("movie", new Set(["100"]), now), ["200"]);
  assert.equal(schedulePayload(now).entries.length, 2);
  loadSchedule(null, now);
});
