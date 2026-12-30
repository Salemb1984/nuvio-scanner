import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";
import { describeEpisodes, dropPastEpisode } from "../src/worker/title-details.mjs";
import { withSeries, META, HOME, TT, search, riyadhDay, DAY } from "./helpers/series-world.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const imdbLink = (meta) => meta.links.find((l) => l.category === "imdb").name;
const person = (id, name, character, profile_path = null) => ({ id, name, character, profile_path });

// A movie whose TMDB rating is 6.1. `cinemeta` answers the request for its IMDb document.
async function getMovie({ cinemeta = () => json({ meta: { imdbRating: "8.4" } }), details = {}, path = "/meta/movie/tt55.json", agent = "Nuvio/1 CFNetwork Darwin", store = null, down = false } = {}) {
  const prev = { fetch: globalThis.fetch, caches: globalThis.caches }, calls = [];
  let used = 0;
  globalThis.caches = { default: { async match(req) { used++; return store?.get(req.url)?.clone(); }, async put(req, res) { used++; store?.set(req.url, res.clone()); } } };
  globalThis.fetch = async (input, init) => {
    used++;
    const url = String(input); calls.push(url);
    if (down) return json({}, 503);
    if (url.includes("cinemeta")) return cinemeta(init);
    if (url.includes("/find/")) return json({ movie_results: [{ id: 55 }] });
    return json({ id: 55, title: "Film", status: "Released", release_date: "2020-01-01", poster_path: "/p.jpg", original_language: "en", vote_average: 6.1, genres: [], external_ids: { imdb_id: "tt55" }, release_dates: { results: [] }, ...details });
  };
  resetSnapshotStoreCache();
  const awards = { oscarIds: [1], otherAwardIds: [2] }, pending = [], startedAt = Date.now();
  const env = { TMDB_API_KEY: "k", EARLY_KV: { async get(key) { return key.includes("awards") ? awards : null; }, async put() {} } };
  try {
    const res = await worker.fetch(new Request("https://w.dev" + path, { headers: { "User-Agent": agent } }), env, { waitUntil(p) { pending.push(p); } });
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

test("a title page sends up to 30 actors with photos, while links and the standard cast stay at 6", async () => {
  const cast = Array.from({ length: 40 }, (_, i) => person(i + 1, "Actor " + (i + 1), "Role " + (i + 1), `/a${i + 1}.jpg`));
  const { meta } = await getMovie({ details: { credits: { cast } } });
  assert.equal(meta.app_extras.cast.length, 30);
  assert.equal(meta.app_extras.cast[29].photo, "https://image.tmdb.org/t/p/w185/a30.jpg");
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

const crew = (id, name, department, job, profile_path = null) => ({ id, name, department, job, profile_path });
const TV = "NuvioTV Android TV";
// The two apps ask for the same page: the second one is answered from the edge cache of the first.
async function getOnBoth(details, first = "tv") {
  const store = new Map(), pages = {};
  for (const app of first === "tv" ? ["tv", "mobile"] : ["mobile", "tv"]) pages[app] = await getMovie({ details, store, ...(app === "tv" ? { agent: TV } : {}) });
  assert.equal(pages[first === "tv" ? "mobile" : "tv"].headers.get("X-Nuvio-Cache"), "HIT");
  return { tv: pages.tv.meta, mobile: pages.mobile.meta };
}

test("one saved page gives each app its own form, whichever asks first", async () => {
  const details = { release_date: "2010-07-15", credits: {
    cast: [person(8, "Fay Hill", "Doctor", "/fay.jpg"), person(1, "Ann Lee", "Hero", "/ann.jpg")],
    crew: [crew(8, "Fay Hill", "Directing", "Director", "/fay.jpg"), crew(8, "Fay Hill", "Writing", "Writer", "/fay.jpg"), crew(9, "Gus Kay", "Writing", "Story", "/gus.jpg")]
  } };
  for (const first of ["tv", "mobile"]) {
    const { tv, mobile } = await getOnBoth(details, first);
    assert.equal(tv.releaseInfo, "2010");
    assert.equal(tv.released, "2010-07-15T00:00:00.000Z");
    assert.equal(mobile.releaseInfo, "2010-07-15");
    assert.deepEqual(tv.app_extras.cast.map((p) => [p.name, p.character]), [["Fay Hill", "Doctor"], ["Ann Lee", "Hero"]]);
    assert.deepEqual(mobile.app_extras.cast.map((p) => [p.name, p.character]), [["Fay Hill", "مخرج • كاتب • Doctor"], ["Gus Kay", "كاتب"], ["Ann Lee", "Hero"]]);
    assert.equal(mobile.app_extras.cast[1].photo, "https://image.tmdb.org/t/p/w185/gus.jpg");
    for (const meta of [tv, mobile]) {
      assert.deepEqual(meta.writer, ["Fay Hill", "Gus Kay"]);
      assert.deepEqual(meta.app_extras.writers, [{ name: "Fay Hill", photo: "https://image.tmdb.org/t/p/w185/fay.jpg", tmdbId: 8 }, { name: "Gus Kay", photo: "https://image.tmdb.org/t/p/w185/gus.jpg", tmdbId: 9 }]);
    }
  }
});

test("at most three writers, the script before the book, and nobody who only created the characters", async () => {
  const { meta } = await getMovie({ details: { credits: { cast: [], crew: [
    crew(1, "Novelist", "Writing", "Novel"), crew(2, "Comic Author", "Writing", "Characters"), crew(3, "Artist", "Writing", "Storyboard"),
    crew(4, "First", "Writing", "Screenplay"), crew(4, "First", "Writing", "Story"), crew(5, "Second", "Writing", "Writer"), crew(6, "Third", "Writing", "Story"), crew(7, "Editor", "Editing", "Editor")
  ] } } });
  assert.deepEqual(meta.writer, ["First", "Second", "Novelist"]);
  const none = (await getMovie({ details: { credits: { cast: [], crew: [] } } })).meta;
  assert.ok(!("writer" in none) && !("writers" in none.app_extras));
});

test("a series has its status, last air date and full first date, and a creator who writes appears once", async () => {
  await withSeries(async (w) => {
    w.air(1, [18, 19]);
    w.details = { status: "Ended", last_air_date: "2025-06-01", created_by: [{ id: 5, name: "Cara Fox" }], credits: { cast: [person(7, "Eve Sun", "Eve")], crew: [crew(5, "Cara Fox", "Writing", "Writer"), crew(6, "Dan Oak", "Writing", "Writer")] } };
    const { item } = await w.get(META);
    assert.deepEqual([item.status, item.lastAirDate, item.releaseInfo], ["Ended", "2025-06-01", "2025-01-01"]);
    assert.deepEqual(item.app_extras.cast.map((p) => [p.name, p.character]), [["Cara Fox", "صانع المسلسل"], ["Dan Oak", "كاتب"], ["Eve Sun", "Eve"]]);
    assert.deepEqual(item.app_extras.writers.map((p) => p.name), ["Dan Oak"]);
    const tv = JSON.parse((await w.image(META, { "User-Agent": TV })).bytes).meta;
    assert.equal(tv.releaseInfo, "2025");
    assert.deepEqual(tv.app_extras.cast.map((p) => p.name), ["Cara Fox", "Eve Sun"]);
    assert.equal((await w.get(search("test"))).item.releaseInfo, "2025", "lists keep the year");
    w.store.clear();
    w.details = { last_air_date: null, budget: 5e6 };
    const running = (await w.get(META)).item;
    assert.equal(running.status, "Returning Series");
    assert.ok(!("lastAirDate" in running));
    assert.doesNotMatch(running.description, /التكلفة/);
  });
});

test("up to ten trailers: official first, then trailers before teasers, then the latest", async () => {
  const video = (key, type, official, day, extra = {}) => ({ key, type, official, site: "YouTube", name: `Name ${key}`, published_at: `${day}T00:00:00.000Z`, ...extra });
  const results = [
    video("fan", "Trailer", false, "2026-01-01"), video("oldTeaser", "Teaser", true, "2020-01-01"), video("newTeaser", "Teaser", true, "2021-01-01"),
    video("oldTrailer", "Trailer", true, "2019-01-01"), video("newTrailer", "Trailer", true, "2020-06-01"), video("newTrailer", "Trailer", true, "2020-06-01"),
    video("clip", "Clip", true, "2022-01-01"), video("vimeo", "Trailer", true, "2022-01-01", { site: "Vimeo" })
  ];
  const { trailers } = (await getMovie({ details: { videos: { results } } })).meta;
  assert.deepEqual(trailers.map((t) => t.source), ["newTrailer", "oldTrailer", "newTeaser", "oldTeaser", "fan"]);
  assert.deepEqual(trailers[2], { source: "newTeaser", type: "Teaser", name: "Name newTeaser", official: true, publishedAt: "2021-01-01T00:00:00.000Z" });
  const many = Array.from({ length: 25 }, (_, i) => video("k" + i, "Trailer", true, "2020-01-01"));
  assert.equal((await getMovie({ details: { videos: { results: many } } })).meta.trailers.length, 10);
  assert.ok(!("trailers" in (await getMovie()).meta));
});

test("a movie's status follows the calendar that its badge uses", async () => {
  const day = (offset) => riyadhDay(Date.now() + offset * DAY);
  const releases = (...list) => ({ results: [{ iso_3166_1: "US", release_dates: list.map(([type, offset]) => ({ type, release_date: `${day(offset)}T00:00:00.000Z` })) }] });
  const cases = [
    ["لم يصدر بعد", { release_date: day(30), status: "Post Production" }],
    ["صدر رقميًا", { release_date: day(-60), release_dates: releases([3, -60], [4, -5]) }],
    ["في السينما", { release_date: day(-10), release_dates: releases([3, -10]) }],
    ["Released", { release_date: "1994-01-01", release_dates: releases([3, -11000]) }],
    ["Released", { release_date: "1994-01-01" }],
    ["In Production", { release_date: day(300), status: "In Production" }],
    ["Canceled", { release_date: "", status: "Canceled" }],
    ["Planned", { release_date: "", status: "Planned" }],
    ["في السينما", { release_date: day(-1), status: "In Production", release_dates: releases([3, -1]) }]
  ];
  for (const [expected, details] of cases) {
    const { meta } = await getMovie({ details });
    assert.equal(meta.status, expected, JSON.stringify(details));
    if (expected === "لم يصدر بعد") assert.match(meta.description, /^قريباً/);
    assert.notEqual(meta.releaseInfo, "");
  }
});

test("the budget and revenue of a movie are the last line of its description", async () => {
  const lastLine = async (budget, revenue) => (await getMovie({ details: { overview: "Story.", budget, revenue } })).meta.description.split("\n").slice(1).join("|");
  assert.equal(await lastLine(200e6, 1.2e9), "التكلفة: 200 مليون دولار • الإيرادات: 1.2 مليار دولار");
  assert.equal(await lastLine(0, 839030630), "الإيرادات: 839 مليون دولار");
  assert.equal(await lastLine(750000, 999.96e6), "التكلفة: 750,000 دولار • الإيرادات: 1 مليار دولار");
  assert.equal(await lastLine(28.34e6, 0), "التكلفة: 28.3 مليون دولار");
  assert.equal(await lastLine(25, 300), "");
  assert.equal(await lastLine(undefined, null), "");
});

test("a saved page shown after its day has passed drops the outdated badge and status, and keeps the budget", async () => {
  const store = new Map(), RealDate = Date, evening = RealDate.parse(`${riyadhDay()}T17:00:00Z`);
  let now = evening;
  globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [now])); } static now() { return now; } };
  try {
    const saved = (await getMovie({ store, details: { release_date: riyadhDay(evening + DAY), budget: 5e6 } })).meta;
    assert.equal(saved.status, "لم يصدر بعد");
    now = evening + DAY / 3; // the release day has come, and TMDB does not answer
    const { meta } = await getMovie({ store, down: true });
    assert.equal(meta.name, "Film");
    assert.ok(!("status" in meta));
    assert.equal(meta.description, "التكلفة: 5 مليون دولار");
  } finally { globalThis.Date = RealDate; }
});

