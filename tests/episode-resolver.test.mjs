import test from "node:test";
import assert from "node:assert/strict";
import {
  mergeTvMazeRescueVideos,
  buildSeasonDataFromVideos
} from "../src/shared/episode-resolver.mjs";

test("mergeTvMazeRescueVideos preserves existing TMDB episodes, enriches missing fields, and appends missing TVMaze episodes", () => {
  const current = [
    { id: "tt36634761:1:1", season: 1, episode: 1, title: "الحلقة 1", released: "2026-12-17T00:00:00.000Z", overview: "", thumbnail: "https://tmdb/1.jpg" },
    { id: "tt36634761:1:2", season: 1, episode: 2, title: "عنوان عربي محفوظ", released: "2026-12-17T00:00:00.000Z", overview: "وصف عربي", thumbnail: "https://tmdb/2.jpg" }
  ];
  const tvMaze = [
    { id: "tt36634761:1:1", season: 1, episode: 1, title: "Once in a Lifetime", released: "2026-12-17T08:00:00+00:00", overview: "English plot 1", thumbnail: "https://tvm/1.jpg" },
    { id: "tt36634761:1:2", season: 1, episode: 2, title: "Year's End", released: "2026-12-17T08:00:00+00:00", overview: "English plot 2", thumbnail: "https://tvm/2.jpg" },
    { id: "tt36634761:1:3", season: 1, episode: 3, title: "Only Goodness", released: "2026-12-17T08:00:00+00:00", overview: "English plot 3", thumbnail: "https://tvm/3.jpg" }
  ];

  const res = mergeTvMazeRescueVideos({
    currentVideos: current,
    tvMazeVideos: tvMaze,
    details: { status: "Returning Series", first_air_date: "2026-12-17" },
    todayStr: "2026-12-21",
    matchedBy: "imdb"
  });

  assert.equal(res.rescued, true);
  assert.equal(res.addedCount, 1);
  assert.equal(res.enrichedCount, 1);
  assert.equal(res.videos.length, 3);
  assert.equal(res.videos[0].title, "Once in a Lifetime");
  assert.equal(res.videos[0].overview, "English plot 1");
  assert.equal(res.videos[0].thumbnail, "https://tmdb/1.jpg");
  assert.equal(res.videos[1].title, "عنوان عربي محفوظ");
  assert.equal(res.videos[1].overview, "وصف عربي");
  assert.equal(res.videos[2].id, "tt36634761:1:3");
  assert.equal(res.videos[2].title, "Only Goodness");
});

test("mergeTvMazeRescueVideos rejects TVMaze list when overlapping episodes have severe air-date conflicts", () => {
  const current = [
    { id: "tt1:1:1", season: 1, episode: 1, title: "Ep 1", released: "2026-10-01T00:00:00.000Z" },
    { id: "tt1:1:2", season: 1, episode: 2, title: "Ep 2", released: "2026-10-08T00:00:00.000Z" }
  ];
  const wrongShow = [
    { id: "tt1:1:1", season: 1, episode: 1, title: "Wrong 1", released: "2019-03-01T00:00:00.000Z" },
    { id: "tt1:1:2", season: 1, episode: 2, title: "Wrong 2", released: "2019-03-08T00:00:00.000Z" },
    { id: "tt1:1:3", season: 1, episode: 3, title: "Wrong 3", released: "2019-03-15T00:00:00.000Z" }
  ];

  const res = mergeTvMazeRescueVideos({
    currentVideos: current,
    tvMazeVideos: wrongShow,
    details: { status: "Returning Series", first_air_date: "2026-10-01" },
    todayStr: "2026-12-21",
    matchedBy: "name"
  });
  assert.equal(res.rescued, false);
  assert.equal(res.reason, "date_alignment_conflict");
  assert.equal(res.videos.length, 2);
});

test("buildSeasonDataFromVideos converts rescued TVMaze videos to TMDB-compatible seasonData", () => {
  const videos = [
    { season: 0, episode: 1, title: "Special", released: "2026-12-01T00:00:00.000Z" },
    { season: 1, episode: 2, title: "Second", released: "2026-12-17T08:00:00+00:00" },
    { season: 1, episode: 1, title: "First", released: "2026-12-17T08:00:00+00:00" }
  ];
  const sd = buildSeasonDataFromVideos(videos, 1);
  assert.ok(sd);
  assert.equal(sd.season_number, 1);
  assert.equal(sd.episodes.length, 2);
  assert.equal(sd.episodes[0].episode_number, 1);
  assert.equal(sd.episodes[0].air_date, "2026-12-17");
  assert.equal(buildSeasonDataFromVideos(videos, 2), null);
});
