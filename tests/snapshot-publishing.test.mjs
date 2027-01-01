import test from "node:test";
import assert from "node:assert/strict";
import { DAY, HOME, TT, riyadhDay, withSeries } from "./helpers/series-world.mjs";
import { formatArabicDayMonth, isComingDateDue } from "../src/shared/calendar.mjs";
import { kUnpack } from "../src/poster-engine.mjs";
import { isPrebuiltListFresh } from "../src/shared/kv-schema.mjs";
import { reconcileSeriesPosterState } from "../src/shared/poster-state.mjs";
import { CORE_LISTS, POINTER, SLOT_A, SLOT_B, json, publishedInA, runScan } from "./helpers/scan-run.mjs";

const NOW = Date.now();
const isRead = (init) => (init.method || "GET") === "GET";
const failReading = (keys, answer = () => json({}, 503)) => (url, init, key) => (keys.includes(key) && isRead(init) ? answer() : null);
// Written only from what the previous snapshot said.
const DERIVED = /episode_progress|poster_history|mass_drop/;

test("the first run, with no pointer yet, publishes the lists", async () => {
  const { published, snap, heartbeat, exitCode } = await runScan();
  assert.ok(published && snap.source === "active");
  assert.ok(Object.keys(snap.prebuilt.catalogs).length > 2);
  assert.deepEqual([heartbeat.publishHealthy, heartbeat.servingState, heartbeat.publishBlock, exitCode], [true, "healthy", null, 0]);
});

test("nothing is written over the snapshot when the pointer or the active slot cannot be read", async () => {
  const offline = () => { throw new TypeError("fetch failed"); };
  const cases = [
    ["pointer_unreadable", [POINTER]], ["pointer_unreadable", [POINTER], () => json({}, 429)], ["pointer_unreadable", [POINTER], () => json({}, 403)], ["pointer_unreadable", [POINTER], offline],
    ["slot_unreadable", [SLOT_A.prebuiltKey]], ["slot_unreadable", [SLOT_A.posterStateKey]]
  ];
  for (const [reason, keys, answer] of cases) {
    const { published, writes, snap, heartbeat, exitCode, warnings } = await runScan({ kv: publishedInA(NOW), intercept: failReading(keys, answer) });
    const name = `${reason} ${keys} ${answer}`;
    assert.ok(!published, name);
    assert.deepEqual(writes.filter((key) => [SLOT_A, SLOT_B].some((slot) => Object.values(slot).includes(key)) || DERIVED.test(key)), [], name);
    assert.deepEqual([snap.source, snap.generationId], ["active", "old"], name);
    assert.deepEqual([heartbeat.publishBlock, heartbeat.publishHealthy, heartbeat.servingState, exitCode], [reason, false, "unknown", 1], name);
    assert.ok(warnings.some((line) => line.startsWith("::warning::") && line.includes(reason)));
  }
});

test("a stored record that cannot be read in one run is not replaced by that run's own", async () => {
  const name = (key) => `${POINTER.split(":")[0]}:${key}:v1`, at = new Date(NOW - 3600000).toISOString();
  const records = {
    [name("episode_progress")]: { schema: 1, entries: { 7: { season: 2, highestVerifiedEp: 9, verifiedAt: at } } },
    [name("poster_history")]: { schema: 1, entries: { 7: [{ at, incoming: "جديد ح9", final: "جديد ح9", decision: "updated" }] } },
    [name("publish_health")]: { schema: 1, partialWriteFailures: 7, pointerWriteFailures: 3, consecutivePublishFailures: 0 }
  };
  const stored = () => new Map([...publishedInA(NOW), ...Object.entries(structuredClone(records))]);
  const healthy = await runScan({ kv: stored() });
  for (const key of Object.keys(records)) {
    assert.ok(healthy.writes.includes(key), `${key} is written in a healthy run`);
    const { kv, published } = await runScan({ kv: stored(), intercept: failReading([key]) });
    assert.ok(published, key);
    assert.deepEqual(kv.get(key), records[key]);
  }
});

