import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { SNAPSHOT_POINTER_KV_KEY, getSnapshotSlotKeys } from "../src/shared/poster-state.mjs";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";

const RealDate = Date;
const riyadhDay = (ms = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new RealDate(ms));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const DAY = 86400000, ID = 99901, TT = "tt1234567";
const HOME = "/catalog/series/tv-trending.json", TODAY = "/catalog/series/tv-today.json", META = `/meta/series/${TT}.json`;
const search = (q) => `/catalog/series/tv-search/search=${q}.json`;

function useClock(ms) {
  globalThis.Date = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [ms])); }
    static now() { return ms; }
  };
}

// One series, an A/B snapshot in KV and a TMDB whose newest episode the test moves forward.
async function withSeries(fn) {
  const prev = { fetch: globalThis.fetch, caches: globalThis.caches };
  const store = new Map(), kv = new Map();
  let now = RealDate.parse(`${riyadhDay(RealDate.now())}T09:00:00Z`);
  const w = {
    calls: [], kvPuts: 0, seasonDown: false, seasons: [{ season_number: 1, episode_count: 30 }],
    get now() { return now; },
    advance(ms) { now += ms; useClock(now); },
    air(season, episodes, day = riyadhDay(now)) { w.live = { season, episodes, day }; },
    publish(slot, generationId, { label, ep, season = 1, airDate = riyadhDay(now - DAY), color = label.startsWith("اليوم") ? "0284c7" : "ea580c", catalogs = ["tv-today", "tv-trending"] }) {
      const nowIso = new RealDate(now).toISOString(), keys = getSnapshotSlotKeys(slot), stateHash = `hash${ep}`;
      const row = { id: TT, type: "series", name: "Test Drama", posterPath: "/p.jpg", label, color, stateHash, isDynamic: color !== "ad1681" };
      kv.set(keys.prebuiltKey, { schema: 1, day: riyadhDay(now), generationId, generatedAt: nowIso, catalogs: Object.fromEntries(catalogs.map((c) => [`series:${c}`, [row]])) });
      kv.set(keys.posterStateKey, { schema: 1, generationId, verifiedAt: nowIso, updatedAt: nowIso, entries: { [ID]: { tmdbId: ID, season, lastVerifiedEp: ep, highestVerifiedEp: ep, rangeStart: ep, rangeEnd: ep, airDate, label, color, stateHash, verifiedAt: nowIso, updatedAt: nowIso } } });
      kv.set(SNAPSHOT_POINTER_KV_KEY, { schema: 1, activeSlot: slot, generationId, updatedAt: nowIso });
      resetSnapshotStoreCache();
    },
    async get(path) {
      const pending = [];
      const res = await worker.fetch(new Request("https://w.dev" + path), env, { waitUntil(p) { pending.push(p); } });
      const body = await res.json();
      await Promise.allSettled(pending);
      return { headers: res.headers, body, item: body.meta || body.metas?.[0] };
    },
    async label(path) { return (await w.get(path)).item?.description?.split(" • ")[0] ?? null; }
  };
  const env = { TMDB_API_KEY: "k", EARLY_KV: { async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; }, async put() { w.kvPuts++; } } };
  globalThis.caches = { default: {
    async match(req) {
      const hit = store.get(req.url);
      return hit && hit.until > now ? hit.res.clone() : undefined;
    },
    async put(req, res) {
      const maxAge = Number(res.headers.get("Cache-Control")?.match(/max-age=(\d+)/)?.[1] || 0);
      store.set(req.url, { res: res.clone(), until: now + maxAge * 1000 });
    }
  } };
  globalThis.fetch = async (input) => {
    const url = String(input);
    w.calls.push(url);
    if (/\/(search|trending|discover)\//.test(url)) return json({ results: [{ id: ID, name: "Test Drama", poster_path: "/p.jpg", original_language: "en", genre_ids: [18], vote_average: 8, first_air_date: "2025-01-01", overview: "overview text" }] });
    if (url.includes("/season/")) return w.seasonDown ? json({}, 503) : json({ season_number: w.live.season, episodes: w.live.episodes.map((n) => ({ episode_number: n, air_date: w.live.day })) });
    if (url.includes("/find/")) return json({ tv_results: [{ id: ID }] });
    if (url.includes(`/tv/${ID}`)) return json({
      id: ID, name: "Test Drama", status: "Returning Series", poster_path: "/p.jpg", original_language: "en", vote_average: 8, genres: [],
      first_air_date: "2025-01-01", last_air_date: w.live.day, external_ids: { imdb_id: TT }, seasons: w.seasons,
      last_episode_to_air: { season_number: w.live.season, episode_number: w.live.episodes.at(-1), air_date: w.live.day }
    });
    return json({}, 404);
  };
  useClock(now);
  resetSnapshotStoreCache();
  try { return await fn(w); } finally {
    globalThis.Date = RealDate;
    globalThis.fetch = prev.fetch;
    globalThis.caches = prev.caches;
    resetSnapshotStoreCache();
  }
}

