import test from "node:test";
import assert from "node:assert/strict";
import { describePage, readPageFacts } from "../src/worker/title-description.mjs";
import { comingDay } from "../src/shared/calendar.mjs";
import { withSeries, META, search, riyadhDay, DAY } from "./helpers/series-world.mjs";

const at = (iso) => `${iso}T00:00:00.000Z`;
const batch = (season, from, count, released) => Array.from({ length: count }, (_, i) => ({ season, episode: from + i, released: released && (released.includes("T") ? released : at(released)) }));
const NOW = "2026-12-31T09:00:00Z"; // Thursday noon in Riyadh
const seriesAt = (now, videos, label = "مستمر", page = {}) => describePage({ isMovie: false, label, sourceStatus: "Returning Series", overview: "Story.", ...page }, videos.flat(), Date.parse(now)).split("\n");
const series = (...args) => seriesAt(NOW, ...args);
const movie = (label, page = {}, now = NOW) => describePage({ isMovie: true, label, overview: "Story.", ...page }, [], Date.parse(now)).split("\n");

test("a series page: state and count, then the episode line, then the story", () => {
  const old = "2025-01-01";
  assert.deepEqual(series([batch(1, 1, 22, old), batch(2, 1, 22, old)], "منتهي", { sourceStatus: "Ended" }), ["منتهي • 44 حلقة", "Story."]);
  assert.deepEqual(series([batch(1, 1, 10, old)], "ملغى", { sourceStatus: "Canceled" }), ["ملغى • 10 حلقات", "Story."]);
  const three = [batch(1, 1, 5, old), batch(2, 1, 5, old), batch(3, 1, 6, old)];
  assert.deepEqual(series(three), ["مستمر • 16 حلقة", "Story."]);
  assert.deepEqual(series([...three, batch(4, 1, 1, "2027-01-10")], "موسم 4 قريباً 10 يناير"), ["مستمر • صدرت 16 من 17 حلقة", "القادمة: الموسم 4 الحلقة 1، الأحد 10 يناير", "Story."]);
  assert.deepEqual(series([batch(1, 1, 4, old), batch(1, 5, 1, "2026-12-30"), batch(1, 6, 1, "2027-01-07"), batch(1, 7, 2, "2027-01-14")], "جديد ح5", { season: 1 }),
    ["مستمر • صدرت 5 من 8 حلقات", "جديد: الحلقة 5 • القادمة: الخميس 7 يناير", "Story."]);
  assert.deepEqual(series([batch(1, 1, 8, old), batch(2, 1, 2, "2026-12-23"), batch(2, 3, 1, "2026-12-30"), batch(2, 4, 1, "2027-01-07"), batch(2, 5, 4)], "جديد ح3", { season: 2 }),
    ["مستمر • صدرت 11 من 16 حلقة", "جديد: الموسم 2 الحلقة 3 • القادمة: الخميس 7 يناير", "Story."]);
  assert.deepEqual(series([batch(1, 1, 8, old), batch(2, 1, 4, "2026-12-24"), batch(2, 5, 2, "2026-12-31")], "اليوم ح5-6", { season: 2 }),
    ["مستمر • 14 حلقة", "اليوم: الموسم 2 الحلقتان 5 و6", "Story."]);
  assert.deepEqual(series([batch(1, 1, 8, old), batch(2, 1, 8, "2026-12-29")], "موسم جديد 2"), ["مستمر • 16 حلقة", "جديد: الموسم 2 كامل", "Story."]);
  assert.deepEqual(series([batch(1, 1, 8, "2027-01-10")], "قريباً 10 يناير 2027"), ["قريباً • 8 حلقات", "القادمة: الحلقات 1 إلى 8، الأحد 10 يناير", "Story."]);
  assert.deepEqual(series([batch(1, 1, 1, "2027-01-10"), batch(1, 2, 7, "2027-01-17")], "قريباً 10 يناير 2027")[1], "القادمة: الحلقة 1، الأحد 10 يناير");
});

