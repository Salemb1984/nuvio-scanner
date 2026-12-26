import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { SNAPSHOT_POINTER_KV_KEY, getSnapshotSlotKeys } from "../src/shared/poster-state.mjs";
import { SERIES_LOCK_VER } from "../src/shared/constants.mjs";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";
import { riyadhDay, DAY } from "./helpers/series-world.mjs";

const LIMIT = 50, TARGET = 45;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const labelOf = (item) => item.description.split(" • ")[0];
const SERIES = "/catalog/series/tv-popular/skip=20.json", MOVIES = "/catalog/movie/mov-popular/skip=20.json";

// 20 cold titles and a runtime that, like Cloudflare, throws on the 51st fetch or cache call.
async function withLimit(options, fn) {
  const { tv = {}, movie = {}, entries = {}, locks = {}, appendSeasons = true, episodes = [3, 4, 5], episodeDay = null, englishName = null } = options;
  const prev = { fetch: globalThis.fetch, caches: globalThis.caches }, realNow = Date.now;
  const store = new Map(), aired = riyadhDay(Date.now() - DAY), nowIso = new Date().toISOString(), keys = getSnapshotSlotKeys("a");
  const kv = new Map(Object.entries({
    [keys.prebuiltKey]: { schema: 1, day: riyadhDay(), generationId: "g", generatedAt: nowIso, catalogs: {} },
    [keys.posterStateKey]: { schema: 1, generationId: "g", verifiedAt: nowIso, updatedAt: nowIso, entries },
    [SNAPSHOT_POINTER_KV_KEY]: { schema: 1, activeSlot: "a", generationId: "g", updatedAt: nowIso },
    "v-lock-kv-v1:awards:tmdb-v1": { oscarIds: [1], otherAwardIds: [2] }, ...locks
  }));
  let used = 0, refused = 0, offset = 0;
  const spend = () => { if (++used > LIMIT) { refused++; throw new Error("Too many subrequests."); } };
  const season = (n) => ({ season_number: n, episodes: episodes.map((e) => ({ episode_number: e, air_date: episodeDay || aired })) });
  const calls = [];
  globalThis.caches = { default: {
    async match(req) { spend(); const hit = store.get(req.url); return hit && hit.until > Date.now() ? hit.res.clone() : undefined; },
    async put(req, res) { spend(); store.set(req.url, { res: res.clone(), until: Date.now() + 1000 * Number(res.headers.get("Cache-Control").match(/max-age=(\d+)/)[1]) }); }
  } };
  globalThis.fetch = async (input) => {
    spend();
    const url = String(input); calls.push(url);
    if (/\/(discover|trending|search)\//.test(url)) return json({ results: Array.from({ length: 20 }, (_, i) => ({ id: 1000 + i, name: tv.name || "Show", title: "Film", poster_path: "/poster.jpg", original_language: "en", genre_ids: [18], vote_average: 8, first_air_date: tv.first_air_date || "2020-01-01", release_date: "2020-01-01", overview: "x".repeat(40) })) });
    if (url.includes("cinemeta")) return englishName ? json({ meta: { name: englishName } }) : json({}, 404);
    const single = url.match(/\/tv\/\d+\/season\/(\d+)/);
    if (single) return json(season(Number(single[1])));
    const id = Number(url.match(/\/(?:tv|movie)\/(\d+)/)?.[1]);
    if (url.includes("/movie/")) return json({ id, title: "Film " + id, original_language: "en", poster_path: "/poster.jpg", release_date: "2020-01-01", status: "Released", genres: [], external_ids: { imdb_id: "tt" + id }, release_dates: { results: [] }, ...movie });
    const appended = Number(url.match(/,season\/(\d+)/)?.[1]);
    return json({ id, name: "Show " + id, status: "Returning Series", original_language: "en", poster_path: "/poster.jpg", genres: [], first_air_date: "2020-01-01", last_air_date: aired, external_ids: { imdb_id: "tt" + id }, last_episode_to_air: { season_number: 2, episode_number: 5, air_date: aired }, seasons: [{ season_number: 1, episode_count: 10 }, { season_number: 2, episode_count: 10 }], ...tv, ...(appended && appendSeasons ? { [`season/${appended}`]: season(appended) } : {}) });
  };
  const env = { TMDB_API_KEY: "k", EARLY_KV: {
    async get(key) { return structuredClone(kv.get(key) ?? null); }, async put() {},
    async list({ prefix }) { return { keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; }
  } };
  const get = async (path) => {
    used = refused = calls.length = 0;
    const background = [];
    const res = await worker.fetch(new Request("https://w.dev" + path), env, { waitUntil(p) { background.push(p); } });
    const { metas } = await res.json();
    for (let i = 0; i < background.length; i++) await background[i];
    return { metas, used, refused, calls: [...calls], headers: res.headers };
  };
  resetSnapshotStoreCache();
  try {
    return await fn(get, (ms) => { offset += ms; Date.now = () => realNow() + offset; });
  } finally {
    Date.now = realNow; globalThis.fetch = prev.fetch; globalThis.caches = prev.caches; resetSnapshotStoreCache();
  }
}
const assertComplete = (page, name) => {
  assert.equal(page.metas.length, 20, `${name}: titles`);
  assert.equal(page.refused, 0, `${name}: refused calls`);
  assert.ok(page.used <= TARGET, `${name}: ${page.used} calls`);
};
const anime = { original_language: "ja", origin_country: ["JP"], genres: [{ id: 16 }], seasons: [{ season_number: 1, episode_count: 30 }, { season_number: 2, episode_count: 30 }] };

test("a cold page of 20 active series, anime or movies is complete within the subrequest limit", async () => {
  await withLimit({}, async (get) => assertComplete(await get(SERIES), "series"));
  await withLimit({ tv: anime }, async (get) => assertComplete(await get(SERIES), "anime"));
  await withLimit({}, async (get) => assertComplete(await get(MOVIES), "movies"));
});

test("badges left over by the first visit are simpler but correct, and complete on the next one", async () => {
  await withLimit({}, async (get, advance) => {
    const first = await get(SERIES);
    const labels = first.metas.map(labelOf);
    assert.ok(labels.includes("جديد ح3-5"));
    assert.ok(labels.includes("جديد ح5"));
    assert.ok(labels.every((l) => l === "جديد ح3-5" || l === "جديد ح5"), labels.join(" | "));
    advance(61_000);
    const second = await get(SERIES);
    assertComplete(second, "second visit");
    assert.deepEqual(new Set(second.metas.map(labelOf)), new Set(["جديد ح3-5"]));
  });
});

test("a refresh asks for the details and the known season in one request", async () => {
  await withLimit({}, async (get, advance) => {
    await get(SERIES); advance(61_000); await get(SERIES); advance(3 * 3600_000);
    const refreshed = await get(SERIES);
    assertComplete(refreshed, "refresh");
    assert.deepEqual(new Set(refreshed.metas.map(labelOf)), new Set(["جديد ح3-5"]));
    assert.equal(refreshed.calls.filter((u) => /\/tv\/\d+\/season\//.test(u)).length, 0);
  });
  // TMDB leaving the season out only costs the separate lookup again.
  await withLimit({ appendSeasons: false }, async (get, advance) => {
    await get(SERIES); advance(61_000);
    const second = await get(SERIES);
    assertComplete(second, "season left out");
    assert.deepEqual(new Set(second.metas.map(labelOf)), new Set(["جديد ح3-5"]));
  });
});

test("an anime whose numbering was not checked shows no episode number, unless it is published", async () => {
  await withLimit({ tv: anime }, async (get) => {
    const labels = new Set((await get(SERIES)).metas.map(labelOf));
    assert.deepEqual(labels, new Set(["جديد ح3-5", "جديد"]));
  });
  const now = new Date().toISOString(), airDate = riyadhDay(Date.now() - DAY);
  const entries = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [1000 + i, { tmdbId: 1000 + i, season: 2, lastVerifiedEp: 5, highestVerifiedEp: 5, rangeStart: 3, rangeEnd: 5, airDate, label: "جديد ح3-5", color: "ea580c", stateHash: "aaaa1111", verifiedAt: now, updatedAt: now }]));
  await withLimit({ tv: anime, entries }, async (get) => {
    const page = await get(SERIES);
    assertComplete(page, "published anime");
    assert.deepEqual(new Set(page.metas.map(labelOf)), new Set(["جديد ح3-5"]));
  });
});

test("titles that need a name lookup come before badges, and all are listed on the next visit", async () => {
  await withLimit({ tv: { name: "드라마", original_language: "ko" }, englishName: "Korean Drama" }, async (get, advance) => {
    const first = await get(SERIES);
    assert.equal(first.refused, 0);
    assert.ok(first.used <= TARGET);
    assert.ok(first.metas.length >= 10, `${first.metas.length} titles`);
    advance(61_000);
    const second = await get(SERIES);
    assertComplete(second, "second visit");
    assert.ok(second.metas.every((m) => m.name === "Korean Drama"));
  });
});

test("the early catalog rebuilt from locks is complete within the limit", async () => {
  const airDate = riyadhDay(Date.now() + 3 * DAY), updatedAt = new Date().toISOString();
  const locks = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`v-lock-kv-v1:tv:${1000 + i}:s2:range`, {
    status: "active", label: "نسخة مبكرة", updatedAt, seriesLockVer: SERIES_LOCK_VER, imdbId: "tt" + (1000 + i), season: 2, confirmed: [{ episode: 6, airDate }]
  }]));
  await withLimit({ tv: anime, locks, episodes: [6], episodeDay: airDate }, async (get) => {
    const page = await get("/catalog/series/tv-early.json");
    assert.equal(page.metas.length, 15);
    assert.equal(page.refused, 0);
    assert.ok(page.used <= TARGET, `${page.used} calls`);
  });
});
