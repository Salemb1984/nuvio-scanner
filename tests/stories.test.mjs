import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { findArabicStory, readTranslation, translateQueuedStories } from "../src/worker/story-translator.mjs";
import { STORY_QUEUE_KV_KEY, needsArabicStory, shortenStory, storyKey } from "../src/shared/stories.mjs";
import { findArabicTitle } from "../src/shared/calendar.mjs";
import { DAY, META, riyadhDay, withSeries } from "./helpers/series-world.mjs";
import { json, runScan } from "./helpers/scan-run.mjs";

const STORY = "A retired detective returns to his home town and opens an old case again.";
const ARABIC = "يعود محقق متقاعد إلى بلدته ويعيد فتح قضية قديمة.";
const answer = (content, finish_reason = "stop") => ({ choices: [{ message: { content }, finish_reason }] });
const makeKv = (docs = {}) => {
  const data = new Map(Object.entries(docs)), ttls = {};
  let reads = 0;
  return {
    data, ttls, get reads() { return reads; },
    async get(key) { reads++; return Array.isArray(key) ? new Map(key.map((k) => [k, data.get(k) ?? null])) : data.get(key) ?? null; },
    async put(key, value, { expirationTtl } = {}) { data.set(key, JSON.parse(value)); ttls[key] = expirationTtl; }
  };
};
const makeAi = (reply = () => answer(ARABIC)) => { const calls = []; return { calls, async run(model, input) { calls.push(input.messages.at(-1).content); return reply(calls.length); } }; };

test("only a usable translation is shown", () => {
  assert.equal(readTranslation(answer(` ${ARABIC}\n`), STORY), ARABIC);
  assert.equal(readTranslation({ response: ARABIC }, STORY), ARABIC);
  assert.equal(readTranslation(answer("يلتقي \"لي هاو\" بـ 10 أشخاص في NASA، ثم يعود إلى بلدته القديمة."), STORY).length > 0, true, "a few Latin letters are fine");
  for (const [name, bad] of Object.entries({
    "a heading": `العنوان: المحقق ${ARABIC}`, "a note": `الترجمة العربية: ${ARABIC}`, markup: `**${ARABIC}**`, English: STORY, empty: "",
    "too short": "يعود محقق.", "too long": ARABIC.repeat(5), "another script": "侦探回到家乡并重新调查一桩旧案他必须面对过去的秘密和失去的家人与朋友"
  })) assert.equal(readTranslation(answer(bad), STORY), "", name);
  assert.equal(readTranslation(answer(ARABIC, "length"), STORY), "", "cut off");
  assert.equal(readTranslation(undefined, STORY), "");
});

test("a story is translated only if it is not in Arabic, and a changed one again", () => {
  assert.ok(needsArabicStory(STORY));
  for (const text of [ARABIC, "", "Short.", undefined]) assert.ok(!needsArabicStory(text));
  assert.equal(storyKey(STORY), storyKey(` ${STORY}\n`));
  assert.notEqual(storyKey(STORY), storyKey(STORY + " Again."));
  assert.equal(shortenStory(STORY), STORY);
  assert.equal(shortenStory("كلمة ".repeat(200)).length <= 501, true);
  assert.match(shortenStory("كلمة ".repeat(200)), /كلمة…$/);
});

test("the cron translates a few waiting stories, each of them once", async () => {
  const stories = Array.from({ length: 9 }, (_, i) => ({ text: `${STORY} ${i}`, title: "T" }));
  const kv = makeKv({ [STORY_QUEUE_KV_KEY]: { stories: [{ text: ARABIC }, null, ...stories] }, [storyKey(stories[0].text)]: { ar: ARABIC } });
  const ai = makeAi((n) => answer(n === 2 ? "العنوان: خطأ" : ARABIC));
  assert.deepEqual(await translateQueuedStories({ AI: ai, EARLY_KV: kv }, 0), { translated: 5, unusable: 1 });
  assert.equal(kv.reads, 2, "one read for the queue and one for all stories");
  assert.deepEqual(ai.calls, stories.slice(1, 7).map((s) => s.text));
  assert.deepEqual([kv.data.get(storyKey(stories[1].text)), kv.data.get(storyKey(stories[2].text))], [{ ar: ARABIC }, { ar: "" }]);
  assert.ok(kv.ttls[storyKey(stories[2].text)] < kv.ttls[storyKey(stories[1].text)], "an unusable one is tried again sooner");
  assert.deepEqual(await translateQueuedStories({ AI: ai, EARLY_KV: kv }), { translated: 2, unusable: 0 });
  assert.deepEqual(await translateQueuedStories({ AI: ai, EARLY_KV: kv }), { translated: 0, unusable: 0 });
  assert.deepEqual(await translateQueuedStories({ EARLY_KV: kv }), { translated: 0, unusable: 0 }, "no AI binding");
});

