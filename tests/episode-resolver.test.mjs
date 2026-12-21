import test from "node:test";
import assert from "node:assert/strict";
import {
  mergeSpecialEpisodes,
  mergeTvMazeRescueVideos,
  buildSeasonDataFromVideos,
  shouldScannerRescueSeasonWithTvMaze,
  mergeSeasonDataWithTvMaze
} from "../src/shared/episode-resolver.mjs";

test("mergeSpecialEpisodes keeps TMDB specials intact, deduplicates overlaps, and appends new TVMaze specials safely", () => {
  const currentSpecials = [
    { id: "tt123:0:1", season: 0, episode: 1, title: "Winter OVA", released: "2025-12-25T00:00:00.000Z" },
    { id: "tt123:0:2", season: 0, episode: 2, title: "Recap Special", released: "2026-06-01T00:00:00.000Z" }
  ];
  const tvMazeSpecials = [
    { id: "tt123:0:1", season: 0, episode: 1, title: "Winter OVA", released: "2025-12-26T00:00:00.000Z", isSpecial: true },
    { id: "tt123:0:2", season: 0, episode: 2, title: "Different Title Same Date", released: "2026-06-02T00:00:00.000Z", isSpecial: true },
    { id: "tt123:0:3", season: 0, episode: 3, title: "New Year Epilogue", released: "2026-12-31T00:00:00.000Z", isSpecial: true }
  ];

  const { specials, addedSpecials } = mergeSpecialEpisodes(currentSpecials, tvMazeSpecials);
  assert.equal(addedSpecials, 1);
  assert.equal(specials.length, 3);
  assert.equal(specials[0].episode, 1);
  assert.equal(specials[0].title, "Winter OVA");
  assert.equal(specials[1].episode, 2);
  assert.equal(specials[1].title, "Recap Special");
  assert.equal(specials[2].id, "tt123:0:3");
  assert.equal(specials[2].episode, 3);
  assert.equal(specials[2].title, "New Year Epilogue");
});

test("mergeTvMazeRescueVideos preserves existing TMDB episodes, avoids shifted-number duplicates, and merges specials", () => {
  const current = [
    { id: "tt36634761:0:1", season: 0, episode: 1, title: "Making Of", released: "2026-12-10T00:00:00.000Z" },
    { id: "tt36634761:1:1", season: 1, episode: 1, title: "الحلقة 1", released: "2026-12-17T00:00:00.000Z", overview: "", thumbnail: "https://tmdb/1.jpg" },
    { id: "tt36634761:1:2", season: 1, episode: 2, title: "Year's End", released: "2026-12-17T00:00:00.000Z", overview: "وصف عربي", thumbnail: "https://tmdb/2.jpg" }
  ];
  const tvMaze = [
    { id: "tt36634761:0:1", season: 0, episode: 1, title: "Cast Interview", released: "2026-12-20T00:00:00.000Z", isSpecial: true },
    { id: "tt36634761:1:1", season: 1, episode: 1, title: "Once in a Lifetime", released: "2026-12-17T08:00:00+00:00", overview: "English plot 1", thumbnail: "https://tvm/1.jpg" },
    { id: "tt36634761:1:3", season: 1, episode: 3, title: "Year's End", released: "2026-12-17T08:00:00+00:00", overview: "Duplicate shifted", thumbnail: "https://tvm/dup.jpg" },
    { id: "tt36634761:1:4", season: 1, episode: 4, title: "Only Goodness", released: "2026-12-17T08:00:00+00:00", overview: "English plot 4", thumbnail: "https://tvm/4.jpg" }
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
  assert.equal(res.addedSpecials, 1);
  assert.equal(res.videos.filter((v) => v.season === 0).length, 2);
  assert.equal(res.videos.filter((v) => v.season === 1).length, 3);
  assert.equal(res.videos.find((v) => v.season === 1 && v.episode === 1).title, "Once in a Lifetime");
  assert.equal(res.videos.find((v) => v.season === 1 && v.episode === 4).title, "Only Goodness");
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

test("shouldScannerRescueSeasonWithTvMaze catches partial gaps (2/8, 3/12) without false triggers on healthy weekly shows", () => {
  assert.equal(
    shouldScannerRescueSeasonWithTvMaze(
      { episodes: [{ episode_number: 1, air_date: "2026-12-17" }, { episode_number: 2, air_date: "2026-12-17" }] },
      {
        status: "Returning Series",
        seasons: [{ season_number: 1, episode_count: 8 }],
        last_episode_to_air: { season_number: 1, episode_number: 8, air_date: "2026-12-17" }
      },
      1,
      "2026-12-21"
    ),
    true
  );

  assert.equal(
    shouldScannerRescueSeasonWithTvMaze(
      { episodes: [{ episode_number: 1, air_date: "2026-10-01" }, { episode_number: 2, air_date: "2026-10-08" }, { episode_number: 3, air_date: "2026-10-15" }] },
      {
        status: "Ended",
        seasons: [{ season_number: 1, episode_count: 12 }],
        last_episode_to_air: { season_number: 1, episode_number: 3, air_date: "2026-10-15" }
      },
      1,
      "2026-12-21"
    ),
    true
  );

  assert.equal(
    shouldScannerRescueSeasonWithTvMaze(
      { episodes: [{ episode_number: 1, air_date: "2026-12-12" }, { episode_number: 2, air_date: "2026-12-19" }] },
      {
        status: "Returning Series",
        seasons: [{ season_number: 1, episode_count: 10 }],
        last_episode_to_air: { season_number: 1, episode_number: 2, air_date: "2026-12-19" },
        next_episode_to_air: null
      },
      1,
      "2026-12-21"
    ),
    false
  );
});

test("mergeSeasonDataWithTvMaze merges missing episodes and rejects misaligned TVMaze season data", () => {
  const cur = {
    season_number: 1,
    episodes: [
      { season_number: 1, episode_number: 1, air_date: "2026-12-17", name: "Ep 1" },
      { season_number: 1, episode_number: 2, air_date: "2026-12-17", name: "Ep 2" }
    ]
  };
  const goodTvMaze = buildSeasonDataFromVideos(
    Array.from({ length: 8 }, (_, i) => ({
      season: 1,
      episode: i + 1,
      title: `TVM ${i + 1}`,
      released: "2026-12-17T08:00:00+00:00"
    })),
    1
  );
  const merged = mergeSeasonDataWithTvMaze(cur, goodTvMaze, 1);
  assert.equal(merged.episodes.length, 8);
  assert.equal(merged.episodes[0].name, "Ep 1");
  assert.equal(merged.episodes[7].name, "TVM 8");

  const wrongTvMaze = buildSeasonDataFromVideos(
    Array.from({ length: 8 }, (_, i) => ({
      season: 1,
      episode: i + 1,
      title: `Old ${i + 1}`,
      released: "2018-01-01T00:00:00.000Z"
    })),
    1
  );
  const rejected = mergeSeasonDataWithTvMaze(cur, wrongTvMaze, 1);
  assert.equal(rejected.episodes.length, 2);
});
