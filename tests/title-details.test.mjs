import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";
import { withSeries, META, HOME, TT, search, riyadhDay, DAY } from "./helpers/series-world.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const imdbLink = (meta) => meta.links.find((l) => l.category === "imdb").name;
const person = (id, name, character, profile_path = null) => ({ id, name, character, profile_path });

// A movie whose TMDB rating is 6.1. `cinemeta` answers the request for its IMDb document.
async function getMovie({ cinemeta = () => json({ meta: { imdbRating: "8.4" } }), details = {}, path = "/meta/movie/tt55.json" } = {}) {
  const prev = { fetch: globalThis.fetch, caches: globalThis.caches }, calls = [];
  let used = 0;
  globalThis.caches = { default: { async match() { used++; }, async put() { used++; } } };
  globalThis.fetch = async (input, init) => {
    used++;
    const url = String(input); calls.push(url);
    if (url.includes("cinemeta")) return cinemeta(init);
    if (url.includes("/find/")) return json({ movie_results: [{ id: 55 }] });
    return json({ id: 55, title: "Film", status: "Released", release_date: "2020-01-01", poster_path: "/p.jpg", original_language: "en", vote_average: 6.1, genres: [], external_ids: { imdb_id: "tt55" }, release_dates: { results: [] }, ...details });
  };
  resetSnapshotStoreCache();
  const awards = { oscarIds: [1], otherAwardIds: [2] }, pending = [], startedAt = Date.now();
  const env = { TMDB_API_KEY: "k", EARLY_KV: { async get(key) { return key.includes("awards") ? awards : null; }, async put() {} } };
  try {
    const res = await worker.fetch(new Request("https://w.dev" + path), env, { waitUntil(p) { pending.push(p); } });
    const { meta, cacheMaxAge } = await res.json(), ms = Date.now() - startedAt;
    await Promise.all(pending);
    return { meta, cacheMaxAge, headers: res.headers, calls, used, ms };
  } finally {
    globalThis.fetch = prev.fetch; globalThis.caches = prev.caches; resetSnapshotStoreCache();
  }
}

test("a movie page shows the IMDb rating from Cinemeta, for one extra request", async () => {
  for (const path of ["/meta/movie/tt55.json", "/meta/movie/tmdb:55.json"]) {
    const { meta, calls } = await getMovie({ path });
    assert.equal(meta.imdbRating, "8.4", path);
    assert.equal(imdbLink(meta), "8.4");
    assert.equal(calls.filter((u) => u.includes("cinemeta")).length, 1);
  }
});

test("without an IMDb rating the page is complete and never shows TMDB's rating in its place", async () => {
  const noRating = await getMovie({ cinemeta: () => json({ meta: { imdbRating: "" } }) });
  assert.equal(noRating.meta.imdbRating, undefined);
  assert.equal(noRating.cacheMaxAge, 3600);
  for (const cinemeta of [() => json({}, 503), () => { throw new Error("offline"); }]) {
    const page = await getMovie({ cinemeta });
    assert.equal(page.meta.name, "Film");
    assert.equal(page.meta.imdbRating, undefined);
    assert.equal(imdbLink(page.meta), "IMDb");
    assert.equal(page.headers.get("X-Nuvio-Degraded"), null);
    assert.equal(page.headers.get("X-Nuvio-Dynamic"), "0");
    assert.equal(page.cacheMaxAge, 600, "the rating is asked for again soon");
  }
});

test("a Cinemeta that never answers holds a movie page for a moment only", async () => {
  // Like fetch(), the request ends only when its signal aborts it.
  const keepAlive = setTimeout(() => {}, 5000);
  const page = await getMovie({ cinemeta: ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) });
  clearTimeout(keepAlive);
  assert.equal(page.meta.name, "Film");
  assert.ok(page.ms < 2000, `${page.ms} ms`);
});

const episodes = (count, day) => Array.from({ length: count }, (_, i) => ({ season: 1, episode: i + 1, name: "E", released: `${day}T00:00:00.000Z` }));

