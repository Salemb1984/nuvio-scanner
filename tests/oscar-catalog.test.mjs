import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const OSCAR = "/catalog/movie/mov-oscar", LIMIT = 45;
// List 28 has 97 films and list 3679 has 100, of which 30 are in both: 167 films. Sizes as on TMDB.
const film = (id) => ({ id, title: "Film " + id, poster_path: "/poster.jpg", original_language: "en", release_date: `${1900 + (id * 37) % 120}-01-01`, vote_average: 5 + (id * 7) % 40 / 10, popularity: (id * 13) % 90, overview: "A long enough overview" });
const LISTS = { 28: Array.from({ length: 97 }, (_, i) => film(1000 + i)), 3679: Array.from({ length: 100 }, (_, i) => film(1067 + i)) };
const ALL_IDS = new Set([...LISTS[28], ...LISTS[3679]].map((f) => "tt" + f.id));

async function withOscars(fn) {
  const prev = { fetch: globalThis.fetch, caches: globalThis.caches }, store = new Map(), w = { calls: [], failPage: null, blocked: new Set() };
  let used = 0;
  globalThis.caches = { default: { async match(r) { used++; return store.get(r.url)?.clone(); }, async put(r, res) { used++; store.set(r.url, res.clone()); } } };
  globalThis.fetch = async (input) => {
    used++;
    const url = String(input); w.calls.push(url);
    const list = url.match(/\/list\/(\d+)\?.*[?&]page=(\d+)/);
    if (list) {
      if (w.failPage === `${list[1]}:${list[2]}`) return json({}, 404);
      const films = LISTS[list[1]], page = Number(list[2]);
      return json({ total_pages: Math.ceil(films.length / 20), items: films.slice((page - 1) * 20, page * 20) });
    }
    const id = Number(url.match(/\/movie\/(\d+)/)?.[1]);
    return json({ ...film(id), status: "Released", genres: [], external_ids: { imdb_id: "tt" + id }, release_dates: { results: [] }, origin_country: w.blocked.has(id) ? ["IN"] : ["US"] });
  };
  const env = { TMDB_API_KEY: "k", EARLY_KV: { async get(key) { return key.includes("awards") ? { oscarIds: [1], otherAwardIds: [2] } : null; }, async put() {} } };
  w.get = async (skip, sort = "") => {
    used = 0;
    const extra = [sort && `genre=${encodeURIComponent(sort)}`, skip && `skip=${skip}`].filter(Boolean).join("&"), pending = [];
    const res = await worker.fetch(new Request(`https://w.dev${OSCAR}${extra ? "/" + extra : ""}.json`), env, { waitUntil(p) { pending.push(p); } });
    const { metas } = await res.json();
    for (let i = 0; i < pending.length; i++) await pending[i];
    return { metas, used, headers: res.headers };
  };
  // Like Nuvio: `skip` is the number of titles received so far, until a page comes back empty.
  w.browse = async (sort) => {
    const seen = [];
    for (let page; !page || page.metas.length;) { page = await w.get(seen.length, sort); assert.ok(page.used <= LIMIT, `${page.used} calls`); seen.push(...page.metas); }
    return seen;
  };
  w.store = store;
  resetSnapshotStoreCache();
  try { await fn(w); } finally { globalThis.fetch = prev.fetch; globalThis.caches = prev.caches; resetSnapshotStoreCache(); }
}

test("every Oscar film appears exactly once across the pages, within the subrequest limit", async () => {
  await withOscars(async (w) => {
    w.blocked.add(1003); // removed after its details arrive, so its page is one film short
    const ids = (await w.browse()).map((m) => m.id);
    assert.equal(new Set(ids).size, ids.length, "no film is repeated");
    assert.deepEqual(new Set(ids), new Set([...ALL_IDS].filter((id) => id !== "tt1003")));
    assert.equal(w.calls.filter((u) => u.includes("/list/")).length, 10, "the lists are read once");
  });
});

test("a deep page opened first, with nothing saved, stays within the limit", async () => {
  await withOscars(async (w) => {
    const page = await w.get(60);
    assert.equal(page.metas.length, 20);
    assert.ok(page.used <= LIMIT, `${page.used} calls`);
  });
});

test("the chosen order covers the whole catalog, not each page alone", async () => {
  await withOscars(async (w) => {
    const years = (await w.browse("New Releases")).map((m) => Number(m.releaseInfo));
    assert.equal(years.length, ALL_IDS.size);
    assert.deepEqual(years, [...years].sort((a, b) => b - a));
    const ratings = (await w.browse("Top Rated")).map((m) => Number(m.imdbRating));
    assert.deepEqual(ratings, [...ratings].sort((a, b) => b - a));
  });
});

test("an incomplete list is not kept as the whole catalog", async () => {
  await withOscars(async (w) => {
    w.failPage = "3679:4";
    assert.equal((await w.get(0)).headers.get("X-Nuvio-Cache"), "PARTIAL");
    w.failPage = null;
    assert.equal((await w.browse()).length, ALL_IDS.size);
  });
});