test("a readable previous slot does not make the unread active one free to overwrite", async () => {
  const kv = publishedInA(NOW), at = new Date(NOW - 3600000).toISOString();
  kv.set(POINTER, { ...kv.get(POINTER), previousSlot: "b", previousGenerationId: "older" });
  kv.set(SLOT_B.prebuiltKey, { ...kv.get(SLOT_A.prebuiltKey), generationId: "older", generatedAt: at });
  kv.set(SLOT_B.posterStateKey, { ...kv.get(SLOT_A.posterStateKey), generationId: "older", updatedAt: at });
  const { published, snap } = await runScan({ kv, intercept: failReading([SLOT_A.prebuiltKey]) });
  assert.ok(!published);
  assert.equal(snap.generationId, "old");
});

test("a read outage followed by a half-finished write leaves the old pair readable", async () => {
  const unreadable = failReading([POINTER]);
  const { snap } = await runScan({ kv: publishedInA(NOW), intercept: (url, init, key) => unreadable(url, init, key) || (key === SLOT_A.posterStateKey && init.method === "PUT" ? json({}, 403) : null) });
  assert.ok(snap.consistent, snap.rollbackReason);
});

test("damaged or outdated documents never stop publishing", async () => {
  const cases = {
    "pointer is not JSON": [POINTER, "{oops"],
    "pointer has no slot": [POINTER, { schema: 1, activeSlot: "z" }],
    "pointer is too old": [POINTER, { schema: 1, activeSlot: "a", generationId: "old", updatedAt: "2020-01-01T00:00:00Z" }],
    "active slot is damaged": [SLOT_A.prebuiltKey, "{oops"]
  };
  for (const [name, [key, doc]] of Object.entries(cases)) {
    const { published, snap, heartbeat } = await runScan({ kv: publishedInA(NOW).set(key, doc) });
    assert.ok(published && snap.source === "active" && snap.generationId !== "old", name);
    assert.equal(heartbeat.publishHealthy, true, name);
  }
});

const isCoreList = (url) => url.hostname === "api.themoviedb.org" && /\/(trending|discover)\//.test(url.pathname);
const failLists = (matches) => (url) => (isCoreList(url) && matches(url) ? json({}, 403) : null);
const isTrendingMovies = (url) => url.pathname.endsWith("/trending/movie/week");
const isTodayList = (url) => url.pathname.endsWith("/discover/tv") && url.searchParams.get("air_date.gte") === url.searchParams.get("air_date.lte") && url.searchParams.has("air_date.gte");
const TRENDING = "movie:mov-trending", TODAY = "series:tv-today";
const namesIn = (snap, key) => snap.prebuilt.catalogs[key]?.map((row) => row.name);
const isNew = (snap) => snap.source === "active" && snap.generationId !== "old";

test("nothing is published when every core list fails", async () => {
  const offline = failLists(() => true);
  const withoutDetails = (url) => (/\/3\/(movie|tv)\/\d+$/.test(url.pathname) ? json({}, 403) : null);
  for (const intercept of [offline, withoutDetails]) {
    const { published, snap, heartbeat, exitCode } = await runScan({ kv: publishedInA(NOW), intercept });
    assert.ok(!published);
    assert.equal(snap.generationId, "old");
    assert.deepEqual([heartbeat.publishBlock, heartbeat.publishHealthy, heartbeat.catalogsFailed, exitCode], ["core_lists_failed", false, 9, 1]);
    assert.deepEqual([heartbeat.servingHealthy, heartbeat.servingState], [true, "healthy"], "the snapshot of half an hour ago is still served");
  }
  const first = await runScan({ intercept: offline });
  assert.ok(!first.published);
  assert.deepEqual([first.heartbeat.servingHealthy, first.heartbeat.servingState], [false, "unavailable"]);
});

