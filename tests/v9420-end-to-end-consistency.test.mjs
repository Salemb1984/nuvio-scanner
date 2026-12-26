import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { kURL } from "../src/poster-engine.mjs";
import {
  SNAPSHOT_POINTER_KV_KEY, POSTER_STATE_SCHEMA_VERSION,
  getSnapshotSlotKeys, buildGenerationId, reconcileSeriesPosterState
} from "../src/shared/poster-state.mjs";
import {
  resolveConsistentSnapshotFromKv, selectRecoverySafeNextSlot,
  classifyServingHealth, updatePublishHealthDoc
} from "../src/shared/snapshot-sync.mjs";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";

const riyadhDay = (ms = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new Date(ms));

function makeMockCaches() {
  const store = new Map();
  return {
    store,
    default: {
      async match(req) { const r = store.get(typeof req === "string" ? req : req.url); return r ? r.clone() : null; },
      async put(req, res) { store.set(typeof req === "string" ? req : req.url, res.clone()); }
    }
  };
}

function makeSeriesSlot(slot, genId, day, nowIso, label, hash, airDate = label.startsWith("جديد") ? riyadhDay(Date.now() - 86400000) : day) {
  const keys = getSnapshotSlotKeys(slot);
  const row = { id: "tt1234567", type: "series", name: "Test Drama", posterPath: "/poster123.jpg", label, color: label.startsWith("اليوم") ? "0284c7" : "ea580c", stateHash: hash, airDate, season: 1, rangeStart: 15, rangeEnd: 16, lastVerifiedEp: 16, isDynamic: true };
  return [
    [keys.prebuiltKey, { schema: 1, day, generationId: genId, slot, generatedAt: nowIso, catalogs: { "series:tv-today": [row], "series:tv-trending": [row] } }],
    [keys.posterStateKey, { schema: POSTER_STATE_SCHEMA_VERSION, generationId: genId, slot, verifiedAt: nowIso, updatedAt: nowIso, entries: { "99901": { tmdbId: 99901, season: 1, lastVerifiedEp: 16, highestVerifiedEp: 16, rangeStart: 15, rangeEnd: 16, airDate, label, color: row.color, stateHash: hash, verifiedAt: nowIso, updatedAt: nowIso } } }]
  ];
}

test("v9.4.21 E2E #1 & #11: generation switch busts final catalog Edge cache immediately & two profiles stay 100% synced", async () => {
  resetSnapshotStoreCache();
  const prevCaches = globalThis.caches;
  globalThis.caches = makeMockCaches();
  try {
    const nowIso = new Date().toISOString(), day = riyadhDay();
    const genA = buildGenerationId(new Date(), "e2eA"), genB = buildGenerationId(new Date(), "e2eB");
    const kv = new Map([
      [SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "b", previousSlot: "a", generationId: genB, previousGenerationId: genA, updatedAt: nowIso }],
      ...makeSeriesSlot("a", genA, day, nowIso, "جديد ح15-16", "aaaa1111"),
      ...makeSeriesSlot("b", genB, day, nowIso, "اليوم ح17-18", "bbbb2222")
    ]);
    const env = { TMDB_API_KEY: "k", EARLY_KV: { async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; } } };

    const r1 = await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-today.json"), env, { waitUntil() {} });
    assert.equal(r1.headers.get("X-Nuvio-Generation"), genB);
    assert.equal(r1.headers.get("X-Nuvio-Slot"), "B");
    assert.ok((await r1.json()).metas[0].poster.includes("v=bbbb2222"));

    kv.set(SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "a", previousSlot: "b", generationId: genA, previousGenerationId: genB, updatedAt: nowIso });
    const r2Tv = await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-today.json", { headers: { "User-Agent": "AppleTV/18.0" } }), env, { waitUntil() {} });
    const r2Ipad = await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-today.json", { headers: { "User-Agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)" } }), env, { waitUntil() {} });
    assert.equal(r2Tv.headers.get("X-Nuvio-Generation"), genA);
    assert.equal(r2Ipad.headers.get("X-Nuvio-Generation"), genA);
    const bTv = await r2Tv.json(), bIpad = await r2Ipad.json();
    assert.ok(bTv.metas[0].poster.includes("v=aaaa1111"));
    assert.ok(bIpad.metas[0].poster.includes("v=aaaa1111") && bIpad.metas[0].poster.includes("/p11/"));
  } finally { globalThis.caches = prevCaches; }
});

