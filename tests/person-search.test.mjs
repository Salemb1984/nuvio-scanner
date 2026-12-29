import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { buildPersonMeta, findPeople, selectWorks } from "../src/worker/person-search.mjs";
import { foldName, matchName, spellingVariants } from "../src/shared/search-text.mjs";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";

const LIMIT = 45;
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const person = (id, name, popularity, extra = {}) => ({ id, name, original_name: name, popularity, profile_path: `/p${id}.jpg`, known_for_department: "Acting", known_for: [], ...extra });

const HANKS = person(31, "Tom Hanks", 13), IMAM = person(13202, "عادل إمام", 2);
const credit = (media_type, id, extra = {}) => ({ media_type, id, title: `T${id}`, name: `T${id}`, poster_path: `/w${id}.jpg`, original_language: "en", genre_ids: [18], character: "Role", popularity: id % 97, vote_count: 10, episode_count: 10, release_date: "2010-01-01", first_air_date: "2010-01-01", ...extra });
const FILMS = Array.from({ length: 45 }, (_, i) => credit("movie", 1000 + i));
const SHOWS = Array.from({ length: 23 }, (_, i) => credit("tv", 2000 + i));

// Every answer of TMDB comes from this small world; `used` counts fetch and edge cache operations.
async function withPeople(fn, options = {}) {
  const prev = { fetch: globalThis.fetch, caches: globalThis.caches }, store = new Map(), w = { calls: [], store, failCredits: false, failSearch: false, kvPuts: 0 };
  let used = 0;
  globalThis.caches = { default: { async match(r) { used++; return store.get(r.url)?.clone(); }, async put(r, res) { used++; store.set(r.url, res.clone()); } } };
  globalThis.fetch = async (input) => {
    used++;
    const url = new URL(String(input.url || input)); w.calls.push(url.pathname + url.search);
    const path = url.pathname.replace("/3/", "");
    if (path === "search/person") return w.failSearch ? json({}, 500) : json({ results: (options.search || defaultSearch)(url.searchParams.get("query")) });
    if (/^person\/\d+\/combined_credits$/.test(path)) return w.failCredits ? json({}, 500) : json({ cast: [...FILMS, ...SHOWS], crew: [] });
    if (path === "person/31") return json({ ...HANKS, biography: "An actor.", also_known_as: ["توم هانکس"], translations: { translations: [{ iso_639_1: "ar", data: { name: "توم هانكس", biography: "ممثل أمريكي." } }] } });
    if (path.startsWith("person/")) return json({}, 404);
    if (url.hostname === "image.tmdb.org") return new Response("photo", { headers: { "Content-Type": "image/jpeg" } });
    const [, type, id] = path.match(/^(movie|tv)\/(\d+)/) || [];
    if (type) return json({ ...credit(type, Number(id)), status: type === "tv" ? "Ended" : "Released", genres: [], origin_country: ["US"], external_ids: { imdb_id: "tt" + id }, release_dates: { results: [] }, seasons: [] });
    return json({ results: [] });
  };
  const env = { TMDB_API_KEY: "k", EARLY_KV: { async get() { return null; }, async put() { w.kvPuts++; } } };
  w.get = async (path, headers = {}) => {
    used = 0;
    const pending = [], res = await worker.fetch(new Request(`https://w.dev${path}`, { headers }), env, { waitUntil(p) { pending.push(p); } });
    const body = res.headers.get("Content-Type")?.includes("json") ? await res.json() : await res.text();
    for (let i = 0; i < pending.length; i++) await pending[i];
    assert.ok(used <= LIMIT, `${used} calls for ${path}`);
    return { body, metas: body.metas, status: res.status, headers: res.headers, used };
  };
  w.list = (type, id, query, skip) => w.get(`/catalog/${type}/${id}/search=${encodeURIComponent(query)}${skip ? `&skip=${skip}` : ""}.json`);
  resetSnapshotStoreCache();
  try { await fn(w); } finally { globalThis.fetch = prev.fetch; globalThis.caches = prev.caches; resetSnapshotStoreCache(); }
}
const defaultSearch = (query) => (/tom|توم/.test(query) ? [{ ...HANKS, name: /توم/.test(query) ? "توم هانكس" : "Tom Hanks" }] : /matrix/.test(query) ? [person(9, "Matrix", 0.6)] : []);

test("the person lists are for search only and leave the existing search lists first", async () => {
  await withPeople(async (w) => {
    const { body: manifest } = await w.get("/manifest.json");
    assert.deepEqual(manifest.catalogs.slice(0, 5).map((c) => `${c.type}/${c.id}`), ["movie/mov-search", "series/tv-search", "person/people-search", "movie/mov-person-search", "series/tv-person-search"]);
    for (const c of manifest.catalogs.slice(0, 5)) assert.equal(c.extra.find((e) => e.name === "search").isRequired, true);
    const meta = manifest.resources.find((r) => r.name === "meta");
    assert.ok(meta.types.includes("person") && meta.idPrefixes.includes("person:") && manifest.idPrefixes.includes("person:"));
  });
});