test("the episode line has the day of the badge: the one that the source gives", () => {
  // 21:00 UTC is midnight in Riyadh. The badge says "today" on the 31st, so the page may not say "Friday".
  const list = [batch(1, 1, 6, "2025-01-01"), batch(2, 1, 5, "2026-12-24T21:00:00.000Z"), batch(2, 6, 1, "2026-12-31T21:00:00.000Z")];
  assert.deepEqual(series(list, "اليوم ح6", { season: 2 }), ["مستمر • صدرت 11 من 12 حلقة", "اليوم: الموسم 2 الحلقة 6", "Story."]);
  assert.equal(series(list)[1], "اليوم: الموسم 2 الحلقة 6", "also when the badge does not name it");
  assert.equal(seriesAt("2026-12-30T21:30:00Z", list, "اليوم ح6", { season: 2 })[1], "اليوم: الموسم 2 الحلقة 6", "from midnight in Riyadh");
  assert.equal(seriesAt("2026-12-30T20:30:00Z", list)[1], "القادمة: الموسم 2 الحلقة 6، الخميس 31 ديسمبر");
  assert.deepEqual(seriesAt("2026-12-31T21:00:00Z", list, "جديد ح6", { season: 2 }), ["مستمر • 12 حلقة", "جديد: الموسم 2 الحلقة 6", "Story."]);
});

test("the next episode takes the date of the badge when the two sources differ", () => {
  const list = [batch(1, 1, 3, "2026-12-01"), batch(1, 4, 1, "2027-01-08")];
  assert.equal(series(list, "مستمر", { secondaryLabel: "قادم 7 يناير" })[1], "القادمة: الحلقة 4، الخميس 7 يناير");
  assert.equal(series(list, "مستمر", { secondaryLabel: "قادم 20 يناير" })[1], "القادمة: الأربعاء 20 يناير", "no number for a day that the list does not have");
  assert.deepEqual(series([], "موسم 2 قريباً 7 يناير"), ["مستمر", "القادمة: الموسم 2 الحلقة 1، الخميس 7 يناير", "Story."], "without the list");
  assert.deepEqual(series([], "جديد ح5", { season: 2 }), ["مستمر", "جديد: الموسم 2 الحلقة 5", "Story."]);
});

test("episodes that come out together are named together, and one that follows directly has no number", () => {
  const aired = batch(1, 1, 16, "2026-12-01");
  const next = (videos, ...badge) => series([aired, ...videos], ...badge)[1];
  assert.equal(next([batch(1, 17, 2, "2027-01-01")]), "القادمة: الحلقتان 17 و18، الجمعة 1 يناير");
  assert.equal(next([batch(1, 17, 4, "2027-01-01")]), "القادمة: الحلقات 17 إلى 20، الجمعة 1 يناير");
  assert.equal(next([17, 19, 20].map((n) => batch(1, n, 1, "2027-01-01"))), "القادمة: الحلقات 17 و19 و20، الجمعة 1 يناير");
  assert.equal(next([batch(1, 17, 2, "2027-01-01")], "جديد ح16", { season: 1 }), "جديد: الحلقة 16 • القادمة: الحلقتان 17 و18، الجمعة 1 يناير");
  assert.equal(next([batch(1, 18, 1, "2027-01-01")], "جديد ح16", { season: 1 }), "جديد: الحلقة 16 • القادمة: الحلقة 18، الجمعة 1 يناير");
  assert.equal(next([batch(2, 1, 1, "2027-01-01")], "جديد ح16", { season: 1 }), "جديد: الموسم 1 الحلقة 16 • القادمة: الموسم 2 الحلقة 1، الجمعة 1 يناير");
  assert.equal(next([batch(2, 1, 1, "2027-09-05")]), "القادمة: الموسم 2 الحلقة 1، الأحد 5 سبتمبر 2027", "the year of a far date");
  assert.equal(next([batch(1, 17, 1)]), "Story.", "without a date there is nothing to announce");
});