test("v9.4.21 E2E #2, #3 & #4: Riyadh midnight 23:59 -> 00:01 isolates cache, rolls 'اليوم' -> 'جديد', and excludes yesterday from tv-today", async () => {
  resetSnapshotStoreCache();
  const prevCaches = globalThis.caches, origDate = globalThis.Date;
  globalThis.caches = makeMockCaches();
  let fakeNowMs = Date.parse("2026-12-25T20:59:00.000Z");
  class MockDate extends origDate {
    constructor(...args) { super(...(args.length ? args : [fakeNowMs])); }
    static now() { return fakeNowMs; }
  }
  globalThis.Date = MockDate;
  try {
    const gen = buildGenerationId(new origDate(fakeNowMs), "mid1");
    const genIso = new origDate(Date.parse("2026-12-25T20:55:00.000Z")).toISOString();
    const kv = new Map([
      [SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "a", previousSlot: null, generationId: gen, updatedAt: genIso }],
      ...makeSeriesSlot("a", gen, "2026-12-25", genIso, "اليوم ح15-16", "cccc3333", "2026-12-25")
    ]);
    const env = { TMDB_API_KEY: "k", EARLY_KV: { async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; } } };

    const res2359 = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-today.json"), env, { waitUntil() {} })).json();
    assert.equal(res2359.metas.length, 1);
    assert.ok(res2359.metas[0].description.startsWith("اليوم ح15-16"));

    fakeNowMs = Date.parse("2026-12-25T21:01:00.000Z");
    const trend0001 = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending.json"), env, { waitUntil() {} })).json();
    assert.equal(trend0001.metas.length, 1);
    assert.ok(trend0001.metas[0].description.startsWith("جديد ح15-16"));

    const today0001 = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-today.json"), env, { waitUntil() {} })).json();
    assert.equal(today0001.metas.length, 0);
  } finally { globalThis.Date = origDate; globalThis.caches = prevCaches; }
});

test("v9.4.21 E2E #5, #6, #7, #8 & 365d hiatus: recovery protects healthy A, tracks partial/pointer failures, unavailable dual-corrupt, blocks Day 150 regression", async () => {
  const nowIso = new Date().toISOString(), day = riyadhDay();
  const genA = buildGenerationId(new Date(), "recA"), genB = buildGenerationId(new Date(), "recB");
  const slotB = getSnapshotSlotKeys("b");

  const kvBrokenB = new Map([
    [SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "b", previousSlot: "a", generationId: genB, previousGenerationId: genA, updatedAt: nowIso }],
    ...makeSeriesSlot("a", genA, day, nowIso, "جديد ح15-16", "aaaa1111"),
    [slotB.prebuiltKey, makeSeriesSlot("b", genB, day, nowIso, "اليوم ح17-18", "bbbb2222")[0][1]]
  ]);
  const snap = await resolveConsistentSnapshotFromKv((k) => kvBrokenB.get(k) ?? null);
  assert.equal(snap.source, "previous"); assert.equal(snap.slot, "a");
  const plan = selectRecoverySafeNextSlot(snap);
  assert.equal(plan.nextSlot, "b"); assert.equal(plan.protectedSlot, "a"); assert.equal(plan.protectedGenerationId, genA);
  assert.equal(classifyServingHealth(snap).servingState, "degraded");

  const h1 = updatePublishHealthDoc(null, { published: false, partialFailure: true, reason: "partial_slot_write", nowIso });
  const h2 = updatePublishHealthDoc(h1, { published: false, pointerFailure: true, reason: "pointer_write_failed", nowIso });
  assert.equal(h1.partialWriteFailures, 1); assert.equal(h2.pointerWriteFailures, 1); assert.equal(h2.consecutivePublishFailures, 2);

  const kvBothBad = new Map([[SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "b", previousSlot: "a", generationId: genB, previousGenerationId: genA, updatedAt: nowIso }]]);
  const badHealth = classifyServingHealth(await resolveConsistentSnapshotFromKv((k) => kvBothBad.get(k) ?? null));
  assert.equal(badHealth.servingHealthy, false); assert.equal(badHealth.servingState, "unavailable");

  const e1 = reconcileSeriesPosterState(null, { tmdbId: 555, season: 1, lastVerifiedEp: 16, rangeStart: 15, rangeEnd: 16, airDate: "2026-01-01", label: "اليوم ح15-16", color: "0284c7", isDynamic: true }, { nowMs: Date.parse("2026-01-01T12:00:00.000Z"), todayStr: "2026-01-01", sourceState: "ok" }).entry;
  const e150 = reconcileSeriesPosterState(e1, { tmdbId: 555, season: 1, lastVerifiedEp: 6, rangeStart: 5, rangeEnd: 6, airDate: "2026-06-01", label: "جديد ح5-6", color: "ea580c", isDynamic: true }, { nowMs: Date.parse("2026-06-01T12:00:00.000Z"), todayStr: "2026-06-01", sourceState: "ok" });
  assert.equal(e150.entry.label, "مستمر"); assert.equal(e150.entry.episodeProgress.highestVerifiedEp, 16);
});

