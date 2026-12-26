import test from "node:test";
import assert from "node:assert/strict";
import { POSTER_JPEG } from "./helpers/poster-jpeg.mjs";
import fs from "node:fs";
import worker from "../worker.js";
import {
  SNAPSHOT_POINTER_KV_KEY, POSTER_STATE_SCHEMA_VERSION,
  getSnapshotSlotKeys, buildGenerationId
} from "../src/shared/poster-state.mjs";
import {
  resolveConsistentSnapshotFromKv, selectRecoverySafeNextSlot, classifyServingHealth
} from "../src/shared/snapshot-sync.mjs";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";

function decodePosterLabel(u) {
  const path = new URL(String(u || ""), "https://test.invalid").pathname;
  const jpeg = path.match(/^\/p11\/[^/]+\/[^/]+\/([^/]+)\//);
  if (jpeg) return Buffer.from(jpeg[1], "base64url").toString("utf8");
  const svg = path.match(/^\/art[123]\/[^/]+\/[^/]+\/([^/]+)\.svg$/);
  return svg ? decodeURIComponent(svg[1]) : null;
}

test("poster label decoder handles SVG and unbadged posters", () => {
  assert.equal(decodePosterLabel("/art3/342/abc/" + encodeURIComponent("اليوم ح20") + ".svg?v=123"), "اليوم ح20");
  assert.equal(decodePosterLabel("/poster.jpg"), null);
});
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

function makeSeriesSlot(slot, genId, day, nowIso, label, hash, epEnd = 16, airDate = label.startsWith("جديد") ? riyadhDay(Date.now() - 86400000) : day) {
  const keys = getSnapshotSlotKeys(slot);
  const row = { id: "tt1234567", type: "series", name: "Test Drama", posterPath: "/poster123.jpg", label, color: label.startsWith("اليوم") ? "0284c7" : "ea580c", stateHash: hash, airDate, season: 1, rangeStart: epEnd - 1, rangeEnd: epEnd, lastVerifiedEp: epEnd, isDynamic: true };
  return [
    [keys.prebuiltKey, { schema: 1, day, generationId: genId, slot, generatedAt: nowIso, catalogs: { "series:tv-today": [row], "series:tv-trending": [row] } }],
    [keys.posterStateKey, { schema: POSTER_STATE_SCHEMA_VERSION, generationId: genId, slot, verifiedAt: nowIso, updatedAt: nowIso, entries: { "99901": { tmdbId: 99901, season: 1, lastVerifiedEp: epEnd, highestVerifiedEp: epEnd, rangeStart: epEnd - 1, rangeEnd: epEnd, airDate, label, color: row.color, stateHash: hash, verifiedAt: nowIso, updatedAt: nowIso } } }]
  ];
}

test("scanner.mjs wires consistentSnap, 3-cycle A->B->A->B rotation works, and failed recovery write keeps healthy A intact", async () => {
  const scannerSrc = fs.readFileSync("scanner.mjs", "utf8");
  assert.match(scannerSrc, /_lastPosterStateSync\s*=\s*\{[\s\S]{0,160}\bconsistentSnap\b/);
  const workerSrc = fs.readFileSync("worker.js", "utf8");
  assert.ok(!workerSrc.includes("__item-meta-v6"));
  assert.ok(!workerSrc.includes("__poster-cache-v4"));
  assert.ok(!workerSrc.includes("/__meta-endpoint-v3/${ADDON_VERSION}/${mediaType}"));

  const nowIso = new Date().toISOString(), day = riyadhDay();
  const kv = new Map();
  const kvGet = (k) => kv.has(k) ? structuredClone(kv.get(k)) : null;

  const gen0 = buildGenerationId(new Date(), "cyc0");
  for (const [k, v] of makeSeriesSlot("a", gen0, day, nowIso, "جديد ح15-16", "aaaa1111", 16)) kv.set(k, v);
  kv.set(SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "a", previousSlot: null, generationId: gen0, previousGenerationId: null, updatedAt: nowIso });

  const expectedTargets = ["b", "a", "b"];
  let prevGen = gen0, prevSlot = "a";
  for (let i = 0; i < 3; i++) {
    const snap = await resolveConsistentSnapshotFromKv(kvGet);
    assert.equal(snap.slot, prevSlot);
    const plan = selectRecoverySafeNextSlot(snap);
    assert.equal(plan.nextSlot, expectedTargets[i]);
    assert.equal(plan.protectedSlot, prevSlot);
    assert.equal(plan.protectedGenerationId, prevGen);
    const nextGen = buildGenerationId(new Date(), `cyc${i + 1}`);
    for (const [k, v] of makeSeriesSlot(plan.nextSlot, nextGen, day, nowIso, `جديد ح${17 + i}-${18 + i}`, `cccc000${i}`, 18 + i)) kv.set(k, v);
    kv.set(SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: plan.nextSlot, previousSlot: plan.protectedSlot, generationId: nextGen, previousGenerationId: plan.protectedGenerationId, updatedAt: nowIso });
    prevSlot = plan.nextSlot; prevGen = nextGen;
  }

  const slotB = getSnapshotSlotKeys("b");
  kv.delete(slotB.posterStateKey);
  const recSnap = await resolveConsistentSnapshotFromKv(kvGet);
  assert.equal(recSnap.source, "previous"); assert.equal(recSnap.slot, "a");
  assert.equal(classifyServingHealth(recSnap).servingState, "degraded");

  const recPlan = selectRecoverySafeNextSlot(recSnap);
  assert.equal(recPlan.nextSlot, "b"); assert.equal(recPlan.protectedSlot, "a");
  kv.set(slotB.prebuiltKey, { broken: true });
  const afterFail = await resolveConsistentSnapshotFromKv(kvGet);
  assert.equal(afterFail.consistent, true); assert.equal(afterFail.source, "previous"); assert.equal(afterFail.slot, "a");
  assert.equal(classifyServingHealth(afterFail).servingHealthy, true);
});

