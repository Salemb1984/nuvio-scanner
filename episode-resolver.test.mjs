import test from "node:test";
import assert from "node:assert/strict";
import {
  isDuplicateEpisodeByTitleAndDate,
  mergeSpecialEpisodes,
  mergeTvMazeRescueVideos,
  buildSeasonDataFromVideos,
  shouldScannerRescueSeasonWithTvMaze,
  mergeSeasonDataWithTvMaze,
  findActiveSeasonNeedingSupplement
} from "../src/shared/episode-resolver.mjs";

test("mergeSpecialEpisodes keeps distinct same-day specials while deduplicating by tvMazeId, title, or generic same-day match", () => {
  const currentSpecials = [
    { id: "tt123:0:1", season: 0, episode: 1, title: "Winter OVA", released: "2025-12-25T00:00:00.000Z", tvMazeId: 7001 },
    { id: "tt123:0:2", season: 0, episode: 2, title: "Recap Special", released: "2026-06-01T00:00:00.000Z" },
    { id: "tt123:0:3", season: 0, episode: 3, title: "Special 3", released: "2026-08-01T00:00:00.000Z" }
  ];
  const tvMazeSpecials = [
    { id: "tt123:0:1", season: 0, episode: 1, title: "Winter OVA (Alt)", released: "2025-12-26T00:00:00.000Z", tvMazeId: 7001, isSpecial: true },
    { id: "tt123:0:2", season: 0, episode: 2, title: "Behind the Scenes Documentary", released: "2026-06-01T00:00:00.000Z", tvMazeId: 7002, isSpecial: true },
    { id: "tt123:0:3", season: 0, episode: 3, title: "Summer Bonus Clip", released: "2026-08-01T00:00:00.000Z", tvMazeId: 7003, isSpecial: true },
    { id: "tt123:0:4", season: 0, episode: 4, title: "New Year Epilogue", released: "2026-12-31T00:00:00.000Z", tvMazeId: 7004, isSpecial: true }
  ];

  const { specials, addedSpecials } = mergeSpecialEpisodes(currentSpecials, tvMazeSpecials);
  // 7001 deduplicated by tvMazeId; 7003 deduplicated because existing ep 3 has generic title "Special 3" on same date;
  // 7002 ("Behind the Scenes Documentary") is distinct from "Recap Special" on same date -> KEPT!
  // 7004 ("New Year Epilogue") is new -> KEPT!
  assert.equal(addedSpecials, 2);
  assert.equal(specials.length, 5);
  assert.equal(specials[3].title, "Behind the Scenes Documentary");
  assert.equal(specials[3].id, "tt123:0:4");
  assert.equal(specials[4].title, "New Year Epilogue");
  assert.equal(specials[4].id, "tt123:0:5");
});

