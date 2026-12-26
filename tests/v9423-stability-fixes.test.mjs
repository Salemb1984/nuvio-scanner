import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import worker from "../worker.js";
import { SNAPSHOT_POINTER_KV_KEY, getSnapshotSlotKeys } from "../src/shared/poster-state.mjs";
import { PREBUILT_MAX_AGE_MS } from "../src/shared/constants.mjs";
import { DEFAULT_BACKUP_FRESH_MS } from "../src/shared/cron-guard.mjs";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";

const riyadhDay = (ms = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new Date(ms));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const endedShow = (id) => ({
  id, name: "Show " + id, status: "Ended", first_air_date: "2019-01-01", last_air_date: "2020-01-01",
  poster_path: "/poster" + id + ".jpg", original_language: "en", vote_average: 7, genres: [],
  external_ids: { imdb_id: "tt" + id }, last_episode_to_air: { season_number: 1, episode_number: 5, air_date: "2020-01-01" },
  seasons: [{ season_number: 1, episode_count: 5 }]
});
const airingToday = (id, extra = {}) => ({
  ...endedShow(id), status: "Returning Series", last_air_date: riyadhDay(),
  last_episode_to_air: { season_number: 1, episode_number: 5, air_date: riyadhDay() },
  seasons: [{ season_number: 1, episode_count: 20 }], ...extra
});
const listItems = (n, from = 10000, extra = {}) => Array.from({ length: n }, (_, i) => ({
  id: from + i, name: "Show", poster_path: "/poster1000.jpg", original_language: "en", genre_ids: [18],
  vote_average: 7, first_air_date: "2019-01-01", overview: "some overview text", ...extra
}));

// Runs `fn` with a private edge cache, KV and TMDB, then restores the real globals.
async function withWorld(fn) {
  const prev = { fetch: globalThis.fetch, caches: globalThis.caches };
  const store = new Map(), kv = new Map(), calls = [];
  const world = {
    store, kv, calls, down: false, entries: {}, details: endedShow, list: () => listItems(3),
    publish(slot, generationId) {
      const nowIso = new Date().toISOString(), keys = getSnapshotSlotKeys(slot);
      kv.set(keys.prebuiltKey, { schema: 1, day: riyadhDay(), generationId, generatedAt: nowIso, catalogs: {} });
      kv.set(keys.posterStateKey, { schema: 1, generationId, verifiedAt: nowIso, entries: world.entries });
      kv.set(SNAPSHOT_POINTER_KV_KEY, { schema: 1, activeSlot: slot, generationId, updatedAt: nowIso });
      resetSnapshotStoreCache();
    },
    async get(path, headers = {}) {
      const pending = [];
      const env = { TMDB_API_KEY: "k", STATUS_KEY: "s", EARLY_KV: { async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; } } };
      const res = await worker.fetch(new Request("https://w.dev" + path, { headers }), env, { waitUntil(p) { pending.push(p); } });
      const body = await res.json().catch(() => null);
      await Promise.allSettled(pending);
      return { status: res.status, cache: res.headers.get("X-Nuvio-Cache"), body, ids: (body?.metas || []).map((m) => m.id) };
    }
  };
  globalThis.caches = { default: {
    async match(req) { return store.get(req.url)?.clone(); },
    async put(req, res) { store.set(req.url, res.clone()); }
  } };
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (world.down) return json({}, 503);
    if (/\/(search|trending|discover)\//.test(url)) return json({ results: world.list(Number(url.match(/[?&]page=(\d+)/)?.[1] || 1)) });
    if (url.includes("/season/")) return json({ season_number: 1, episodes: [{ episode_number: 5, air_date: riyadhDay() }] });
    const id = Number(url.match(/\/(?:tv|movie)\/(\d+)/)?.[1]);
    return id ? json(world.details(id)) : json({}, 404);
  };
  resetSnapshotStoreCache();
  try { return await fn(world); } finally {
    globalThis.fetch = prev.fetch;
    globalThis.caches = prev.caches;
    resetSnapshotStoreCache();
  }
}

function runScanner(scenario) {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", "./tests/helpers/scanner-mock.mjs", "scanner.mjs"], {
      env: { ...process.env, NODE_TEST_CONTEXT: "", GITHUB_EVENT_NAME: "", MOCK_SCENARIO: scenario, TMDB_API_KEY: "k", CF_ACCOUNT_ID: "a", CF_KV_NAMESPACE_ID: "n", CF_API_TOKEN: "t", AIOSTREAMS_URL: "https://aio.test" },
      maxBuffer: 1 << 26
    }, (err, stdout) => {
      const puts = [...stdout.matchAll(/^PUT (\S+) (.*)$/gm)].map((m) => ({ key: m[1], doc: JSON.parse(m[2]) }));
      const last = (part) => puts.filter((p) => p.key.includes(part)).at(-1)?.doc || null;
      resolve({ code: err ? err.code : 0, puts, last });
    });
  });
}