test("v9.4.21 E2E #9, #10 & #12: /debug/sync matches production kURL (/p11/), Home/Search/Details match on fallback, and 20-series catalog uses <=3 KV reads", async () => {
  resetSnapshotStoreCache();
  const nowIso = new Date().toISOString(), day = riyadhDay();
  const genA = buildGenerationId(new Date(), "syncA"), genB = buildGenerationId(new Date(), "syncB");
  const slotB = getSnapshotSlotKeys("b");
  const kvStore = new Map([
    [SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "b", previousSlot: "a", generationId: genB, previousGenerationId: genA, updatedAt: nowIso }],
    ...makeSeriesSlot("a", genA, day, nowIso, "جديد ح15-16", "aaaa1111"),
    [slotB.prebuiltKey, makeSeriesSlot("b", genB, day, nowIso, "اليوم ح17-18", "bbbb2222")[0][1]]
  ]);
  let pointerReads = 0, totalKvReads = 0;
  const countingKv = {
    async get(k) {
      if (/active_snapshot|prebuilt|poster_state/.test(String(k))) totalKvReads += 1;
      if (k === SNAPSHOT_POINTER_KV_KEY) pointerReads += 1;
      return kvStore.has(k) ? structuredClone(kvStore.get(k)) : null;
    }
  };
  const env = { STATUS_KEY: "test-secret-key", TMDB_API_KEY: "test-key", EARLY_KV: countingKv };

  const homeRes = await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending.json"), env, { waitUntil() {} });
  assert.equal(homeRes.headers.get("X-Nuvio-Snapshot-Source"), "previous");
  assert.equal(homeRes.headers.get("X-Nuvio-Slot"), "A");
  assert.equal(homeRes.headers.get("X-Nuvio-Generation"), genA);
  assert.equal(homeRes.headers.get("X-Nuvio-Consistency"), "verified");

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/search/") || u.includes("/trending/") || u.includes("/discover/")) {
      const results = Array.from({ length: 20 }, (_, i) => ({
        id: i === 0 ? 99901 : (90000 + i), media_type: "tv", name: `Drama ${i}`, poster_path: i === 0 ? "/poster123.jpg" : `/poster000${i}.jpg`,
        first_air_date: "2026-01-01", vote_average: 8.1, original_language: "en", genre_ids: [18]
      }));
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/season/")) {
      return new Response(JSON.stringify({ episodes: [{ episode_number: 5, air_date: day }, { episode_number: 6, air_date: day }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/tv/")) {
      const m = u.match(/\/tv\/(\d+)/);
      const id = m ? Number(m[1]) : 99901;
      return new Response(JSON.stringify({
        id, name: `Drama ${id}`, status: "Returning Series", poster_path: "/poster123.jpg",
        first_air_date: "2026-01-01", vote_average: 8.1, original_language: "en", genres: [{ id: 18, name: "Drama" }],
        external_ids: { imdb_id: id === 99901 ? "tt1234567" : `tt99${id}` },
        last_episode_to_air: { season_number: 1, episode_number: 6, air_date: day },
        seasons: [{ season_number: 1, episode_count: 16 }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    // #9: Real /debug/sync/99901 via worker.fetch -> production kURL (/p11/) + verified vs inferred
    const syncRes = await worker.fetch(new Request("https://nuvio-s.workers.dev/debug/sync/99901", { headers: { "X-Status-Key": "test-secret-key" } }), env, { waitUntil() {} });
    assert.equal(syncRes.status, 200);
    const syncRep = await syncRes.json();
    const jpegPath = syncRep.paths.find((p) => p.route === "poster_ipad_jpeg");
    const svgPath = syncRep.paths.find((p) => p.route === "poster_tv_svg");
    assert.equal(jpegPath.url, kURL(svgPath.url, "jpeg", "https://nuvio-s.workers.dev", {}));
    assert.ok(jpegPath.url.includes("/p11/"));
    assert.equal(jpegPath.status, "verified");
    assert.equal(syncRep.verificationLevel, "partial");
    assert.notEqual(syncRep.responseConsistent, true);
    assert.equal(syncRep.paths.find((p) => p.route === "meta_details").status, "inferred");

    // #12: 20-series live search catalog -> pointer read ONLY ONCE (<=3 KV reads total)
    pointerReads = 0; totalKvReads = 0;
    const searchRes = await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending/search=Drama.json"), env, { waitUntil() {} });
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.headers.get("X-Nuvio-Snapshot-Source"), "previous");
    assert.equal(searchRes.headers.get("X-Nuvio-Slot"), "A");
    assert.equal(pointerReads, 1);
    assert.ok(totalKvReads <= 3);
    const sItem = (await searchRes.json()).metas.find((m) => m.id === "tt1234567");
    assert.ok(sItem && sItem.poster.includes("v=aaaa1111"));

    // #10: Details (/meta/) matches Home & Search hash on Slot A fallback
    const metaRes = await worker.fetch(new Request("https://nuvio-s.workers.dev/meta/series/tmdb:99901.json"), env, { waitUntil() {} });
    assert.equal(metaRes.headers.get("X-Nuvio-Snapshot-Source"), "previous");
    assert.equal(metaRes.headers.get("X-Nuvio-Slot"), "A");
    assert.ok((await metaRes.json()).meta.poster.includes("v=aaaa1111"));
  } finally { globalThis.fetch = origFetch; }
});