test("every other badge of a series in words", () => {
  const list = [batch(1, 1, 8, "2026-12-31")];
  assert.equal(series(list, "الموسم كامل", { season: 1 })[1], "اليوم: الموسم كامل");
  assert.equal(series(list, "اليوم")[1], "اليوم: الحلقات 1 إلى 8", "a badge without a number");
  assert.equal(series([batch(1, 1, 3, "2026-12-20"), batch(1, 4, 1, "2026-12-28")], "جديد")[1], "جديد: الحلقة 4");
  assert.equal(series([batch(1, 1, 5, "2025-01-01"), batch(2, 1, 1, "2026-12-28"), batch(2, 2, 1, "2027-01-04")], "موسم جديد 2")[1], "جديد: الموسم 2 الحلقة 1 • القادمة: الاثنين 4 يناير");
  // The words of a full season from its second day on, when the badge comes from the snapshot.
  const twoSeasons = [batch(1, 1, 8, "2025-01-01"), batch(2, 1, 8, "2026-12-30")];
  for (const label of ["موسم جديد 2", "موسم 2 جديد"]) assert.deepEqual(series(twoSeasons, label), ["مستمر • 16 حلقة", "جديد: الموسم 2 كامل", "Story."], label);
  assert.equal(series([batch(1, 1, 8, "2026-12-30")], "موسم 1 جديد")[1], "جديد: الموسم كامل");
  const early = [batch(1, 1, 5, "2026-12-20"), batch(1, 6, 1, "2027-01-04")];
  assert.equal(series(early, "حلقة 6 مبكرة", { season: 1 })[1], "نسخة مبكرة: الحلقة 6");
  assert.equal(series(early, "حلقات 6-8 مبكرة", { season: 1 })[1], "نسخة مبكرة: الحلقات 6 إلى 8");
  assert.equal(series(early, "ح6 و ح8 مبكرة", { season: 1 })[1], "نسخة مبكرة: الحلقتان 6 و8");
});

test("Arabic counts agree with their number, and only some episodes being out is said", () => {
  const count = (...videos) => series(videos)[0].replace(/^[^•]*• /, "");
  const past = "2026-12-01", later = "2027-02-01";
  assert.equal(count(batch(1, 1, 1, past)), "حلقة واحدة");
  assert.equal(count(batch(1, 1, 2, past)), "حلقتان");
  assert.equal(count(batch(1, 1, 100, past)), "100 حلقة");
  assert.equal(count(batch(1, 1, 110, past)), "110 حلقات");
  assert.equal(count(batch(1, 1, 1, past), batch(1, 2, 9, later)), "صدرت حلقة واحدة من 10");
  assert.equal(count(batch(1, 1, 2, past), batch(1, 3, 8, later)), "صدرت حلقتان من 10");
  assert.equal(count(batch(1, 1, 1, past), batch(1, 2, 1, later)), "صدرت حلقة واحدة من حلقتين");
  assert.equal(count(batch(1, 1, 10, later)), "10 حلقات", "none is out");
  assert.equal(count(batch(0, 1, 5, past), batch(1, 1, 3, past), batch(1, 4, 7, later)), "صدرت 3 من 10 حلقات", "specials are not counted");
  assert.equal(count(batch(1, 5, 1, past), batch(1, 6, 5), batch(1, 1, 4)), "صدرت 5 من 10 حلقات", "without a date: out if a later one is");
  assert.equal(count(batch(1, 1, 3, past), batch(1, 4, 1, "2026-12-31T18:00:00Z")), "صدرت 3 من 4 حلقات", "today, but not yet");
  assert.deepEqual(series([batch(0, 1, 1, later)]), ["مستمر", "Story."]);
});

test("a movie page: state and date, then the amounts, then the story", () => {
  assert.deepEqual(movie("متوفر", { budget: 120e6, revenue: 415.3e6 }), ["متوفر", "التكلفة 120 مليون $ • الإيرادات 415.3 مليون $", "Story."]);
  assert.deepEqual(movie("جديد", { homeDay: "2026-12-24" }), ["جديد • صدر رقميًا 24 ديسمبر", "Story."]);
  assert.deepEqual(movie("سينما", { secondaryLabel: "قادم 7 يناير", nextHomeDay: "2027-01-07" }), ["في السينما • النسخة الرقمية: الخميس 7 يناير", "Story."]);
  assert.deepEqual(movie("سينما"), ["في السينما", "Story."]);
  assert.deepEqual(movie("قريباً 14 يناير 2027", { releaseDay: "2027-01-14" }), ["قريباً • يصدر الخميس 14 يناير", "Story."]);
  assert.deepEqual(movie("قريباً 14 يناير 2027", { releaseDay: "2026-12-01", nextHomeDay: "2027-01-14" }), ["قريباً • النسخة الرقمية: الخميس 14 يناير", "Story."]);
  assert.deepEqual(movie("قريباً"), ["قريباً", "Story."]);
  assert.deepEqual(movie("نسخة مبكرة"), ["نسخة مبكرة", "Story."]);
  assert.deepEqual(movie("أوسكار"), ["أوسكار", "Story."]);
  // A saved page on the day that it announces.
  assert.deepEqual(movie("سينما", { nextHomeDay: "2027-01-07" }, "2027-01-07T09:00:00Z"), ["في السينما", "Story."]);
  assert.deepEqual(movie("قريباً 14 يناير 2027", { releaseDay: "2027-01-14" }, "2027-01-14T09:00:00Z"), ["Story."]);
});