test("nothing is published when no core list has a title, even if TMDB answered", async () => {
  const isList = (url) => url.hostname === "api.themoviedb.org" && /\/(trending|discover)\//.test(url.pathname);
  const cases = {
    "all empty": () => json({ results: [] }),
    "one failed, seven empty": (url) => (url.pathname.endsWith("/trending/tv/week") ? json({}, 403) : json({ results: [] }))
  };
  for (const [name, answer] of Object.entries(cases)) {
    const { published, snap, heartbeat, exitCode } = await runScan({ kv: publishedInA(NOW), intercept: (url) => (isList(url) ? answer(url) : null) });
    assert.ok(!published && snap.generationId === "old", name);
    assert.deepEqual([heartbeat.publishBlock, heartbeat.publishHealthy, exitCode], ["core_lists_empty", false, 1], name);
  }
});

test("one failed list of eight is taken from the previous snapshot, with the time it was fetched", async () => {
  const { published, snap, heartbeat, exitCode, warnings } = await runScan({ kv: publishedInA(NOW), intercept: failLists(isTrendingMovies) });
  assert.ok(published && isNew(snap));
  assert.deepEqual(namesIn(snap, TRENDING), ["Old"]);
  assert.notDeepEqual(namesIn(snap, "movie:mov-popular"), ["Old"]);
  const { catalogsFetchedAt, generatedAt } = snap.prebuilt;
  assert.equal(Date.parse(generatedAt) - Date.parse(catalogsFetchedAt[TRENDING]) >= 30 * 60000, true);
  assert.equal(catalogsFetchedAt["movie:mov-popular"], generatedAt);
  assert.deepEqual([heartbeat.catalogsFailed, heartbeat.catalogsCarried, heartbeat.publishHealthy, heartbeat.healthy], [1, 1, false, false]);
  assert.deepEqual([heartbeat.servingHealthy, heartbeat.servingState], [true, "degraded"]);
  assert.equal(exitCode, 0, "published, so the run itself passes, with a warning");
  assert.ok(warnings.some((line) => line.startsWith("::warning::") && line.includes(TRENDING)));
});

test("a list is carried for 90 minutes from its last fetch, however often it was published since", async () => {
  const fetched = (minutes) => ({ catalogsFetchedAt: { [TRENDING]: new Date(NOW - minutes * 60000).toISOString() } });
  for (const [minutes, isCarried] of [[80, true], [95, false]]) {
    const { published, snap, heartbeat } = await runScan({ kv: publishedInA(NOW, fetched(minutes)), intercept: failLists(isTrendingMovies) });
    assert.ok(published);
    assert.equal(TRENDING in snap.prebuilt.catalogs, isCarried, `${minutes} minutes`);
    assert.deepEqual([heartbeat.catalogsFailed, heartbeat.catalogsCarried, heartbeat.publishHealthy], [1, isCarried ? 1 : 0, false]);
  }
});

for (const [name, results] of [["empty", []], ["without a title that has a poster", [{ id: 100001, title: "Bare", name: "Bare", poster_path: null, original_language: "en", genre_ids: [18] }]]]) test(`a list that comes back ${name} counts as failed, except Today`, async () => {
  const empty = (isEmpty) => (url) => (isCoreList(url) && isEmpty(url) ? json({ results }) : null);
  const one = await runScan({ kv: publishedInA(NOW), intercept: empty(isTrendingMovies) });
  assert.deepEqual(namesIn(one.snap, TRENDING), ["Old"]);
  assert.deepEqual([one.heartbeat.catalogsFailed, one.heartbeat.catalogsCarried, one.heartbeat.servingState], [1, 1, "degraded"]);

  const most = await runScan({ kv: publishedInA(NOW), intercept: empty((url) => !isTrendingMovies(url)) });
  assert.ok(most.published && isNew(most.snap));
  assert.deepEqual(Object.keys(most.snap.prebuilt.catalogs).filter((key) => !key.endsWith("-early")).sort(), CORE_LISTS.filter((key) => key !== TODAY).sort());
  assert.deepEqual([most.heartbeat.catalogsFailed, most.heartbeat.catalogsCarried], [6, 6]);

  const today = await runScan({ kv: publishedInA(NOW), intercept: empty(isTodayList) });
  assert.ok(!(TODAY in today.snap.prebuilt.catalogs));
  assert.deepEqual([today.heartbeat.catalogsFailed, today.heartbeat.publishHealthy, today.heartbeat.servingState], [0, true, "healthy"]);
});