test("home, search, details, home: every path shows the episode search discovered, with one poster", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    assert.equal(await w.label(HOME), "جديد ح18");
    const found = (await w.get(search("abc"))).item;
    assert.match(found.description, /^اليوم ح20/);
    const details = (await w.get(META)).item;
    assert.match(details.description, /^اليوم ح20/);
    const before = w.calls.length;
    const home = await w.get(HOME);
    assert.match(home.item.description, /^اليوم ح20/);
    assert.match((await w.get(TODAY)).item.description, /^اليوم ح20/);
    assert.equal(w.calls.length, before, "home must not call TMDB");
    assert.equal(home.item.poster, found.poster);
    assert.equal(home.item.poster, details.poster);
    assert.equal(w.kvPuts, 0);
    assert.equal(home.headers.get("X-Nuvio-Titles"), null);
  });
});

test("details discover an episode: cached home and cached search pages both catch up", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [18], riyadhDay(w.now - DAY));
    assert.equal(await w.label(HOME), "جديد ح18");
    assert.equal(await w.label(search("abc")), "جديد ح18");
    w.air(1, [20]);
    assert.equal(await w.label(META), "اليوم ح20");
    assert.equal(await w.label(HOME), "اليوم ح20");
    assert.equal(await w.label(search("abc")), "اليوم ح20");
  });
});

test("a page that already reflects the discovery is served from cache again", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    for (const path of [search("abc"), META, HOME]) {
      await w.get(path);
      assert.equal((await w.get(path)).headers.get("X-Nuvio-Cache"), "HIT", path);
    }
  });
});

test("the next publish takes over, and an older publish never rolls the episode back", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    await w.get(search("abc"));
    w.publish("b", "genB", { label: "جديد ح19", ep: 19 });
    assert.equal(await w.label(HOME), "اليوم ح20");
    w.publish("a", "genC", { label: "اليوم ح21", ep: 21, airDate: riyadhDay(w.now) });
    assert.equal(await w.label(HOME), "اليوم ح21");
    assert.equal(await w.label(search("abc")), "اليوم ح21");
  });
});

test("after Riyadh midnight the discovered 'today' badge becomes 'new' and leaves the Today row", async () => {
  await withSeries(async (w) => {
    w.advance(11 * 3600000); // 23:00 in Riyadh
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    assert.equal(await w.label(search("abc")), "اليوم ح20");
    w.advance(70 * 60000);
    assert.equal(await w.label(HOME), "جديد ح20");
    assert.equal((await w.get(TODAY)).body.metas.length, 0);
    assert.equal(await w.label(META), "جديد ح20");
  });
});

test("a new season beats a higher episode number of the previous season", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.seasons = [{ season_number: 1, episode_count: 18 }, { season_number: 2, episode_count: 10 }];
    w.air(2, [1], riyadhDay(w.now - DAY));
    const found = (await w.get(search("abc"))).item;
    assert.match(found.description, /^موسم جديد 2/);
    const home = (await w.get(HOME)).item;
    assert.match(home.description, /^موسم جديد 2/);
    assert.equal(home.poster, found.poster);
  });
});

test("a discovery expires after three hours", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    await w.get(search("abc"));
    w.advance(3 * 3600000 + 1000);
    w.publish("b", "genB", { label: "جديد ح18", ep: 18 });
    assert.equal(await w.label(HOME), "جديد ح18");
  });
});

test("incomplete season data and early-release badges never touch home", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    w.seasonDown = true;
    await w.get(search("abc"));
    await w.get(META);
    assert.equal(await w.label(HOME), "جديد ح18");
  });
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "مبكرة ح19", ep: 19, color: "f43f5e" });
    w.air(1, [20]);
    await w.get(search("abc"));
    assert.equal(await w.label(HOME), "مبكرة ح19");
  });
});

test("home asks the app to keep the first page five minutes at most", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "مستمر", ep: 18, color: "ad1681" });
    w.air(1, [18], riyadhDay(w.now - DAY));
    assert.ok((await w.get(HOME)).body.cacheMaxAge <= 300);
  });
});