test("mergeTvMazeRescueVideos preserves existing TMDB episodes, avoids shifted-number duplicates, and merges specials", () => {
  const current = [
    { id: "tt36634761:0:1", season: 0, episode: 1, title: "Making Of", released: "2026-12-10T00:00:00.000Z" },
    { id: "tt36634761:1:1", season: 1, episode: 1, title: "الحلقة 1", released: "2026-12-17T00:00:00.000Z", overview: "", thumbnail: "https://tmdb/1.jpg" },
    { id: "tt36634761:1:2", season: 1, episode: 2, title: "Year's End", released: "2026-12-17T00:00:00.000Z", overview: "وصف عربي", thumbnail: "https://tmdb/2.jpg" }
  ];
  const tvMaze = [
    { id: "tt36634761:0:1", season: 0, episode: 1, title: "Cast Interview", released: "2026-12-10T00:00:00.000Z", isSpecial: true },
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

test("mergeSeasonDataWithTvMaze applies unified title+date deduplication so Scanner never scans shifted duplicates", () => {
  const cur = {
    season_number: 1,
    episodes: [
      { season_number: 1, episode_number: 1, air_date: "2026-12-10", name: "Opening Night" },
      { season_number: 1, episode_number: 2, air_date: "2026-12-17", name: "The Crossing" }
    ]
  };
  const tvMazeShifted = buildSeasonDataFromVideos(
    [
      { season: 1, episode: 1, title: "Opening Night", released: "2026-12-10T00:00:00.000Z" },
      { season: 1, episode: 3, title: "The Crossing", released: "2026-12-18T00:00:00.000Z" }, // shifted duplicate (±1d)
      { season: 1, episode: 4, title: "Final Act", released: "2026-12-24T00:00:00.000Z" }
    ],
    1
  );

  assert.equal(
    isDuplicateEpisodeByTitleAndDate(
      { episode_number: 3, air_date: "2026-12-18", name: "The Crossing" },
      cur.episodes
    ),
    true
  );

  const merged = mergeSeasonDataWithTvMaze(cur, tvMazeShifted, 1);
  assert.equal(merged.episodes.length, 3);
  assert.equal(merged.episodes.some((e) => e.episode_number === 3), false);
  assert.equal(merged.episodes[2].episode_number, 4);
  assert.equal(merged.episodes[2].name, "Final Act");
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

test("findActiveSeasonNeedingSupplement catches Family Matters S2 scheduled gap, Mehmed S4 staleness, and protects split-season anime", () => {
  // 1. Family Matters S2: S1 complete (6), S2 has only 2/8 in Cinemeta, S2E3 scheduled on Dec 25
  const fmVideos = [
    ...Array.from({ length: 6 }, (_, i) => ({ season: 1, episode: i + 1, released: "2024-12-01T00:00:00.000Z" })),
    { season: 2, episode: 1, released: "2026-12-18T00:00:00.000Z" },
    { season: 2, episode: 2, released: "2026-12-18T00:00:00.000Z" }
  ];
  const fmDetails = {
    status: "Returning Series",
    seasons: [{ season_number: 1, episode_count: 6 }, { season_number: 2, episode_count: 8 }],
    last_episode_to_air: { season_number: 2, episode_number: 2, air_date: "2026-12-18" },
    next_episode_to_air: { season_number: 2, episode_number: 3, air_date: "2026-12-25" }
  };
  const fmGap = findActiveSeasonNeedingSupplement(fmVideos, fmDetails, "2026-12-22");
  assert.ok(fmGap);
  assert.equal(fmGap.seasonNumber, 2);
  assert.equal(fmGap.needsTmdb, true);

  // 2. Mehmed S4: 4-season ongoing show stuck at S4E11 (14 days old, no future episode)
  const mehmedVideos = [
    ...Array.from({ length: 11 }, (_, i) => ({ season: 4, episode: i + 1, released: i === 10 ? "2026-12-08T00:00:00.000Z" : "2026-11-01T00:00:00.000Z" }))
  ];
  const mehmedDetails = {
    status: "Returning Series",
    seasons: [
      { season_number: 1, episode_count: 20 },
      { season_number: 2, episode_count: 30 },
      { season_number: 3, episode_count: 33 },
      { season_number: 4, episode_count: 11 }
    ],
    last_episode_to_air: { season_number: 4, episode_number: 11, air_date: "2026-12-08" },
    next_episode_to_air: null
  };
  const mehmedGap = findActiveSeasonNeedingSupplement(mehmedVideos, mehmedDetails, "2026-12-22");
  assert.ok(mehmedGap);
  assert.equal(mehmedGap.reason, "ongoing_stale_season");
  assert.equal(mehmedGap.needsTvMaze, true);
  assert.equal(
    shouldScannerRescueSeasonWithTvMaze(
      { episodes: [{ episode_number: 10, air_date: "2026-12-01" }, { episode_number: 11, air_date: "2026-12-08" }] },
      mehmedDetails,
      4,
      "2026-12-22"
    ),
    true
  );

  // 3. Split-season anime protection (Cinemeta S1+S2 vs TMDB flat S1=48): must NOT trigger needsTmdb
  const animeVideos = [
    ...Array.from({ length: 24 }, (_, i) => ({ season: 1, episode: i + 1, released: "2024-03-20T00:00:00.000Z" })),
    ...Array.from({ length: 24 }, (_, i) => ({ season: 2, episode: i + 1, released: "2025-07-04T00:00:00.000Z" }))
  ];
  const animeDetails = {
    status: "Returning Series",
    seasons: [{ season_number: 1, episode_count: 48 }],
    last_episode_to_air: { season_number: 1, episode_number: 48, air_date: "2025-07-04" }
  };
  const animeGap = findActiveSeasonNeedingSupplement(animeVideos, animeDetails, "2026-12-22");
  assert.equal(animeGap, null);
});