test("a list whose details mostly fail counts as failed", async () => {
  const ids = [300001, 300002, 300003];
  const listed = json.bind(null, { results: ids.map((id) => ({ id, title: "New " + id, poster_path: "/p.jpg", original_language: "en", genre_ids: [18] })) });
  for (const [broken, expected] of [[ids.slice(0, 2), ["Old"]], [ids.slice(0, 1), ["Film 300002", "Film 300003"]]]) {
    const { snap, heartbeat } = await runScan({ kv: publishedInA(NOW), intercept: (url) => {
      if (isTrendingMovies(url)) return listed();
      return broken.some((id) => url.pathname.endsWith("/movie/" + id)) ? json({}, 403) : null;
    } });
    assert.deepEqual(namesIn(snap, TRENDING), expected);
    assert.equal(heartbeat.catalogsFailed, expected[0] === "Old" ? 1 : 0);
  }
});

test("yesterday's Today list is not carried past midnight, and other lists lose yesterday's badges", async () => {
  const midnight = Date.parse(new Date(NOW + 3 * 3600000).toISOString().slice(0, 10) + "T21:00:00Z"); // in Riyadh
  const kv = (now) => {
    const map = publishedInA(now, { ageMs: 20 * 60000 }), rows = map.get(SLOT_A.prebuiltKey).catalogs["series:tv-trending"];
    Object.assign(rows[0], { label: "اليوم ح5", color: "0284c7" });
    rows.push({ ...rows[0], id: "tt-early", label: "حلقة 6 مبكرة", color: "f43f5e" });
    return map;
  };
  const intercept = failLists((url) => isTodayList(url) || url.pathname.endsWith("/trending/tv/week"));
  const before = await runScan({ kv: kv(midnight - 60000), now: midnight - 60000, intercept });
  assert.deepEqual(namesIn(before.snap, TODAY), ["Old"]);
  assert.deepEqual(before.snap.prebuilt.catalogs["series:tv-trending"].map((row) => row.label), ["اليوم ح5", undefined], "no lock confirms the early one any more");

  const after = await runScan({ kv: kv(midnight + 60000), now: midnight + 60000, intercept });
  assert.ok(after.published);
  assert.ok(!(TODAY in after.snap.prebuilt.catalogs));
  assert.deepEqual(after.snap.prebuilt.catalogs["series:tv-trending"].map((row) => row.label), ["جديد ح5", undefined]);
  assert.equal(after.heartbeat.catalogsFailed, 2);
  assert.equal(after.heartbeat.catalogsCarried, 1);
});

test("a snapshot from before the fetch times were kept is still served and carried", () => {
  const at = (minutes) => new Date(NOW - minutes * 60000).toISOString();
  assert.ok(isPrebuiltListFresh({ generatedAt: at(80) }, TRENDING, NOW));
  assert.ok(!isPrebuiltListFresh({ generatedAt: at(95) }, TRENDING, NOW));
  assert.ok(!isPrebuiltListFresh({ generatedAt: at(5), catalogsFetchedAt: { [TRENDING]: at(95) } }, TRENDING, NOW));
  assert.ok(isPrebuiltListFresh({ generatedAt: at(5), catalogsFetchedAt: { [TRENDING]: at(95) } }, TODAY, NOW));
});