test("the last episode of a season is marked, if TMDB says so and the list agrees", () => {
  const old = "2025-01-01", two = [batch(1, 1, 6, old), batch(2, 1, 5, "2026-12-24")];
  const finale = { season: 2, episode: 6 };
  assert.equal(series([...two, batch(2, 6, 1, "2026-12-31T21:00:00.000Z")], "اليوم ح6", { season: 2, finale })[1], "اليوم: الموسم 2 الحلقة 6 (الأخيرة)");
  assert.equal(series([...two, batch(2, 6, 1, "2027-01-07")], "جديد ح5", { season: 2, finale })[1], "جديد: الموسم 2 الحلقة 5 • القادمة: الأخيرة، الخميس 7 يناير");
  assert.equal(series([...two, batch(2, 6, 1, "2027-01-07")], "مستمر", { finale })[1], "القادمة: الموسم 2 الحلقة 6 (الأخيرة)، الخميس 7 يناير");
  assert.equal(series([...two, batch(2, 6, 2, "2027-01-07")], "جديد ح5", { season: 2, finale: { season: 2, episode: 7 } })[1], "جديد: الموسم 2 الحلقة 5 • القادمة: الحلقتان 6 و7 (الأخيرة)، الخميس 7 يناير");
  assert.equal(series([...two, batch(2, 6, 1, "2026-12-31"), batch(2, 7, 1, "2027-01-07")], "اليوم ح6", { season: 2, finale })[1], "اليوم: الموسم 2 الحلقة 6 • القادمة: الخميس 7 يناير", "the list goes on after it");
  assert.equal(series([batch(1, 1, 6, "2026-12-31")], "اليوم ح6", { season: 1, finale })[1], "اليوم: الحلقة 6", "another season");
  const facts = (details) => readPageFacts(details, { label: "" }, {}).finale;
  const episode = (episode_number, episode_type) => ({ season_number: 2, episode_number, episode_type });
  assert.deepEqual(facts({ last_episode_to_air: episode(5, "standard"), next_episode_to_air: episode(6, "finale") }), { season: 2, episode: 6 });
  assert.deepEqual(facts({ last_episode_to_air: episode(6, "finale"), next_episode_to_air: null }), { season: 2, episode: 6 });
  assert.equal(facts({ last_episode_to_air: episode(4, "mid_season"), next_episode_to_air: episode(5) }), undefined);
});

test("a film with a scene after the end says so once it is out", () => {
  const facts = (...names) => readPageFacts({ keywords: { keywords: names.map((name) => ({ name })) } }, { label: "متوفر" }, { isMovie: true, calendar: {}, overview: "Story." });
  assert.equal(describePage(facts("space", "aftercreditsstinger")), "متوفر • مشهد بعد النهاية\nStory.");
  assert.equal(describePage(facts("duringcreditsstinger")), "متوفر • مشهد بعد النهاية\nStory.");
  assert.equal(describePage(facts("space")), "متوفر\nStory.");
  assert.deepEqual(movie("قريباً 14 يناير 2027", { releaseDay: "2027-01-14", hasSceneAfter: true }), ["قريباً • يصدر الخميس 14 يناير", "Story."]);
});