test("a failing translation stops neither the cron nor the dispatch of the scanner", async () => {
  const kv = makeKv({ [STORY_QUEUE_KV_KEY]: { stories: [1, 2, 3, 4].map((n) => ({ text: `${STORY} ${n}` })) } });
  const ai = makeAi(() => { throw new Error("4006: you have used up your daily free allocation"); });
  const prev = { fetch: globalThis.fetch, log: console.log, warn: console.warn }, requests = [];
  globalThis.fetch = async (input) => { requests.push(String(input)); return new Response(null, { status: 204 }); };
  console.log = console.warn = () => {};
  try { await worker.scheduled({ cron: "*/30 * * * *" }, { AI: ai, EARLY_KV: kv, GH_DISPATCH_TOKEN: "t" }); } finally {
    Object.assign(globalThis, { fetch: prev.fetch }); Object.assign(console, { log: prev.log, warn: prev.warn });
  }
  assert.equal(ai.calls.length, 2, "it does not go on asking");
  assert.ok(requests.some((url) => url.includes("/dispatches")));
  assert.ok([1, 2, 3, 4].every((n) => !kv.data.has(storyKey(`${STORY} ${n}`))), "nothing is stored");
});

test("stories that fail every time do not hold up the others", async () => {
  const CRON_MS = 1800000, stories = Array.from({ length: 20 }, (_, i) => ({ text: `${STORY} ${i}` }));
  for (const failing of [[0], [3], [0, 1], [0, 1, 2], [19, 0]]) {
    const kv = makeKv({ [STORY_QUEUE_KV_KEY]: { stories } }), bad = failing.map((i) => stories[i].text);
    const ai = { async run(model, input) { if (bad.includes(input.messages.at(-1).content)) throw new Error("3040"); return answer(ARABIC); } };
    for (let run = 0; run < 20; run++) await translateQueuedStories({ AI: ai, EARLY_KV: kv }, run * CRON_MS).catch(() => {});
    assert.deepEqual(stories.filter(({ text }) => !kv.data.has(storyKey(text))).map(({ text }) => text).sort(), [...bad].sort(), `failing: ${failing}`);
  }
});

test("a page shows the Arabic story, translates it once and never writes it to KV", async () => {
  await withSeries(async (w) => {
    w.air(1, [1, 2], riyadhDay(w.now - 400 * DAY));
    w.details = { status: "Ended", overview: STORY };
    w.env.AI = makeAi();
    const story = async () => (await w.get(META)).item.description.split("\n").at(-1);
    assert.equal(await story(), ARABIC);
    for (const url of [...w.store.keys()]) if (!url.includes("/__story/")) w.store.delete(url);
    assert.equal(await story(), ARABIC);
    assert.equal(w.env.AI.calls.length, 1);
    assert.equal(w.kvPuts, 0);
  });
});

test("a page keeps the English story when there is no translation, and asks again soon after a failure", async () => {
  for (const [reply, maxAge] of [[() => answer("خطأ"), 86400], [() => { throw new Error("quota"); }, 600]]) await withSeries(async (w) => {
    w.air(1, [1, 2], riyadhDay(w.now - 400 * DAY));
    w.details = { status: "Ended", overview: STORY };
    w.cinemeta = { imdbRating: "8.0", videos: [{ season: 1, episode: 1, name: "E1", released: "2020-01-01T00:00:00.000Z" }] };
    w.env.AI = makeAi(reply);
    const { item, body } = await w.get(META);
    assert.equal(item.description.split("\n").at(-1), STORY);
    assert.equal(body.cacheMaxAge, maxAge);
    for (const url of [...w.store.keys()]) if (!url.includes("/__story/")) w.store.delete(url);
    assert.equal((await w.get(META)).body.cacheMaxAge, maxAge, "also while the failure is remembered");
    assert.equal(w.env.AI.calls.length, 1);
  });
  await withSeries(async (w) => {
    w.air(1, [1]);
    w.details = { overview: ARABIC };
    w.env.AI = makeAi();
    assert.match((await w.get(META)).item.description, new RegExp(ARABIC));
    assert.equal(w.env.AI.calls.length, 0, "TMDB has it in Arabic");
  });
});