test("the server builds a carried list itself once it is too old", async () => {
  await withSeries(async (w) => {
    w.air(1, [5]);
    const catalogsFetchedAt = { "series:tv-trending": new Date(w.now - 70 * 60000).toISOString() };
    w.publish("a", "g1", { label: "جديد ح5", ep: 5, catalogsFetchedAt });
    assert.equal((await w.get(HOME)).headers.get("X-Nuvio-Source"), "prebuilt-kv");
    w.advance(25 * 60000);
    assert.notEqual((await w.get(HOME)).headers.get("X-Nuvio-Source"), "prebuilt-kv");
  });
});

test("a poster asked for before Home does not take its badge from a list that Home no longer shows", async () => {
  const badge = (address) => decodeURIComponent(kUnpack(new URL(address).pathname)[3]);
  const direct = async (w) => badge((await w.image(`/poster?id=${TT}&type=series`, { "User-Agent": "Nuvio (iPhone; iOS 18)" })).headers.get("Content-Location"));
  for (const [ageMin, shown] of [[80, "جديد ح5"], [95, "جديد ح6"]]) for (const isPosterFirst of [true, false]) {
    await withSeries(async (w) => {
      w.air(1, [6], riyadhDay(w.now - DAY));
      const catalogsFetchedAt = { "series:tv-trending": new Date(w.now - ageMin * 60000).toISOString() };
      w.publish("a", "g1", { label: "جديد ح5", ep: 5, catalogs: ["tv-trending"], catalogsFetchedAt });
      const home = async () => badge((await w.get(HOME)).item.poster);
      const badges = isPosterFirst ? [await direct(w), await home()] : [await home(), await direct(w)];
      assert.deepEqual(badges, [shown, shown], `${ageMin} minutes, poster first: ${isPosterFirst}`);
    });
  }
});

test("a saved Home answer ends with its list, so Home and the poster change together", async () => {
  const badge = (address) => decodeURIComponent(kUnpack(new URL(address).pathname)[3]);
  await withSeries(async (w) => {
    w.air(1, [6], riyadhDay(w.now - DAY));
    w.publish("a", "g1", { label: "جديد ح5", ep: 5, catalogs: ["tv-trending"], catalogsFetchedAt: { "series:tv-trending": new Date(w.now - 89 * 60000).toISOString() } });
    const both = async () => {
      const home = await w.get(HOME);
      const poster = await w.image(`/poster?id=${TT}&type=series`, { "User-Agent": "Nuvio (iPhone; iOS 18)" });
      return { badges: [badge(home.item.poster), badge(poster.headers.get("Content-Location"))], maxAge: home.body.cacheMaxAge };
    };
    assert.deepEqual(await both(), { badges: ["جديد ح5", "جديد ح5"], maxAge: 60 });
    w.advance(61000);
    assert.deepEqual((await both()).badges, ["جديد ح6", "جديد ح6"]);
  });
});

test("a coming date is due on its own day only, with or without the year", () => {
  for (const label of ["قادم 31 ديسمبر", "قريباً 31 ديسمبر", "قريباً 31 ديسمبر 2026", "موسم 2 قريباً 31 ديسمبر"]) {
    assert.ok(isComingDateDue(label, "2026-12-31"), label);
    assert.ok(!isComingDateDue(label, "2026-12-30"), label);
  }
  assert.ok(isComingDateDue("قريباً 1 يناير 2027", "2027-01-01"), "written in the year before");
  for (const label of ["قريباً 31 ديسمبر 2027", "قريباً 1 ديسمبر", "قريباً", "مستمر", "", null, undefined]) assert.ok(!isComingDateDue(label, "2026-12-31"), String(label));
  assert.ok(!isComingDateDue("قريباً 11 يناير", "2027-01-01"));
});