test("a query matches whole words of a name, and the last word may be unfinished", () => {
  assert.equal(matchName("tom hanks", "Tom Hanks"), "whole");
  assert.equal(matchName("hanks tom", "Tom Hanks"), "words");
  assert.equal(matchName("tom han", "Tom Hanks"), "unfinished");
  assert.equal(matchName("to hanks", "Tom Hanks"), null);
  assert.equal(matchName("tom hanks jr", "Tom Hanks"), null);
  assert.equal(matchName("penelope cruz", "Penélope Cruz"), "whole");
});

test("Arabic spelling differences do not separate a name from itself", () => {
  for (const [a, b] of [["احمد حلمى", "أحمد حلمي"], ["إلهام الفضاله", "الهام الفضالة"], ["عُمَر الشّريف", "عمر الشريف"], ["عـــادل", "عادل"], ["عبد الحسين عبد الرضا", "عبدالحسين عبدالرضا"], ["آسر", "اسر"]]) {
    assert.equal(foldName(a), foldName(b), a);
  }
  assert.notEqual(foldName("عادل إمام"), foldName("عادل إمان"));
  assert.ok(spellingVariants("احمد حلمى").includes("أحمد حلمي"));
  assert.deepEqual(spellingVariants("tom hanks"), []);
});

test("a film title does not bring up an obscure namesake, and a famous single name does", async () => {
  const find = (query, results) => findPeople(query, { search: async () => ({ results }), loadNames: async () => null });
  assert.deepEqual(await find("matrix", [person(1, "Matrix", 0.6), person(2, "Matrix Lee", 2)]), []);
  assert.deepEqual(await find("oppenheimer", [person(3, "Alan Oppenheimer", 3.6)]), []);
  assert.deepEqual((await find("hanks", [HANKS])).map((p) => p.id), [31]);
  assert.deepEqual((await find("يسرا", [person(4, "يسرا", 1.5), person(5, "يسرا اللوزي", 2)])).map((p) => p.id), [4]);
  assert.deepEqual(await find("harry potter", [person(6, "Harry Potter", 0.1)]), []);
  assert.deepEqual(await find("tom hanks", [{ ...HANKS, profile_path: null }]), [], "a person without a photo has no card");
  assert.deepEqual(await find("to", [HANKS]), []);
});

test("a match by alias is confirmed from the person's own names", async () => {
  const loadNames = async () => ({ also_known_as: ["الزعيم عادل"], translations: { translations: [] } });
  const search = async () => ({ results: [IMAM] });
  assert.deepEqual((await findPeople("الزعيم عادل", { search, loadNames })).map((p) => p.id), [13202]);
  assert.deepEqual(await findPeople("فيلم آخر", { search, loadNames }), []);
});

test("another Arabic spelling is tried only when the first one finds nobody", async () => {
  const asked = [];
  const search = async (query) => { asked.push(query); return { results: query === "أحمد حلمي" ? [person(7, "أحمد حلمي", 2)] : [] }; };
  assert.deepEqual((await findPeople("احمد حلمى", { search, loadNames: async () => null })).map((p) => p.id), [7]);
  assert.ok(asked.length <= 6, `${asked.length} searches`);
  asked.length = 0;
  await findPeople("أحمد حلمي", { search, loadNames: async () => null });
  assert.equal(asked.length, 1);
});

test("works are listed once, the most popular first, without appearances as oneself", () => {
  const crew = (media_type, id, department, job, extra) => { const { character, ...rest } = credit(media_type, id, extra); return { ...rest, department, job }; };
  const works = selectWorks({
    cast: [
      credit("movie", 1, { popularity: 5 }), credit("movie", 2, { popularity: 9 }),
      credit("movie", 3, { character: "Self" }), credit("movie", 4, { character: "Hero (archive footage)" }), credit("movie", 5, { character: "", genre_ids: [99] }), credit("movie", 6, { poster_path: null }),
      credit("movie", 7, { character: "", popularity: 1 }),
      credit("tv", 10, { episode_count: 1, popularity: 90 }), credit("tv", 11, { popularity: 3 }),
      credit("tv", 12, { character: "Self - Guest" }), credit("tv", 13, { name: "The Oscars", genre_ids: [], character: "Woody (voice)" }), credit("tv", 14, { genre_ids: [], character: "", episode_count: 1 })
    ],
    crew: [
      crew("movie", 1, "Directing", "Director", { popularity: 5 }), crew("movie", 20, "Writing", "Screenplay", { popularity: 4 }), crew("movie", 21, "Production", "Producer"), crew("movie", 22, "Writing", "Characters"),
      crew("tv", 23, "Creator", "Creator", { popularity: 2, episode_count: undefined })
    ]
  }, () => false);
  assert.deepEqual(works.movie.map((x) => x.id), [2, 1, 20, 7]);
  assert.deepEqual(works.series.map((x) => x.id), [11, 23, 10], "a guest part comes after the main ones");
});

