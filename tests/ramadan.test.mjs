import test from "node:test";
import assert from "node:assert/strict";
import { beganInRamadan, isRamadanGenre, ramadanListUrl, ramadanSeason, sortRamadanFirst } from "../src/shared/ramadan.mjs";
import { DAY, RealDate, riyadhDay, withSeries } from "./helpers/series-world.mjs";
import { json, runScan } from "./helpers/scan-run.mjs";

const LIST = "/catalog/series/tv-ramadan.json", KEY = "series:tv-ramadan";
const plus = (day, count) => new RealDate(RealDate.parse(day) + count * DAY).toISOString().slice(0, 10);

test("the days of Ramadan are those of the Umm al-Qura calendar", () => {
  const format = new Intl.DateTimeFormat("en-u-ca-islamic-umalqura-nu-latn", { timeZone: "UTC", month: "numeric" });
  const isRamadan = (day) => Number(format.format(RealDate.parse(day))) === 9;
  const starts = [];
  for (let day = "2025-02-25", previous = false; day < "2040-12-01"; day = plus(day, 1)) {
    const now = isRamadan(day);
    if (now && !previous) starts.push(day);
    previous = now;
  }
  assert.equal(starts.length, 17);
  for (const start of starts) {
    const { from, to } = ramadanSeason(start);
    assert.equal(from, plus(start, -2));
    assert.ok(isRamadan(to) && !isRamadan(plus(to, 1)), start);
  }
});

test("the last Ramadan is shown until ten days before the next one", () => {
  const old = { from: "2026-02-16", to: "2026-03-19" }, next = { from: "2027-02-06", to: "2027-03-08" };
  assert.deepEqual(ramadanSeason("2027-01-01"), old);
  assert.deepEqual(ramadanSeason("2027-01-28"), old);
  assert.deepEqual(ramadanSeason("2027-01-29"), next);
  assert.deepEqual(ramadanSeason("2027-12-31"), next);
});

test("a series belongs to Ramadan if it or one of its seasons began then", () => {
  const today = "2027-02-20", began = (details) => beganInRamadan(details, today);
  assert.ok(began({ first_air_date: "2027-02-08" }));
  assert.ok(began({ first_air_date: "2027-02-23" }), "the second half of the month");
  assert.ok(began({ first_air_date: "2025-03-01", seasons: [{ season_number: 1, air_date: "2025-03-01" }, { season_number: 3, air_date: "2027-02-08" }] }));
  assert.ok(!began({ first_air_date: "2026-11-20", seasons: [{ season_number: 1, air_date: "2026-11-20" }] }), "running since before");
  assert.ok(!began({ first_air_date: "2020-01-01", seasons: [{ season_number: 0, air_date: "2027-02-10" }] }), "specials");
  assert.ok(!began({ first_air_date: "2027-03-09" }), "Eid");
  assert.ok(!began({}));
  assert.ok(isRamadanGenre([35, 10764, 10766]) && isRamadanGenre(undefined) && !isRamadanGenre([18, 10767]) && !isRamadanGenre([10763]));
  const url = new URL(ramadanListUrl(today, "k", 2));
  assert.deepEqual(["with_original_language", "air_date.gte", "air_date.lte", "page"].map((name) => url.searchParams.get(name)), ["ar", "2027-02-06", "2027-03-08", "2"]);
  assert.deepEqual(sortRamadanFirst(["جديد ح4", "اليوم ح5", "منتهي", "الموسم كامل"], (label) => label), ["اليوم ح5", "الموسم كامل", "جديد ح4", "منتهي"]);
});

// A Ramadan day: 25 new series, one of which has an episode today, one that began long before, one talk show.
const NOW = RealDate.parse("2027-02-20T12:00:00Z");
const show = (id, extra = {}) => ({ id, name: "Show " + id, original_name: "مسلسل " + id, original_language: "ar", status: "Returning Series", poster_path: `/p${id}.jpg`, popularity: 1000 - (id % 1000), genre_ids: [18],
  first_air_date: "2027-02-08", last_air_date: "2027-02-19", last_episode_to_air: { season_number: 1, episode_number: 12, air_date: "2027-02-19" }, external_ids: {}, translations: { translations: [] }, genres: [], overview: "قصة عربية طويلة بما يكفي للعرض.",
  seasons: [{ season_number: 1, air_date: "2027-02-08", episode_count: 30 }], ...extra });