test("a coming date is due after its day too, counted from the day it was written", () => {
  for (const label of ["قادم 28 ديسمبر", "قريباً 28 ديسمبر", "موسم 2 قريباً 28 ديسمبر", "قريباً 28 ديسمبر 2026"]) {
    assert.ok(!isComingDateDue(label, "2026-12-27", "2026-12-20"), label);
    for (const today of ["2026-12-28", "2026-12-30", "2027-01-02"]) assert.ok(isComingDateDue(label, today, "2026-12-26"), `${label} on ${today}`);
  }
  assert.ok(isComingDateDue("قادم 2 يناير", "2027-01-03", "2026-12-30") && !isComingDateDue("قادم 9 يناير", "2027-01-03", "2026-12-30"), "across the year");
  assert.ok(!isComingDateDue("قادم 28 ديسمبر", "2026-12-30", "2026-12-29") && !isComingDateDue("قادم 28 ديسمبر", "2026-12-30"), "written later, it is next year's");
  assert.ok(!isComingDateDue("سينما", "2026-12-30", "2026-12-01") && !isComingDateDue("قادم 28 ديسمبر", null));
});

test("a carried title loses its coming date on that day", async () => {
  const now = Date.parse("2026-12-29T21:01:00Z"), key = "series:tv-trending"; // 00:01 on 30 December in Riyadh
  const cases = [
    [["مستمر", "قادم 30 ديسمبر"], ["مستمر", undefined]], [["مستمر", "قادم 31 ديسمبر"], ["مستمر", "قادم 31 ديسمبر"]],
    [["موسم 2 قريباً 30 ديسمبر"], [undefined, undefined]], [["موسم 2 قريباً 31 ديسمبر"], ["موسم 2 قريباً 31 ديسمبر", undefined]]
  ];
  for (const [[label, secondaryLabel], shown] of cases) {
    const kv = publishedInA(now, { ageMs: 20 * 60000 });
    Object.assign(kv.get(SLOT_A.prebuiltKey).catalogs[key][0], { label, secondaryLabel, color: "ad1681" });
    const { snap, heartbeat } = await runScan({ kv, now, intercept: (url) => (url.pathname.endsWith("/trending/tv/week") ? json({}, 403) : null) });
    assert.equal(heartbeat.catalogsCarried, 1);
    const row = snap.prebuilt.catalogs[key][0];
    assert.deepEqual([row.label, row.secondaryLabel], shown);
  }
});

test("a coming date that passed while the series could not be read is not published", async () => {
  const now = Date.parse("2026-12-29T09:00:00Z"), id = 300011, at = "2026-12-27T15:00:00.000Z";
  const details = {
    id, name: "Late Show", status: "Returning Series", poster_path: "/p.jpg", original_language: "en", vote_average: 8, genres: [],
    first_air_date: "2025-01-01", last_air_date: "2026-12-01", external_ids: { imdb_id: "tt300011" }, seasons: [{ season_number: 1, episode_count: 10 }],
    last_episode_to_air: { season_number: 1, episode_number: 5, air_date: "2026-12-01" }, next_episode_to_air: { season_number: 1, episode_number: 6, air_date: "2027-01-05" }
  };
  const cases = [
    [["مستمر", "قادم 28 ديسمبر"], ["مستمر", undefined]], [["مستمر", "قادم 30 ديسمبر"], ["مستمر", "قادم 30 ديسمبر"]],
    [["موسم 2 قريباً 28 ديسمبر", null], [undefined, undefined]], [["موسم 2 قريباً 5 يناير", null], ["موسم 2 قريباً 5 يناير", undefined]]
  ];
  for (const [[label, secondaryLabel], shown] of cases) {
    const kv = publishedInA(now);
    kv.get(SLOT_A.posterStateKey).entries[id] = { tmdbId: id, season: 1, lastVerifiedEp: 5, highestVerifiedEp: 5, airDate: "2026-12-01", label, color: "ad1681", secondaryLabel, verifiedAt: at, updatedAt: at };
    const { snap } = await runScan({ kv, now, intercept: (url) => {
      if (url.pathname.endsWith("/trending/tv/week")) return json({ results: [details] });
      if (url.pathname.endsWith(`/tv/${id}`)) return json(details);
      return url.pathname.includes(`/tv/${id}/season/`) ? json({}, 503) : null;
    } });
    const row = snap.prebuilt.catalogs["series:tv-trending"].find((r) => r.id === "tt300011");
    assert.deepEqual([row.label ?? undefined, row.secondaryLabel], shown, label);
  }
});