test("the day in a badge is the first such day that is still ahead", () => {
  assert.equal(comingDay("قادم 7 يناير", "2026-12-31"), "2027-01-07");
  assert.equal(comingDay("موسم 2 قريباً 31 ديسمبر", "2026-12-30"), "2026-12-31");
  assert.equal(comingDay("قادم 31 ديسمبر", "2026-12-31"), null, "it has come");
  assert.equal(comingDay("قريباً 7 يناير 2026", "2026-12-31"), null);
  for (const label of ["قريباً", "مستمر", "", undefined]) assert.equal(comingDay(label, "2026-12-31"), null);
});

const cinemeta = (...list) => ({ name: "Test Drama", videos: list.map(([season, episode, released]) => ({ season, episode, name: `E${episode}`, released: at(released) })) });

test("only the details page has the new text; lists keep the badge first", async () => {
  await withSeries(async (w) => {
    const day = (offset) => riyadhDay(w.now + offset * DAY);
    w.air(1, [20]);
    w.details = { overview: "Story." };
    w.cinemeta = cinemeta(...Array.from({ length: 21 }, (_, i) => [1, i + 1, day(7 * (i - 19))]));
    const { item } = await w.get(META);
    const lines = item.description.split("\n");
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^مستمر • /);
    assert.match(lines[1], /^اليوم: الحلقة 20 • القادمة: \S+ \d+ \S+$/);
    assert.equal(lines[2], "Story.");
    assert.ok(!("page" in item));
    assert.match((await w.get(search("test"))).item.description, /^اليوم ح20 • [^\n]*$/);
  });
});

test("a finished series has no episode line, and missing seasons are not counted", async () => {
  await withSeries(async (w) => {
    w.air(1, [18, 19], riyadhDay(w.now - 400 * DAY));
    w.details = { status: "Ended", overview: "Story." };
    w.cinemeta = cinemeta([1, 1, "2020-01-01"], [1, 2, "2020-01-08"]);
    w.seasons = [{ season_number: 1, episode_count: 2 }];
    assert.equal((await w.get(META)).item.description, "منتهي • حلقتان\nStory.");
    w.store.clear();
    w.cinemeta = null;
    w.seasonDown = true;
    assert.equal((await w.get(META)).item.description, "منتهي\nStory.");
  });
});

// Three episodes came out a month ago; the others come out after these delays.
async function withUpcoming(delays, fn, { ended = false } = {}) {
  await withSeries(async (w) => {
    w.air(1, [1, 2, 3], riyadhDay(w.now - 30 * DAY));
    w.seasons = [{ season_number: 1, episode_count: 3 + delays.length }];
    w.details = { overview: "Story.", ...(ended && { status: "Ended" }) };
    w.cinemeta = { imdbRating: "8.1", videos: [-30 * DAY, -30 * DAY, -30 * DAY, ...delays].map((delay, i) => ({ name: "Episode", season: 1, episode: i + 1, released: new Date(w.now + delay).toISOString() })) };
    await fn(w, async () => {
      const { headers, body, item } = await w.get(META);
      return { lines: item.description.split("\n"), keys: Object.keys(body), cache: headers.get("X-Nuvio-Cache"), maxAge: body.cacheMaxAge };
    });
  });
}

test("a saved page is described again as of now, on the same day and on a later one", async () => {
  for (const isDown of [false, true]) await withUpcoming([60000, DAY], async (w, read) => {
    const before = await read();
    assert.equal(before.lines[0], "مستمر • صدرت 3 من 5 حلقات");
    assert.match(before.lines[1], /^اليوم: الحلقة 4/);
    w.advance(isDown ? 3720000 : 120000);
    w.down = isDown;
    const after = await read();
    assert.equal(after.cache, isDown ? "STALE" : "MISS");
    assert.ok(!after.keys.includes("page"), "the saved facts are not sent");
    assert.equal(after.lines[0], "مستمر • صدرت 4 من 5 حلقات");
    assert.match(after.lines[1], /^القادمة: الحلقة 5، /);
  });
  await withUpcoming([DAY, 3 * DAY], async (w, read) => {
    assert.match((await read()).lines[1], /^القادمة: الحلقة 4، /);
    w.advance(20 * 3600_000); w.down = true;
    const { cache, lines } = await read();
    assert.equal(cache, "STALE");
    assert.match(lines[1], /^اليوم: الحلقة 4$/, "its day has come");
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
