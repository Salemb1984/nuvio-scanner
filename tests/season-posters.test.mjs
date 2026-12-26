import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new Date());

async function getMeta(details) {
  const prev = { fetch: globalThis.fetch, caches: globalThis.caches };
  const calls = [];
  globalThis.caches = { default: { async match() {}, async put() {} } };
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    const season = url.match(/\/season\/(\d+)/);
    if (season) return json({ season_number: Number(season[1]), episodes: [{ episode_number: 1, air_date: today }] });
    return /\/tv\/77\?/.test(url) ? json(details) : json({}, 404);
  };
  resetSnapshotStoreCache();
  try {
    const res = await worker.fetch(new Request("https://w.dev/meta/series/tmdb:77.json"), { TMDB_API_KEY: "k", EARLY_KV: { async get() { return null; } } }, { waitUntil() {} });
    return { meta: (await res.json()).meta, calls };
  } finally {
    globalThis.fetch = prev.fetch;
    globalThis.caches = prev.caches;
    resetSnapshotStoreCache();
  }
}

const show = (extra = {}) => ({
  id: 77, name: "Show", status: "Returning Series", poster_path: "/series.jpg", original_language: "en", vote_average: 7, genres: [],
  first_air_date: "2024-01-01", last_air_date: today, external_ids: {},
  last_episode_to_air: { season_number: 2, episode_number: 1, air_date: today },
  seasons: [
    { season_number: 0, episode_count: 1, poster_path: null },
    { season_number: 1, episode_count: 1, poster_path: "/s1.jpg" },
    { season_number: 2, episode_count: 10, poster_path: null }
  ],
  ...extra
});

test("specials and seasons without a poster get the plain series poster, never the badged one", async () => {
  const { meta, calls } = await getMeta(show());
  assert.match(decodeURIComponent(meta.poster), /\/(art3|p11)\//, "the series poster keeps its badge");
  assert.deepEqual(meta.app_extras.seasonPosters, {
    0: "https://image.tmdb.org/t/p/w342/series.jpg",
    1: "https://image.tmdb.org/t/p/w342/s1.jpg",
    2: "https://image.tmdb.org/t/p/w342/series.jpg"
  });
  for (const season of new Set(meta.videos.map((v) => v.season))) assert.ok(meta.app_extras.seasonPosters[season], `season ${season}`);
  assert.equal(calls.filter((u) => /\/tv\/77\?/.test(u)).length, 1);
});

test("a series without any poster sends no empty season links", async () => {
  const { meta } = await getMeta(show({ poster_path: null }));
  assert.deepEqual(meta.app_extras.seasonPosters, { 1: "https://image.tmdb.org/t/p/w342/s1.jpg" });
});