test("a badge kept against an older season of the source loses a coming date that passed", () => {
  const at = "2026-12-27T15:00:00.000Z", nowMs = Date.parse("2026-12-29T09:00:00Z");
  const older = { tmdbId: 7, season: 1, label: "مستمر", color: "ad1681", airDate: "2026-06-01" };
  for (const [secondaryLabel, shown] of [["قادم 28 ديسمبر", null], ["قادم 30 ديسمبر", "قادم 30 ديسمبر"]]) {
    const prev = { tmdbId: 7, season: 2, lastVerifiedEp: 5, highestVerifiedEp: 5, highestVerifiedSeason: 2, airDate: "2026-12-01", label: "مستمر", color: "ad1681", secondaryLabel, verifiedAt: at };
    const { decision, entry } = reconcileSeriesPosterState(prev, older, { nowMs, todayStr: "2026-12-29", sourceState: "ok" });
    assert.deepEqual([decision, entry.season, entry.label, entry.secondaryLabel, entry.posterPresentation.secondaryLabel], ["preserved_season_regression", 2, "مستمر", shown, shown]);
  }
});

test("the server does not show a coming date that passed since the series was last verified", async () => {
  await withSeries(async (w) => {
    const list = "/catalog/series/tv-top.json";
    const day = (n) => riyadhDay(w.now + n * DAY), coming = (n) => `قادم ${formatArabicDayMonth(day(n))}`;
    w.air(1, [5], day(-20));
    w.details = { next_episode_to_air: { season_number: 1, episode_number: 6, air_date: day(5) } };
    w.row = { secondaryLabel: coming(-1) };
    const publish = (slot, generation) => w.publish(slot, generation, { label: "مستمر", ep: 5, airDate: day(-20), color: "ad1681", catalogs: ["tv-popular"], verifiedAt: w.now - 3 * DAY });
    publish("a", "g1");
    assert.ok((await w.get(list)).item.description.includes(coming(5)));
    publish("b", "g2");
    const { description } = (await w.get(list)).item;
    assert.ok(description.startsWith("مستمر") && !description.includes(coming(-1)), description);
  });
});

test("the server drops a coming date at midnight, before the next scan", async () => {
  // Home from the snapshot, and a list that the server builds itself from titles it saved before midnight.
  for (const catalogs of [["tv-trending"], ["tv-early"]]) for (const isPremiere of [false, true]) {
    await withSeries(async (w) => {
      w.advance(Date.parse(`${riyadhDay(w.now)}T20:58:00Z`) - w.now); // 23:58 in Riyadh
      const date = formatArabicDayMonth(riyadhDay(w.now + DAY));
      const label = isPremiere ? `موسم 2 قريباً ${date}` : "مستمر", secondaryLabel = isPremiere ? undefined : `قادم ${date}`;
      w.row = { secondaryLabel };
      w.air(1, [5], riyadhDay(w.now - 20 * DAY));
      w.details = { next_episode_to_air: { season_number: isPremiere ? 2 : 1, episode_number: isPremiere ? 1 : 6, air_date: riyadhDay(w.now + DAY) } };
      w.publish("a", "g1", { label, ep: 5, airDate: riyadhDay(w.now - 20 * DAY), color: isPremiere ? "4f46e5" : "ad1681", catalogs });
      const name = `${catalogs} ${label}`;
      const before = (await w.get(HOME)).item;
      assert.ok(before.description.startsWith([label, secondaryLabel].filter(Boolean).join(" • ")), `${name}: ${before.description}`);
      w.advance(4 * 60000);
      const { item: after } = await w.get(HOME);
      assert.ok(!after.description.includes(date), `${name}: ${after.description}`);
      assert.ok(!decodeURIComponent(kUnpack(new URL(after.poster).pathname)?.[3] || after.poster).includes(date), name);
    });
  }
});