const at = (iso) => `${iso}T00:00:00.000Z`;
const cinemetaVideos = (...list) => ({ name: "Test Drama", videos: list.map(([season, episode, released]) => ({ season, episode, name: `E${episode}`, released: at(released) })) });

test("a series ends with its next episode and its number of seasons and episodes, taken from its episode list", async () => {
  await withSeries(async (w) => {
    const day = (offset) => riyadhDay(w.now + offset * DAY);
    const dayMonth = (iso) => `${Number(iso.slice(8))} ${["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"][Number(iso.slice(5, 7)) - 1]}`;
    const weekday = (iso) => ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"][new Date(at(iso)).getUTCDay()];
    const year = day(5).slice(0, 4) === day(0).slice(0, 4) ? "" : ` ${day(5).slice(0, 4)}`;
    w.air(2, [4], day(-6));
    w.seasons = [{ season_number: 1, episode_count: 2 }, { season_number: 2, episode_count: 6 }];
    w.cinemeta = cinemetaVideos([0, 1, day(2)], [1, 1, day(-300)], [1, 2, day(-293)], [2, 1, day(-27)], [2, 2, day(-20)], [2, 3, day(-13)], [2, 4, day(-6)], [2, 5, day(0)], [2, 6, day(5)], [2, 7, day(12)]);
    const { item } = await w.get(META);
    assert.equal(item.description.split("\n").at(-1), `القادمة: الموسم 2 الحلقة 6، ${weekday(day(5))} ${dayMonth(day(5))}${year} • موسمان • صدرت 7 من 9 حلقات`);
    assert.ok(item.videos.some((v) => v.season === 2 && v.episode === 6), "the same number as in the list");
    assert.doesNotMatch((await w.get(search("test"))).item.description, /القادمة|موسمان/, "lists stay as they are");

  });
});