test("Home + Search + Details + Standalone Poster stay 100% synced across Gen A->B AND Riyadh midnight (23:59->00:01) WITHOUT clearing cache", async () => {
  resetSnapshotStoreCache();
  const prevCaches = globalThis.caches, origFetch = globalThis.fetch;
  const mockCaches = makeMockCaches();
  globalThis.caches = mockCaches;

  const day = riyadhDay(), yday = riyadhDay(Date.now() - 86400000), nowIso = new Date().toISOString();
  const genA = buildGenerationId(new Date(), "syncA"), genB = buildGenerationId(new Date(), "syncB");
  const kv = new Map([
    [SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "a", previousSlot: null, generationId: genA, updatedAt: nowIso }],
    ...makeSeriesSlot("a", genA, day, nowIso, "جديد ح15-16", "aaaa1111", 16, yday),
    ...makeSeriesSlot("b", genB, day, nowIso, "جديد ح17-18", "bbbb2222", 18, yday)
  ]);
  const env = { TMDB_API_KEY: "test-key", EARLY_KV: { async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; } } };
  const makeCtx = () => { const p = []; return { waitUntil(x) { p.push(x); }, flush: () => Promise.allSettled(p) }; };
  let mockAirDate = day;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("image.tmdb.org")) return new Response(POSTER_JPEG, { headers: { "Content-Type": "image/jpeg" } });
    if (u.includes("/search/") || u.includes("/trending/") || u.includes("/discover/")) {
      return new Response(JSON.stringify({ results: [{ id: 99901, media_type: "tv", name: "Test Drama", poster_path: "/poster123.jpg", first_air_date: "2026-01-01", vote_average: 8.2, original_language: "en", genre_ids: [18] }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/season/")) {
      return new Response(JSON.stringify({ episodes: [{ episode_number: 5, air_date: mockAirDate }, { episode_number: 6, air_date: mockAirDate }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      id: 99901, name: "Test Drama", status: "Returning Series", poster_path: "/poster123.jpg",
      first_air_date: "2026-01-01", vote_average: 8.2, original_language: "en", genres: [{ id: 18, name: "Drama" }],
      external_ids: { imdb_id: "tt1234567" }, last_episode_to_air: { season_number: 1, episode_number: 6, air_date: mockAirDate },
      seasons: [{ season_number: 1, episode_count: 18 }]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const c1 = makeCtx();
    const hA = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending.json"), env, c1)).json();
    const sA = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending/search=Drama.json"), env, c1)).json();
    const mA = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/meta/series/tmdb:99901.json"), env, c1)).json();
    let pA = await worker.fetch(new Request("https://nuvio-s.workers.dev/poster/series/tmdb:99901.jpg"), env, c1);
    if (pA.status === 404) pA = await worker.fetch(new Request("https://nuvio-s.workers.dev/poster/series/tmdb:99901"), env, c1);
    await c1.flush();

    assert.ok(hA.metas[0].poster.includes("v=aaaa1111"));
    assert.ok(sA.metas[0].poster.includes("v=aaaa1111"));
    assert.ok(mA.meta.poster.includes("v=aaaa1111"));
    assert.ok((pA.headers.get("Content-Location") || "").includes("v=aaaa1111"));
    assert.ok([...mockCaches.store.keys()].some((k) => k.includes("/__list-items-v1/")));

    kv.set(SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "b", previousSlot: "a", generationId: genB, previousGenerationId: genA, updatedAt: nowIso });
    const c2 = makeCtx();
    const hB = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending.json"), env, c2)).json();
    const sB = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending/search=Drama.json"), env, c2)).json();
    const mB = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/meta/series/tmdb:99901.json"), env, c2)).json();
    let pB = await worker.fetch(new Request("https://nuvio-s.workers.dev/poster/series/tmdb:99901.jpg"), env, c2);
    if (pB.status === 404) pB = await worker.fetch(new Request("https://nuvio-s.workers.dev/poster/series/tmdb:99901"), env, c2);
    await c2.flush();

    assert.ok(hB.metas[0].poster.includes("v=bbbb2222"));
    assert.ok(sB.metas[0].poster.includes("v=bbbb2222"));
    assert.ok(sB.metas[0].description.startsWith("جديد ح17-18"));
    assert.ok(mB.meta.poster.includes("v=bbbb2222"));
    assert.ok((pB.headers.get("Content-Location") || "").includes("v=bbbb2222"));

    const origDate = globalThis.Date;
    let fakeNowMs = Date.parse("2026-12-25T20:59:00.000Z");
    class MockDate extends origDate {
      constructor(...args) { super(...(args.length ? args : [fakeNowMs])); }
      static now() { return fakeNowMs; }
    }
    globalThis.Date = MockDate;
    try {
      resetSnapshotStoreCache();
      mockCaches.store.clear();
      mockAirDate = "2026-12-25";
      const genMid = buildGenerationId(new origDate(fakeNowMs), "mid9");
      const genMidIso = new origDate(Date.parse("2026-12-25T20:55:00.000Z")).toISOString();
      kv.clear();
      for (const [k, v] of makeSeriesSlot("a", genMid, "2026-12-25", genMidIso, "اليوم ح15-16", "dddd4444", 16, "2026-12-25")) kv.set(k, v);
      kv.set(SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "a", previousSlot: null, generationId: genMid, updatedAt: genMidIso });

      const c3 = makeCtx();
      const h23 = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending.json"), env, c3)).json();
      const s23 = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending/search=Drama.json"), env, c3)).json();
      const m23 = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/meta/series/tmdb:99901.json"), env, c3)).json();
      await c3.flush();
      assert.ok(decodePosterLabel(h23.metas[0].poster).includes("اليوم ح15-16"));
      assert.ok(decodePosterLabel(s23.metas[0].poster).includes("اليوم ح15-16"));
      assert.ok(decodePosterLabel(m23.meta.poster).includes("اليوم ح15-16"));

      fakeNowMs = Date.parse("2026-12-25T21:01:00.000Z");
      const c4 = makeCtx();
      const t00 = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-today.json"), env, c4)).json();
      const h00 = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending.json"), env, c4)).json();
      const s00 = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending/search=Drama.json"), env, c4)).json();
      const m00 = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/meta/series/tmdb:99901.json"), env, c4)).json();
      await c4.flush();

      assert.equal(t00.metas.length, 0);
      assert.ok(decodePosterLabel(h00.metas[0].poster).includes("جديد ح15-16"));
      assert.ok(decodePosterLabel(s00.metas[0].poster).includes("جديد ح15-16"));
      assert.ok(decodePosterLabel(m00.meta.poster).includes("جديد ح15-16"));
    } finally { globalThis.Date = origDate; }
  } finally { globalThis.fetch = origFetch; globalThis.caches = prevCaches; }
});

test("live episode survives different search keys, a lagging generation, and a later central advance", async () => {
  resetSnapshotStoreCache();
  const prevCaches = globalThis.caches, origFetch = globalThis.fetch;
  const mockCaches = makeMockCaches();
  globalThis.caches = mockCaches;

  const day = riyadhDay(), yday = riyadhDay(Date.now() - 86400000), nowIso = new Date().toISOString();
  const genA = buildGenerationId(new Date(), "syncA"), genB = buildGenerationId(new Date(), "syncB");
  const kv = new Map([
    [SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "a", previousSlot: null, generationId: genA, updatedAt: nowIso }],
    ...makeSeriesSlot("a", genA, day, nowIso, "جديد ح15-16", "aaaa1111", 16, yday),
    ...makeSeriesSlot("b", genB, day, nowIso, "جديد ح17-18", "bbbb2222", 18, yday)
  ]);
  const env = { TMDB_API_KEY: "test-key", EARLY_KV: { async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; } } };
  const makeCtx = () => { const p = []; return { waitUntil(x) { p.push(x); }, flush: () => Promise.allSettled(p) }; };
  let mockAirDate = day;
  let detailsReads = 0;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/search/") || u.includes("/trending/") || u.includes("/discover/")) {
      return new Response(JSON.stringify({ results: [{ id: 99901, media_type: "tv", name: "Test Drama", poster_path: "/poster123.jpg", first_air_date: "2026-01-01", vote_average: 8.2, original_language: "en", genre_ids: [18] }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/season/")) {
      return new Response(JSON.stringify({ episodes: [{ episode_number: 19, air_date: mockAirDate }, { episode_number: 20, air_date: mockAirDate }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    detailsReads++;
    return new Response(JSON.stringify({
      id: 99901, name: "Test Drama", status: "Returning Series", poster_path: "/poster123.jpg",
      first_air_date: "2026-01-01", vote_average: 8.2, original_language: "en", genres: [{ id: 18, name: "Drama" }],
      external_ids: { imdb_id: "tt1234567" }, last_episode_to_air: { season_number: 1, episode_number: 20, air_date: mockAirDate },
      seasons: [{ season_number: 1, episode_count: 30 }]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };


  const search = async term => {
    const ctx = makeCtx();
    const res = await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/series/tv-trending/search=" + term + ".json"), env, ctx);
    await ctx.flush();
    assert.equal(res.status, 200);
    const item = (await res.json()).metas[0];
    assert.equal(item.id, "tt1234567");
    return item;
  };
  try {
    const first = await search("Drama");
    assert.match(first.description, /اليوم ح20/);
    const coldReads = detailsReads;
    for (const k of [...mockCaches.store.keys()]) if (k.includes("/__catalog-cache-")) mockCaches.store.delete(k);
    const second = await search("Drama");
    assert.equal(second.poster, first.poster);
    assert.equal(second.description, first.description);
    assert.equal(detailsReads, coldReads);
    kv.set(SNAPSHOT_POINTER_KV_KEY, {schema: 1, activeSlot: "b", generationId: genB, updatedAt: nowIso});
    assert.equal((await search("Drama")).poster, first.poster);
    const genC = buildGenerationId(new Date(), "syncC");
    for (const [k,v] of makeSeriesSlot("a", genC, day, nowIso, "اليوم ح21-22", "cccc3333", 22, day)) kv.set(k,v);
    kv.set(SNAPSHOT_POINTER_KV_KEY, {schema: 1, activeSlot: "a", generationId: genC, updatedAt: nowIso});
    const advanced = await search("Drama");
    assert.match(advanced.description, /اليوم ح21-22/);
    assert.match(advanced.poster, /v=cccc3333/);
    const ctx = makeCtx();
    const status = await worker.fetch(new Request("https://nuvio-s.workers.dev/status", {
      headers: { "X-Status-Key": "local-test" }
    }), { ...env, STATUS_KEY: "local-test" }, ctx);
    await ctx.flush();
    assert.equal(status.status, 200);
    const metrics = (await status.json()).persistentMetrics;
    assert.ok(metrics.itemPosterChecks >= 2);
    assert.ok(metrics.staleItemCount >= 2);
    assert.equal(metrics.responseConsistent, true);
    assert.equal(metrics.posterHashMismatchCount, 0);

    const key = [...mockCaches.store.keys()].find(k => k.includes("/__list-items-v1/") && k.includes("search=Drama"));
    assert.ok(key);
    for (const [cachedGenerationId, cachedDay, expiresAt] of [
      [genB, day, Date.now() + 60000],
      [genC, yday, Date.now() + 60000],
      [genC, day, Date.now() - 1]
    ]) {
      for (const k of [...mockCaches.store.keys()]) if (k.includes("/__catalog-cache-")) mockCaches.store.delete(k);
      mockCaches.store.set(key, Response.json({ items: { 99901: { skip: true, cachedGenerationId, cachedDay, expiresAt } }, seasons: {} }));
      assert.match((await search("Drama")).description, /اليوم ح21-22/);
    }
  } finally {
    globalThis.fetch = origFetch;
    globalThis.caches = prevCaches;
    resetSnapshotStoreCache();
  }
});