const shows = new Map([...Array.from({ length: 25 }, (_, i) => show(300001 + i)),
  show(300020, { last_air_date: "2027-02-20", last_episode_to_air: { season_number: 1, episode_number: 13, air_date: "2027-02-20" } }),
  show(300030, { first_air_date: "2026-11-01", seasons: [{ season_number: 1, air_date: "2026-11-01", episode_count: 90 }] }), show(300031, { genre_ids: [10767] })].map((s) => [s.id, s]));
const answer = (url) => {
  if (url.hostname !== "api.themoviedb.org") return null;
  const id = Number(url.pathname.match(/^\/3\/tv\/(\d+)/)?.[1]);
  if (shows.has(id) && url.pathname.includes("/season/")) return json({ season_number: 1, episodes: [{ episode_number: shows.get(id).last_episode_to_air.episode_number, air_date: shows.get(id).last_air_date }] });
  if (shows.has(id)) return json(shows.get(id));
  if (url.searchParams.get("with_original_language") !== "ar") return null;
  const all = [...shows.values()], page = Number(url.searchParams.get("page"));
  return json({ results: all.slice((page - 1) * 20, page * 20), total_pages: 2 });
};

test("the scanner publishes the whole Ramadan list: today's episodes first, then the most popular", async () => {
  const { snap, published } = await runScan({ now: NOW, intercept: answer });
  assert.ok(published);
  const rows = snap.prebuilt.catalogs[KEY];
  assert.equal(rows.length, 25);
  assert.deepEqual(rows.slice(0, 3).map((row) => [row.name, row.label]), [["مسلسل 300020", "اليوم ح13"], ["مسلسل 300001", "جديد ح12"], ["مسلسل 300002", "جديد ح12"]]);
  assert.ok(!rows.some((row) => ["tmdb:300030", "tmdb:300031"].includes(row.id)));
  const outage = await runScan({ now: NOW, intercept: (url) => (url.searchParams.get("with_original_language") === "ar" ? json({}, 503) : answer(url)) });
  assert.ok(outage.published && !outage.snap.prebuilt.catalogs[KEY]);
  assert.equal(outage.heartbeat.catalogsFailed, 1);
});

test("the server shows the published Ramadan list as a whole, and builds it without one", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18, catalogs: ["tv-ramadan"] });
    const page = async (path) => (await w.get(path)).body.metas.length;
    assert.equal(await page(LIST), 1);
    assert.equal(await page("/catalog/series/tv-ramadan/skip=1.json"), 0);
    assert.equal(w.calls.length, 0);
  });
  await withSeries(async (w) => {
    const real = globalThis.fetch, lists = [];
    globalThis.fetch = async (input) => { const url = new URL(input); if (url.pathname.includes("/discover/")) lists.push(url); return real(input); };
    const began = ramadanSeason(riyadhDay(w.now)).to;
    w.air(1, [20]);
    w.details = { original_language: "ar", first_air_date: began };
    assert.equal((await w.get(LIST)).body.metas.length, 1);
    assert.equal(lists[0].searchParams.get("with_original_language"), "ar");
    w.store.clear();
    w.details = { original_language: "ar", first_air_date: "2001-01-01" };
    assert.equal((await w.get(LIST)).body.metas.length, 0);
  });
});

test("the Ramadan catalog is in the manifest, without filters", async () => {
  await withSeries(async (w) => {
    const { catalogs } = (await w.get("/manifest.json")).body;
    assert.deepEqual(catalogs.find((c) => c.id === "tv-ramadan"), { type: "series", id: "tv-ramadan", name: "رمضان", extra: [{ name: "skip", isRequired: false }] });
  });
});