test("a saved page shown on a later day announces only an episode that is still ahead", async () => {
  for (const [offset, lastLine] of [[1, /^موسم واحد • حلقتان$/], [3, /^القادمة: الموسم 1 الحلقة 2، .* • موسم واحد • حلقتان$/]]) {
    await withSeries(async (w) => {
      const day = (n) => riyadhDay(w.now + n * DAY);
      w.air(1, [1], day(-6));
      w.seasons = [{ season_number: 1, episode_count: 2 }];
      w.cinemeta = cinemetaVideos([1, 1, day(-6)], [1, 2, day(offset)]);
      assert.match((await w.get(META)).item.description, /\nالقادمة: الموسم 1 الحلقة 2، /);
      w.advance(20 * 3600_000); w.down = true;
      const { item, headers } = await w.get(META);
      assert.equal(headers.get("X-Nuvio-Cache"), "STALE");
      assert.match(item.description.split("\n").at(-1), lastLine);
    });
  }
});

test("a finished series has no next episode, and missing seasons are not counted", async () => {
  await withSeries(async (w) => {
    w.air(1, [18, 19], riyadhDay(w.now - 400 * DAY));
    w.details = { status: "Ended", overview: "Story." };
    w.cinemeta = cinemetaVideos([1, 1, "2020-01-01"], [1, 2, "2020-01-08"]);
    w.seasons = [{ season_number: 1, episode_count: 2 }];
    assert.equal((await w.get(META)).item.description, "منتهي • Story.\nموسم واحد • حلقتان");
    w.store.clear();
    w.cinemeta = null;
    w.seasonDown = true;
    assert.doesNotMatch((await w.get(META)).item.description, /\n|القادمة|موسم واحد/);
  });
});