test("a slow translation does not hold the page, and is there on the next visit", async () => {
  const store = new Map(), cache = { async match(r) { return store.get(r.url)?.clone(); }, async put(r, res) { store.set(r.url, res); } };
  let finish;
  const ai = { run: () => new Promise((resolve) => { finish = () => resolve(answer(ARABIC)); }) }, pending = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realSetTimeout(fn, 1);
  const find = () => findArabicStory(STORY, "T", { env: { AI: ai, EARLY_KV: makeKv() }, cache, ctx: { waitUntil: (p) => pending.push(p) }, origin: "https://w.dev" });
  try { assert.deepEqual(await find(), { text: STORY, retryAfterSec: 60 }); } finally { globalThis.setTimeout = realSetTimeout; }
  finish();
  await Promise.all(pending);
  assert.deepEqual(await find(), { text: ARABIC, retryAfterSec: undefined });
});

test("the scanner publishes stored translations and leaves the others to the server", async () => {
  const bulk = [];
  const scan = (stored) => runScan({ intercept: (url, init) => {
    if (url.pathname.endsWith("/bulk/get")) {
      const { keys, type } = JSON.parse(init.body); bulk.push(keys);
      assert.equal(type, "json");
      return json({ success: true, result: { values: Object.fromEntries(keys.map((key) => [key, stored[key] ?? null])) } });
    }
    const id = Number(url.pathname.match(/^\/3\/(?:movie|tv)\/(\d+)$/)?.[1]);
    return id ? json({ id, name: "Show " + id, title: "Film " + id, overview: `${STORY} ${id}`, status: "Ended", poster_path: "/p.jpg", original_language: "en", release_date: "2010-01-01", first_air_date: "2010-01-01", last_air_date: "2010-02-01", external_ids: { imdb_id: "tt" + id }, release_dates: { results: [] }, seasons: [], genres: [] }) : null;
  } });
  const done = storyKey(`${STORY} 100001`), unusable = storyKey(`${STORY} 100002`);
  const first = await scan({ [done]: { ar: ARABIC } });
  const stories = (snap) => Object.fromEntries(Object.values(snap.prebuilt.catalogs).flat().map((row) => [row.id, row.overview]));
  assert.deepEqual(stories(first.snap), { tt100001: ARABIC, tt100002: `${STORY} 100002` });
  assert.deepEqual(first.kv.get(STORY_QUEUE_KV_KEY).stories.map((s) => s.text), [`${STORY} 100002`]);
  assert.ok(bulk.every((keys) => new Set(keys).size === keys.length));
  const second = await scan({ [done]: { ar: ARABIC }, [unusable]: { ar: "" } });
  assert.ok(!second.writes.includes(STORY_QUEUE_KV_KEY), "nothing is waiting");
  const unread = await runScan({ intercept: (url) => (url.pathname.endsWith("/bulk/get") ? json({}, 403) : null) });
  assert.ok(unread.published);
});

test("an Arabic work goes by its Arabic name, and by the other one without it", async () => {
  const work = { original_language: "ar", name: "Bab Al-Hara", original_name: "باب الحارة" };
  assert.equal(findArabicTitle(work), "باب الحارة");
  assert.equal(findArabicTitle({ ...work, original_name: "Bab Al-Hara", translations: { translations: [{ iso_639_1: "ar", data: { name: "باب الحارة" } }] } }), "باب الحارة");
  assert.equal(findArabicTitle({ ...work, original_name: "Bab Al-Hara" }), null);
  assert.equal(findArabicTitle({ ...work, original_language: "tr" }), null);
  for (const [original_name, expected] of [["باب الحارة", "باب الحارة"], ["Bab Al-Hara", "Bab Al-Hara"]]) await withSeries(async (w) => {
    w.air(1, [1]);
    w.details = { ...work, original_name };
    assert.equal((await w.get(META)).item.name, expected);
    assert.equal((await w.get("/catalog/series/tv-popular/genre=Arabic.json")).item.name, expected);
  });
});