test("a series takes its episodes and IMDb rating from one Cinemeta request, and lists keep TMDB's rating", async () => {
  await withSeries(async (w) => {
    w.air(1, [18, 19]);
    w.cinemeta = { imdbRating: "9.1", videos: episodes(19, riyadhDay(w.now)) };
    const asked = () => w.calls.filter((u) => u.includes("cinemeta")).length;
    assert.equal((await w.get(META)).item.imdbRating, "9.1");
    assert.equal(asked(), 1);
    // The page is rebuilt while the episodes are still cached: the rating was saved with them.
    for (const key of [...w.store.keys()]) if (!key.includes("nuvio-edge-cache")) w.store.delete(key);
    const { item } = await w.get(META);
    assert.equal(item.imdbRating, "9.1");
    assert.equal(imdbLink(item), "9.1");
    assert.equal(asked(), 1);
    assert.equal((await w.get(search("test"))).item.imdbRating, "8.0");
  });
});

test("episodes saved without a rating do not hide it once Cinemeta answers", async () => {
  await withSeries(async (w) => {
    w.air(1, [18, 19]);
    w.cinemeta = "down";
    const first = await w.get(META);
    assert.equal(first.item.imdbRating, undefined);
    assert.equal(first.headers.get("X-Nuvio-Degraded"), null);
    w.cinemeta = { imdbRating: "9.1", videos: [] };
    w.advance(601_000);
    assert.equal((await w.get(META)).item.imdbRating, "9.1");
  });
});

test("cast photos, roles and the US certification reach a movie page", async () => {
  const { meta } = await getMovie({ details: {
    credits: { cast: [person(1, "Ann Lee", "Hero", "/ann.jpg"), person(2, "Bob Ray", "", null)] },
    release_dates: { results: [
      { iso_3166_1: "GB", release_dates: [{ type: 3, certification: "15" }] },
      { iso_3166_1: "US", release_dates: [{ type: 1, certification: "" }, { type: 5, certification: "NR" }, { type: 3, certification: "PG-13" }] }
    ] }
  } });
  assert.deepEqual(meta.app_extras, {
    cast: [{ name: "Ann Lee", character: "Hero", photo: "https://image.tmdb.org/t/p/w185/ann.jpg", tmdbId: 1 }, { name: "Bob Ray", tmdbId: 2 }],
    certification: "PG-13"
  });
  assert.deepEqual(meta.cast, ["Ann Lee", "Bob Ray"]);
  assert.deepEqual((await getMovie({ details: { release_dates: { results: [{ iso_3166_1: "GB", release_dates: [{ type: 3, certification: "15" }] }] } } })).meta.app_extras, {});
});

test("a series page names its creator, the length of an episode and its certification, and keeps its season posters", async () => {
  await withSeries(async (w) => {
    w.air(1, [18, 19]);
    w.details = {
      created_by: [{ id: 5, name: "Cara Fox", profile_path: "/cara.jpg" }, { id: 6, name: "Dan Oak", profile_path: null }],
      credits: { cast: [person(6, "Dan Oak", "The Boss", "/dan.jpg"), person(7, "Eve Sun", "Eve")] },
      episode_run_time: [], content_ratings: { results: [{ iso_3166_1: "DE", rating: "16" }, { iso_3166_1: "US", rating: "TV-MA" }] },
      last_episode_to_air: { season_number: 1, episode_number: 19, air_date: riyadhDay(w.now), runtime: 47 }
    };
    const { item } = await w.get(META);
    assert.deepEqual(item.app_extras.cast, [
      { name: "Cara Fox", character: "صانع المسلسل", photo: "https://image.tmdb.org/t/p/w185/cara.jpg", tmdbId: 5 },
      { name: "Dan Oak", character: "صانع المسلسل • The Boss", photo: "https://image.tmdb.org/t/p/w185/dan.jpg", tmdbId: 6 },
      { name: "Eve Sun", character: "Eve", tmdbId: 7 }
    ]);
    assert.deepEqual(item.director, []);
    assert.equal(item.app_extras.certification, "TV-MA");
    assert.equal(item.app_extras.seasonPosters[1], "https://image.tmdb.org/t/p/w342/poster123.jpg");
    assert.equal(item.runtime, "47 min");
    assert.ok(w.calls.some((u) => /append_to_response=[^&]*content_ratings/.test(u)));
  });
});

test("the episode length falls back to the next episode, and TMDB's own value comes first", async () => {
  await withSeries(async (w) => {
    w.air(1, [18, 19]);
    const next = { season_number: 1, episode_number: 20, air_date: riyadhDay(w.now + 7 * DAY), runtime: 52 };
    w.details = { next_episode_to_air: next };
    assert.equal((await w.get(META)).item.runtime, "52 min");
    w.store.clear();
    w.details = { next_episode_to_air: next, episode_run_time: [40] };
    assert.equal((await w.get(META)).item.runtime, "40 min");
  });
});