test("the next episode is not repeated when the badge announces it, and Arabic counts agree with their number", () => {
  const list = (seasons, each, released = at("2020-01-01")) => Array.from({ length: seasons * each }, (_, i) => ({ season: 1 + Math.floor(i / each), episode: 1 + (i % each), released }));
  const line = (videos, badge = "مستمر") => describeEpisodes(videos, badge, Date.parse("2027-01-01T09:00:00Z"));
  const premiere = [...list(1, 10), { season: 2, episode: 1, released: at("2027-01-07") }];
  assert.equal(line(premiere), "القادمة: الموسم 2 الحلقة 1، الخميس 7 يناير • موسمان • صدرت 10 من 11 حلقة");
  assert.equal(line(premiere, "موسم 2 قريباً 7 يناير"), "موسمان • صدرت 10 من 11 حلقة");
  assert.equal(line(premiere, "موسم 2 قريباً 8 يناير"), "القادمة: الموسم 2 الحلقة 1، الخميس 7 يناير • موسمان • صدرت 10 من 11 حلقة");
  assert.equal(line([{ season: 1, episode: 1, released: "2027-01-01T20:59:00Z" }]), "اليوم: الموسم 1 الحلقة 1 • موسم واحد • حلقة واحدة", "still today in Riyadh");
  assert.match(line([{ season: 1, episode: 1, released: "2027-01-01T21:00:00Z" }]), /، السبت 2 يناير • /);
  assert.equal(line([{ season: 1, episode: 1 }]), "موسم واحد • حلقة واحدة");
  assert.equal(line(list(3, 1)), "3 مواسم • 3 حلقات");
  assert.equal(line(list(11, 10)), "11 موسمًا • 110 حلقات");
  assert.equal(line(list(100, 1)), "100 موسم • 100 حلقة");
  assert.equal(line([{ season: 0, episode: 1, released: at("2027-02-01") }]), "");
  assert.equal(line(undefined), "");
});