test("a search shows the person and all their works, each once, from one shared document", async () => {
  await withPeople(async (w) => {
    const people = await w.list("person", "people-search", "توم هانكس");
    assert.deepEqual(people.metas.map(({ id, type, name, poster }) => ({ id, type, name, poster })), [{ id: "person:31", type: "person", name: "توم هانكس", poster: "https://image.tmdb.org/t/p/w342/p31.jpg" }]);
    for (const [type, id, all] of [["movie", "mov-person-search", FILMS], ["series", "tv-person-search", SHOWS]]) {
      const seen = [];
      for (let page; !page || page.metas.length;) { page = await w.list(type, id, "توم هانكس", seen.length); seen.push(...page.metas.map((m) => m.id)); }
      assert.equal(new Set(seen).size, seen.length);
      assert.deepEqual(new Set(seen), new Set(all.map((c) => "tt" + c.id)));
    }
    assert.equal(w.calls.filter((u) => u.includes("search/person") || u.includes("combined_credits")).length, 2);
    assert.equal(w.kvPuts, 0);
  });
});

test("a query that names nobody gives empty rows and is remembered", async () => {
  await withPeople(async (w) => {
    for (const [type, id] of [["person", "people-search"], ["movie", "mov-person-search"], ["series", "tv-person-search"]]) {
      const page = await w.list(type, id, "Matrix");
      assert.equal(page.status, 200);
      assert.deepEqual(page.metas, []);
    }
    assert.equal(w.calls.filter((u) => u.includes("search/person")).length, 1);
  });
});

test("an unanswered search or an incomplete one is not remembered", async () => {
  await withPeople(async (w) => {
    w.failSearch = true;
    assert.equal((await w.list("person", "people-search", "tom hanks")).status, 503);
    w.failSearch = false; w.failCredits = true;
    assert.equal((await w.list("person", "people-search", "tom hanks")).metas.length, 1, "the person is still shown");
    assert.notEqual((await w.list("movie", "mov-person-search", "tom hanks")).metas.length, 20);
    w.failCredits = false;
    assert.equal((await w.list("movie", "mov-person-search", "tom hanks")).metas.length, 20);
  });
});

test("the person page carries the biography and a photo that opens their works, and nothing of a title", async () => {
  await withPeople(async (w) => {
    const { body: { meta }, status } = await w.get("/meta/person/person:31.json");
    assert.equal(status, 200);
    assert.deepEqual([meta.id, meta.type, meta.name], ["person:31", "person", "Tom Hanks"]);
    assert.match(meta.description, /توم هانكس.*ممثل أمريكي/);
    assert.deepEqual(meta.app_extras.cast, [{ name: "Tom Hanks", character: "تمثيل", photo: "https://image.tmdb.org/t/p/w185/p31.jpg", tmdbId: 31 }]);
    assert.ok(!("imdb_id" in meta) && !("videos" in meta));
    const before = w.calls.length;
    await w.get("/meta/person/person:31.json");
    assert.equal(w.calls.length, before, "the second visit asks TMDB for nothing");
    assert.equal((await w.get("/meta/person/person:abc.json")).body.meta, null);
  });
  assert.match(buildPersonMeta({ id: 1, name: "A", biography: "English." }).description, /English\./);
});

test("the custom poster address gives a person's photo without a badge, with an ETag", async () => {
  await withPeople(async (w) => {
    for (const type of ["person", "movie"]) for (const agent of ["okhttp/4", "Nuvio/1 CFNetwork Darwin"]) {
      const res = await w.get(`/poster?id=person:31&type=${type}`, { "User-Agent": agent });
      assert.equal(res.status, 200);
      assert.equal(res.body, "photo");
      assert.ok(res.headers.get("ETag"));
      assert.equal((await w.get(`/poster?id=person:31&type=${type}`, { "User-Agent": agent, "If-None-Match": res.headers.get("ETag") })).status, 304);
    }
    assert.ok(w.calls.includes("/t/p/w342/p31.jpg"));
    assert.equal((await w.get("/poster?id=person:404&type=person")).status, 404);
    assert.equal((await w.get("/poster?id=person:abc&type=person")).status, 400);
  });
});