test("a new episode is logged once with its data center, a renewal is not, and /status counts it without a KV write", async () => {
  const lines = [], log = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await withSeries(async (w) => {
      const discovered = () => lines.filter((l) => l.includes("episode-discovered"));
      w.publish("a", "g1", { label: "جديد ح19", ep: 19 });
      w.air(1, [20]);
      await w.get(META);
      assert.deepEqual(discovered(), [`[Nuvio] episode-discovered colo=MRS id=${TT} S1E20`]);
      const status = async () => JSON.parse((await w.image("/status", { "X-Status-Key": "s" })).bytes);
      assert.equal((await status()).thisWorkerInstance.episodeLedgerSize, 1);
      w.advance(3700_000);
      await w.get(META); await w.get(HOME);
      assert.equal(discovered().length, 1);
      assert.equal(w.kvPuts, 0);
    });
  } finally { console.log = log; }
});

test("/status counts the posters that were redrawn in full and those that could not be drawn", async () => {
  await withSeries(async (w) => {
    w.air(1, [19]);
    const counters = async () => JSON.parse((await w.image("/status", { "X-Status-Key": "s" })).bytes).thisWorkerInstance;
    const before = await counters();
    const { POSTER_JPEG } = await import("./helpers/poster-jpeg.mjs");
    const { kFlatten, kLabel } = await import("../src/poster-engine.mjs");
    const label = kLabel("سينما"), hasShortPath = Boolean((await import("../src/poster-engine.mjs")).kRead(new Uint8Array(POSTER_JPEG), true).rest);
    kFlatten(new Uint8Array(POSTER_JPEG), label, "ea580c");
    assert.throws(() => kFlatten(new Uint8Array([255, 216, 255, 217]), label, "ea580c"));
    const after = await counters();
    assert.equal(after.jpegFullRedraw - before.jpegFullRedraw, hasShortPath ? 0 : 1);
    assert.equal(after.jpegDrawFailed - before.jpegDrawFailed, 1);
    assert.match(after.note, /نسخة الخادم/);
  });
});

test("a title page sends up to 15 actors with photos, while links and the standard cast stay at 6", async () => {
  const cast = Array.from({ length: 20 }, (_, i) => person(i + 1, "Actor " + (i + 1), "Role " + (i + 1), `/a${i + 1}.jpg`));
  const { meta } = await getMovie({ details: { credits: { cast } } });
  assert.equal(meta.app_extras.cast.length, 15);
  assert.equal(meta.app_extras.cast[14].photo, "https://image.tmdb.org/t/p/w185/a15.jpg");
  assert.equal(meta.cast.length, 6);
  assert.equal(meta.links.filter((l) => l.category === "Cast").length, 6);
});

test("directors come with a photo and an id, once each and under the same name as the standard field", async () => {
  const director = (id, name, profile_path) => ({ id, name, job: "Director", profile_path });
  const { meta } = await getMovie({ details: { credits: { cast: [], crew: [director(8, "Fay Hill", "/fay.jpg"), { id: 8, name: "Fay Hill", job: "Writer" }, director(8, "Fay Hill", "/fay.jpg"), director(9, "Gus Kay", null)] } } });
  assert.deepEqual(meta.app_extras.directors, [{ name: "Fay Hill", photo: "https://image.tmdb.org/t/p/w185/fay.jpg", tmdbId: 8 }, { name: "Gus Kay", tmdbId: 9 }]);
  assert.deepEqual(meta.director, ["Fay Hill", "Gus Kay"]);
});

test("country and language are sent in Arabic, and left out when TMDB has none", async () => {
  const both = (meta) => [meta.country, meta.language];
  assert.deepEqual(both((await getMovie({ details: { origin_country: ["US", "GB", "FR"], original_language: "en" } })).meta), ["الولايات المتحدة، المملكة المتحدة", "الإنجليزية"]);
  assert.deepEqual(both((await getMovie({ details: { origin_country: [], production_countries: [{ iso_3166_1: "JP" }], original_language: "ja" } })).meta), ["اليابان", "اليابانية"]);
  assert.deepEqual(both((await getMovie({ details: { original_language: "xx" } })).meta), [undefined, undefined]);
  assert.deepEqual(both((await getMovie({ details: { origin_country: ["not a code"], original_language: "cn" } })).meta), ["not a code", "الكَنْتُونية"]);
});