const batch = (season, from, count, released) => Array.from({ length: count }, (_, i) => ({ season, episode: from + i, released: released && at(released) }));
const lineAt = (now, videos, badge = "مستمر") => describeEpisodes(videos, badge, Date.parse(now));

test("episodes that come out together are announced together", () => {
  const now = "2026-12-29T09:00:00Z", aired = batch(1, 1, 16, "2026-12-01");
  const next = (videos) => lineAt(now, [...aired, ...videos]).split(" • ")[0];
  assert.equal(lineAt(now, [...aired, ...batch(1, 17, 2, "2027-01-01")]),
    "القادمة: الموسم 1 الحلقتان 17 و18، الجمعة 1 يناير 2027 • موسم واحد • صدرت 16 من 18 حلقة");
  assert.equal(next(batch(1, 17, 4, "2026-12-31")), "القادمة: الموسم 1 الحلقات 17 إلى 20، الخميس 31 ديسمبر");
  assert.equal(next(batch(1, 17, 3, "2026-12-31")), "القادمة: الموسم 1 الحلقات 17 إلى 19، الخميس 31 ديسمبر");
  assert.equal(next([17, 19, 20].flatMap((n) => batch(1, n, 1, "2026-12-31"))), "القادمة: الموسم 1 الحلقات 17 و19 و20، الخميس 31 ديسمبر");
  assert.equal(next([...batch(1, 17, 1, "2026-12-31"), ...batch(1, 18, 1, "2027-01-07"), ...batch(2, 1, 1, "2026-12-31")]), "القادمة: الموسم 1 الحلقة 17، الخميس 31 ديسمبر");
  const wholeSeason = [...aired, ...batch(2, 1, 8, "2027-01-07")];
  assert.equal(lineAt(now, wholeSeason), "القادمة: الموسم 2 الحلقات 1 إلى 8، الخميس 7 يناير 2027 • موسمان • صدرت 16 من 24 حلقة");
  assert.equal(lineAt(now, wholeSeason, "موسم 2 قريباً 7 يناير"), "موسمان • صدرت 16 من 24 حلقة", "the badge announces the first of them");
});