const SEARCH = "/catalog/series/tv-search/search=abc.json";
const evictPages = (w) => { for (const k of [...w.store.keys()]) if (k.includes("/__catalog-cache-")) w.store.delete(k); };

test("fix 1: the last-good catalog and meta survive a TMDB outage after a new generation is published", async () => {
  await withWorld(async (w) => {
    w.publish("a", "genA");
    await w.get(SEARCH);
    assert.equal((await w.get("/meta/series/tmdb:10000.json")).body.meta.name, "Show 10000");
    w.down = true;
    w.publish("b", "genB");
    const list = await w.get(SEARCH);
    assert.equal(list.status, 200);
    assert.equal(list.cache, "STALE");
    assert.equal(list.ids.length, 3);
    const meta = await w.get("/meta/series/tmdb:10000.json");
    assert.equal(meta.status, 200);
    assert.equal(meta.body.meta.name, "Show 10000");
  });
});

test("fix 1: a last-good copy from another day never claims an episode airs today", async () => {
  await withWorld(async (w) => {
    w.details = airingToday;
    w.publish("a", "genA");
    assert.match((await w.get(SEARCH)).body.metas[0].description, /^اليوم/);
    await w.get("/catalog/series/tv-today/genre=Drama.json");
    for (const [url, res] of w.store) {
      if (!url.includes("/__last-good-v1/catalog/")) continue;
      const headers = new Headers(res.headers);
      headers.set("X-Nuvio-Day", riyadhDay(Date.now() - 86400000));
      w.store.set(url, new Response(await res.text(), { headers }));
    }
    w.down = true;
    w.publish("b", "genB");
    const { body, cache } = await w.get(SEARCH);
    assert.equal(cache, "STALE");
    for (const m of body.metas) {
      assert.doesNotMatch(m.description, /اليوم/);
      assert.match(m.poster, /^https:\/\/image\.tmdb\.org\//);
    }
    assert.equal((await w.get("/catalog/series/tv-today/genre=Drama.json")).ids.length, 0);
  });
});

test("fix 2: paging the way Nuvio does (skip = items received) visits every TMDB page once", async () => {
  await withWorld(async (w) => {
    w.publish("a", "genA");
    const sizes = [14, 11, 20, 9, 13, 17];
    w.list = (page) => (page <= sizes.length ? listItems(sizes[page - 1], 10000 + page * 100) : []);
    const walk = async () => {
      const seen = [];
      for (let skip = 0, n = 1; n > 0; skip += n) {
        const { ids } = await w.get(`/catalog/series/tv-popular/genre=Drama${skip ? "&skip=" + skip : ""}.json`);
        n = ids.length;
        seen.push(...ids);
      }
      return seen;
    };
    const total = sizes.reduce((a, b) => a + b, 0);
    const first = await walk();
    assert.equal(first.length, total);
    assert.equal(new Set(first).size, total);
    // Served from the edge cache: the same sequence.
    assert.deepEqual(await walk(), first);
    // Another data center, cursor missing: may repeat a page, never jumps over one.
    w.store.clear();
    w.calls.length = 0;
    await w.get("/catalog/series/tv-popular/genre=Drama&skip=25.json");
    assert.match(w.calls[0], /[?&]page=3(&|$)/);
  });
});

test("fix 3: AIOStreams outage still publishes catalogs, keeps the schedule and reports the failure", async () => {
  const run = await runScanner("aio-down");
  assert.ok(run.last("prebuilt")?.catalogs["movie:mov-trending"].length > 0);
  assert.ok(run.last("active_snapshot"));
  assert.equal(run.puts.some((p) => p.key.includes("schedule")), false);
  assert.equal(run.puts.some((p) => /:(movie|tv):\d/.test(p.key)), false);
  const hb = run.last("heartbeat");
  assert.equal(hb.error, "AIO_MANIFEST_UNREACHABLE");
  assert.equal(hb.healthy, false);
  assert.equal(hb.publishHealthy, true);
  assert.equal(run.code, 1);
});

test("fix 4: one failed TMDB awards list keeps the stored IDs and is retried soon", async () => {
  const run = await runScanner("awards-partial");
  const doc = run.last(":awards:");
  assert.equal(doc.otherAwardIds.length, 150);
  assert.ok(doc.oscarIds.includes(777));
  assert.equal(doc.complete, false);
});

test("fix 5: a KV write timeout is retried; a lasting one is recorded and fails the run", async () => {
  const [blip, down] = await Promise.all([runScanner("kv-blip"), runScanner("kv-down")]);
  assert.ok(blip.last("active_snapshot"));
  assert.equal(blip.code, 0);
  assert.equal(down.last("active_snapshot"), null);
  assert.equal(down.last("publish_health").partialWriteFailures, 1);
  assert.equal(down.last("publish_health").consecutivePublishFailures, 1);
  assert.equal(down.code, 1);
});

test("fix 6: the Today catalog has the same titles and order cold, cached and prebuilt", async () => {
  await withWorld(async (w) => {
    w.publish("a", "genA");
    w.list = () => listItems(4);
    w.details = (id) => (id === 10001 ? endedShow(id) : airingToday(id, { number_of_episodes: id === 10000 ? 500 : 10 }));
    const cold = await w.get("/catalog/series/tv-today/genre=Drama.json");
    const warm = await w.get("/catalog/series/tv-today/genre=Crime.json");
    assert.deepEqual(cold.ids, ["tt10002", "tt10003", "tt10000"]);
    assert.deepEqual(warm.ids, cold.ids);
  });
  const prebuilt = (await runScanner("ok")).last("prebuilt");
  assert.deepEqual(prebuilt.catalogs["series:tv-today"].map((r) => r.id), ["tt100001"]);
});

test("fix 7: the backup schedule starts a scan before the published snapshot expires", () => {
  const yml = fs.readFileSync(".github/workflows/scanner.yml", "utf8");
  const minutes = yml.match(/cron: "([\d,]+) \* \* \* \*"/)[1].split(",").map(Number);
  const gaps = minutes.map((m, i) => ((minutes[(i + 1) % minutes.length] - m + 60) % 60) || 60);
  assert.ok(DEFAULT_BACKUP_FRESH_MS + Math.max(...gaps) * 60000 <= PREBUILT_MAX_AGE_MS - 15 * 60000);
});

test("blocked titles are not fetched again for every new generation", async () => {
  await withWorld(async (w) => {
    w.publish("a", "genA");
    w.list = () => listItems(20);
    w.details = (id) => ({ ...endedShow(id), production_countries: [{ iso_3166_1: "IN" }] });
    await w.get(SEARCH);
    w.publish("b", "genB");
    w.calls.length = 0;
    await w.get(SEARCH);
    assert.equal(w.calls.length, 1);
  });
});

test("a central entry without a hash neither regresses the badge nor disables the item cache", async () => {
  await withWorld(async (w) => {
    const nowIso = new Date().toISOString();
    w.entries = { 10000: { tmdbId: 10000, season: 1, lastVerifiedEp: 4, highestVerifiedEp: 4, label: null, color: null, verifiedAt: nowIso, updatedAt: nowIso } };
    w.publish("a", "genA");
    w.list = () => listItems(1);
    w.details = airingToday;
    const first = await w.get(SEARCH);
    w.calls.length = 0;
    evictPages(w);
    const second = await w.get(SEARCH);
    assert.deepEqual(second.body.metas, first.body.metas);
    assert.equal(w.calls.length, 1);
  });
});

test("telemetry: rollback reason resets to null, and a wrong cached hash is actually detected", async () => {
  await withWorld(async (w) => {
    const nowIso = new Date().toISOString(), day = riyadhDay();
    w.entries = { 10000: { tmdbId: 10000, season: 1, lastVerifiedEp: 5, highestVerifiedEp: 5, rangeStart: 5, rangeEnd: 5, airDate: day, label: "اليوم ح5", color: "0284c7", stateHash: "aaaa1111", verifiedAt: nowIso, updatedAt: nowIso } };
    const status = async () => (await w.get("/status", { "X-Status-Key": "s" })).body.persistentMetrics;
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 3700000;
      const { body } = await w.get("/status", { "X-Status-Key": "s" });
      assert.equal(body.diagnostics.lastRollbackReason, null);
    } finally { Date.now = realNow; }
    w.publish("a", "genA");
    w.list = () => listItems(1);
    w.details = airingToday;
    await w.get(SEARCH);
    const before = (await status()).posterHashMismatchCount;
    const key = [...w.store.keys()].find((k) => k.includes("/__list-items-v1/"));
    const entry = await w.store.get(key).clone().json();
    Object.values(entry.items)[0].baseStatus.stateHash = "deadbeef";
    w.store.set(key, json(entry));
    evictPages(w);
    await w.get(SEARCH);
    assert.equal((await status()).posterHashMismatchCount, before + 1);
  });
});

test("workflow inputs reach the shell only through env variables", () => {
  const yml = fs.readFileSync(".github/workflows/aio-check.yml", "utf8");
  assert.doesNotMatch(yml.slice(yml.indexOf("run: |")), /\$\{\{/);
});