test("the day and the year of an episode are those of Riyadh", () => {
  const show = (...hours) => [...batch(1, 1, 3, "2026-12-01"), ...hours.map((released, i) => ({ season: 1, episode: 4 + i, released }))];
  const next = (now, ...hours) => lineAt(now, show(...hours)).split(" • ")[0];
  const now = "2026-12-29T09:00:00Z";
  assert.equal(next(now, "2026-12-30T21:30:00Z", "2026-12-31T20:30:00Z"), "القادمة: الموسم 1 الحلقتان 4 و5، الخميس 31 ديسمبر", "one day in Riyadh, two in UTC");
  assert.equal(next(now, "2026-12-31T20:30:00Z", "2026-12-31T21:30:00Z"), "القادمة: الموسم 1 الحلقة 4، الخميس 31 ديسمبر", "one day in UTC, two in Riyadh");
  assert.equal(next(now, "2026-12-31T21:30:00Z"), "القادمة: الموسم 1 الحلقة 4، الجمعة 1 يناير 2027");
  assert.equal(next("2026-12-31T21:30:00Z", "2027-01-08T00:00:00Z"), "القادمة: الموسم 1 الحلقة 4، الجمعة 8 يناير", "2027 has begun in Riyadh");
});

test("a series that is still coming out says how many episodes are out", () => {
  const now = "2026-12-29T12:00:00Z", later = "2027-02-01";
  const count = (...videos) => lineAt(now, videos.flat()).split(" • ").at(-1);
  assert.equal(count(batch(1, 1, 1, "2026-12-01"), batch(1, 2, 9, later)), "صدرت حلقة واحدة من 10");
  assert.equal(count(batch(1, 1, 2, "2026-12-01"), batch(1, 3, 8, later)), "صدرت حلقتان من 10");
  assert.equal(count(batch(1, 1, 3, "2026-12-01"), batch(1, 4, 7, later)), "صدرت 3 من 10 حلقات");
  assert.equal(count(batch(1, 1, 1, "2026-12-01"), batch(1, 2, 1, later)), "صدرت حلقة واحدة من حلقتين");
  assert.equal(count(batch(1, 1, 10, "2026-12-01")), "10 حلقات", "all are out");
  assert.equal(count(batch(1, 1, 10, later)), "10 حلقات", "none is out");
  assert.equal(count(batch(0, 1, 5, "2026-12-01"), batch(1, 1, 3, "2026-12-01"), batch(1, 4, 7, later)), "صدرت 3 من 10 حلقات", "specials are not counted");
  const tonight = { season: 1, episode: 4, released: "2026-12-29T18:00:00Z" };
  assert.equal(count(batch(1, 1, 3, "2026-12-01"), tonight), "صدرت 3 من 4 حلقات", "today, but not yet");
  assert.equal(lineAt("2026-12-29T18:00:00Z", [...batch(1, 1, 3, "2026-12-01"), tonight]), "موسم واحد • 4 حلقات");
  assert.equal(count(batch(1, 1, 4), batch(1, 5, 1, "2026-12-01"), batch(1, 6, 5)), "صدرت 5 من 10 حلقات", "without a date: out if a later one is");
  assert.equal(count(batch(1, 5, 1, "2026-12-01"), batch(1, 6, 5), batch(1, 1, 4)), "صدرت 5 من 10 حلقات", "whatever the order of the list");
  assert.equal(count(batch(1, 1, 10)), "10 حلقات");
});

test("an episode of this evening is announced until its time comes", () => {
  const now = "2026-12-29T10:00:00Z"; // 1 pm in Riyadh
  const aired = batch(1, 1, 16, "2026-12-01"), later = batch(1, 18, 1, "2027-01-01");
  const tonight = (...numbers) => numbers.map((episode, i) => ({ season: 1, episode, released: `2026-12-29T${16 + i}:00:00Z` }));
  const full = "اليوم: الموسم 1 الحلقة 17 • القادمة: الموسم 1 الحلقة 18، الجمعة 1 يناير 2027 • موسم واحد • صدرت 16 من 18 حلقة";
  const show = [...aired, ...tonight(17), ...later];
  assert.equal(lineAt(now, show), full);
  assert.equal(lineAt(now, show, "اليوم"), full, "the badge names no episode");
  assert.equal(lineAt(now, show, "اليوم ح16"), full, "the badge names another one");
  for (const badge of ["اليوم ح17", "اليوم ح16-17"]) assert.equal(lineAt(now, show, badge), full.split(" • ").slice(1).join(" • "), badge);
  assert.equal(lineAt("2026-12-29T16:00:00Z", show), "القادمة: الموسم 1 الحلقة 18، الجمعة 1 يناير 2027 • موسم واحد • صدرت 17 من 18 حلقة", "it is out");
  assert.equal(lineAt(now, [...aired, ...tonight(17, 18)]), "اليوم: الموسم 1 الحلقتان 17 و18 • موسم واحد • صدرت 16 من 18 حلقة", "nothing follows");
  assert.equal(lineAt(now, [...aired, ...tonight(17, 18)], "اليوم ح17"), "اليوم: الموسم 1 الحلقتان 17 و18 • موسم واحد • صدرت 16 من 18 حلقة", "the badge names only one of them");
  assert.equal(lineAt("2026-12-28T21:30:00Z", [...aired, ...batch(1, 17, 1, "2026-12-29")]), "اليوم: الموسم 1 الحلقة 17 • موسم واحد • صدرت 16 من 17 حلقة", "past midnight in Riyadh, a source that gives only the day");
  assert.equal(lineAt("2026-12-29T20:30:00Z", [...aired, { season: 1, episode: 17, released: "2026-12-29T21:30:00Z" }]).split("،")[0], "القادمة: الموسم 1 الحلقة 17", "tomorrow in Riyadh");

  const reached = (text) => text.includes("1 يناير");
  assert.equal(dropPastEpisode(full, () => false), "القادمة: الموسم 1 الحلقة 18، الجمعة 1 يناير 2027 • موسم واحد • 18 حلقة");
  assert.equal(dropPastEpisode(full, reached), "موسم واحد • 18 حلقة");
  assert.equal(dropPastEpisode("اليوم: الموسم 1 الحلقتان 17 و18 • موسم واحد • صدرت 16 من 18 حلقة", () => false), "موسم واحد • 18 حلقة");
  assert.equal(dropPastEpisode("اليوم: بداية جديدة • حكاية", () => false), "اليوم: بداية جديدة • حكاية", "a line of the overview is left alone");
});

// Three episodes came out a month ago; the others come out after these delays.
async function withUpcoming(delays, fn, { ended = false } = {}) {
  await withSeries(async (w) => {
    w.air(1, [1, 2, 3], riyadhDay(w.now - 30 * DAY));
    w.seasons = [{ season_number: 1, episode_count: 3 + delays.length }];
    if (ended) w.details = { status: "Ended" };
    w.cinemeta = { imdbRating: "8.1", videos: [-30 * DAY, -30 * DAY, -30 * DAY, ...delays].map((delay, i) => ({ name: "Episode", season: 1, episode: i + 1, released: new Date(w.now + delay).toISOString() })) };
    await fn(w, async () => {
      const { headers, body, item } = await w.get(META);
      return { line: item.description.split("\n").at(-1), cache: headers.get("X-Nuvio-Cache"), maxAge: body.cacheMaxAge };
    });
  });
}

test("the number of episodes that are out follows their time, from the cache and during an outage", async () => {
  for (const isDown of [false, true]) await withUpcoming([60000, DAY], async (w, read) => {
    assert.match((await read()).line, /^اليوم: الموسم 1 الحلقة 4 • .*صدرت 3 من 5 حلقات$/);
    w.advance(isDown ? 3720000 : 120000);
    w.down = isDown;
    const after = await read();
    assert.equal(after.cache, isDown ? "STALE" : "MISS");
    assert.match(after.line, /^القادمة: الموسم 1 الحلقة 5، .* • موسم واحد • صدرت 4 من 5 حلقات$/);
  });
  await withUpcoming([60000, 2 * DAY], async (w, read) => {
    await read();
    w.advance(DAY / 2);
    w.down = true;
    assert.match((await read()).line, /^القادمة: الموسم 1 الحلقة 5، .* • موسم واحد • 5 حلقات$/, "a copy from another day keeps the total only");
  });
});

test("a series page is kept until its next episode, and no longer than the day", async () => {
  const maxAge = async (delays, { wait = 0, ...options } = {}) => {
    let found;
    await withUpcoming(delays, async (w, read) => { w.advance(wait); found = (await read()).maxAge; }, options);
    return found;
  };
  assert.equal(await maxAge([]), 900, "all are out");
  assert.equal(await maxAge([], { ended: true }), 86400);
  assert.equal(await maxAge([5 * 60000, DAY]), 300);
  assert.equal(await maxAge([10000, DAY]), 60, "never less than a minute");
  assert.equal(await maxAge([DAY]), 900, "the usual time is shorter");
  assert.equal(await maxAge([2 * DAY], { wait: DAY / 2 - 600000 }), 600, "ten minutes before midnight in Riyadh");
});

test("a page saved on an earlier day keeps neither a date that has come nor a count that has changed", async () => {
  const jan1 = (text) => ` ${text} `.includes(" 1 يناير ");
  assert.equal(dropPastEpisode("القادمة: الموسم 1 الحلقتان 17 و18، الجمعة 1 يناير 2027 • موسم واحد • صدرت 16 من 18 حلقة", jan1), "موسم واحد • 18 حلقة");
  assert.equal(dropPastEpisode("القادمة: الموسم 1 الحلقة 3، الجمعة 1 يناير • موسم واحد • صدرت حلقتان من 10", jan1), "موسم واحد • 10 حلقات");
  assert.equal(dropPastEpisode("القادمة: الموسم 1 الحلقة 2، الجمعة 1 يناير • موسم واحد • صدرت حلقة واحدة من حلقتين", jan1), "موسم واحد • حلقتان");
  assert.equal(dropPastEpisode("القادمة: الموسم 1 الحلقة 9، الجمعة 8 يناير • موسم واحد • صدرت 7 من 10 حلقات", jan1), "القادمة: الموسم 1 الحلقة 9، الجمعة 8 يناير • موسم واحد • 10 حلقات", "the episode of that evening may be out by now");
  assert.equal(dropPastEpisode("التكلفة: 5 مليون دولار", jan1), "التكلفة: 5 مليون دولار");
});

test("genres are in Arabic for the mobile app only, and an unknown one stays as it is", async () => {
  const { tv, mobile } = await getOnBoth({ genres: [{ id: 28, name: "Action" }, { id: 878, name: "Science Fiction" }, { id: 1, name: "Newgenre" }] });
  assert.deepEqual(tv.genres, ["Action", "Science Fiction", "Newgenre"]);
  assert.deepEqual(mobile.genres, ["أكشن", "خيال علمي", "Newgenre"]);
  assert.deepEqual(mobile.links, tv.links);
});

test("TV spots are left out of the trailers, unless there is nothing else", async () => {
  const spot = (key, name, type = "Trailer") => ({ key, name, type, official: true, site: "YouTube", published_at: at("2020-01-01") });
  const names = async (...results) => (await getMovie({ details: { videos: { results } } })).meta.trailers.map((t) => t.source);
  assert.deepEqual(await names(spot("a", "TV Spot #1"), spot("b", "Official Trailer"), spot("c", "IMAX® TV Spot", "Teaser"), spot("d", "Spotlight Trailer")), ["b", "d"]);
  assert.deepEqual(await names(spot("a", "TV Spot #1"), spot("c", "Final TV-Spot")), ["a", "c"]);
});
