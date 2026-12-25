import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import worker from "../worker.js";
import { PREBUILT_KV_KEY } from "../src/shared/constants.mjs";
import {
  SNAPSHOT_POINTER_KV_KEY, MASS_DROP_GUARD_KV_KEY, POSTER_STATE_SCHEMA_VERSION,
  getSnapshotSlotKeys, selectNextSnapshotSlot, buildGenerationId, validateSnapshotPointer,
  detectConfirmedRangeSplit, evaluateMassDropTransition, reconcileSeriesPosterState,
  applyUnifiedPosterStateToLive, prunePosterStateEntries
} from "../src/shared/poster-state.mjs";

test("v9.4.20 integration: 2-cycle mass-drop guard persists, blocks on errors, and resets on recovery", () => {
  const c1 = evaluateMassDropTransition(null, { entryCount: 20, prevEntryCount: 100, catalogsBuilt: 5, checkedCount: 100, errorCount: 0, nowIso: "2026-12-25T08:00:00.000Z" });
  assert.equal(c1.allowed, false);
  assert.equal(c1.shouldPersistGuard, true);
  assert.equal(c1.nextGuardDoc.consecutiveMassDrops, 1);

  const c2Err = evaluateMassDropTransition(c1.nextGuardDoc, { entryCount: 20, prevEntryCount: 100, catalogsBuilt: 5, checkedCount: 100, errorCount: 30, nowIso: "2026-12-25T08:30:00.000Z" });
  assert.equal(c2Err.allowed, false);

  const c2Ok = evaluateMassDropTransition(c1.nextGuardDoc, { entryCount: 20, prevEntryCount: 100, catalogsBuilt: 5, checkedCount: 100, errorCount: 0, nowIso: "2026-12-25T08:30:00.000Z" });
  assert.equal(c2Ok.allowed, true);
  assert.equal(c2Ok.nextGuardDoc.consecutiveMassDrops, 0);

  const c3 = evaluateMassDropTransition(c2Ok.nextGuardDoc, { entryCount: 22, prevEntryCount: 20, catalogsBuilt: 5, checkedCount: 100, errorCount: 0, nowIso: "2026-12-25T09:00:00.000Z" });
  assert.equal(c3.allowed, true);
  assert.equal(c3.shouldPersistGuard, false);
});

test("v9.4.20 integration: episodeProgress survives natural expiry & 45d hiatus and blocks Day 20 regression", () => {
  const d1 = Date.parse("2026-12-01T12:00:00.000Z"), d8 = Date.parse("2026-12-09T12:00:00.000Z");
  const d20 = Date.parse("2026-12-21T12:00:00.000Z"), d45 = Date.parse("2027-01-15T12:00:00.000Z");

  const s1 = reconcileSeriesPosterState(null, { tmdbId: 601, season: 1, lastVerifiedEp: 16, rangeStart: 15, rangeEnd: 16, airDate: "2026-12-01", label: "اليوم ح15-16", color: "0284c7", isDynamic: true }, { nowMs: d1, todayStr: "2026-12-01", sourceState: "ok" });
  const s8 = reconcileSeriesPosterState(s1.entry, null, { nowMs: d8, todayStr: "2026-12-09", sourceState: "expired" });
  assert.equal(s8.entry.posterPresentation, null);
  assert.equal(s8.entry.episodeProgress.highestVerifiedEp, 16);
  assert.ok(prunePosterStateEntries({ "601": s8.entry }, d20)["601"]);

  const s20 = reconcileSeriesPosterState(s8.entry, { tmdbId: 601, season: 1, lastVerifiedEp: 6, rangeStart: 5, rangeEnd: 6, airDate: "2026-12-21", label: "جديد ح5-6", color: "ea580c", isDynamic: true }, { nowMs: d20, todayStr: "2026-12-21", sourceState: "ok" });
  assert.equal(s20.entry.label, "مستمر");
  const s20Live = applyUnifiedPosterStateToLive({ label: "جديد ح5-6", pillColor: "ea580c", textColor: "ea580c", season: 1, lastVerifiedEp: 6 }, s8.entry, { id: 601, status: "Returning Series" }, { nowMs: d20, todayStr: "2026-12-21" });
  assert.equal(s20Live.label, "مستمر");

  const s45 = reconcileSeriesPosterState(s20.entry, { tmdbId: 601, season: 1, lastVerifiedEp: 18, rangeStart: 17, rangeEnd: 18, airDate: "2027-01-15", label: "اليوم ح17-18", color: "0284c7", isDynamic: true }, { nowMs: d45, todayStr: "2027-01-15", sourceState: "ok" });
  assert.equal(s45.entry.label, "اليوم ح17-18");
});

test("v9.4.20 integration: season hash sync with identical label/color and 2-cycle rangeSplitConfirmed", () => {
  const nowMs = Date.parse("2026-12-25T10:00:00.000Z");
  const s1 = reconcileSeriesPosterState(null, { tmdbId: 707, season: 1, lastVerifiedEp: 16, rangeStart: 16, rangeEnd: 16, airDate: "2026-12-24", label: "جديد ح16", color: "ea580c", isDynamic: true }, { nowMs: nowMs - 86400000, todayStr: "2026-12-24", sourceState: "ok" }).entry;
  const s2Scan = reconcileSeriesPosterState(s1, { tmdbId: 707, season: 2, lastVerifiedEp: 16, rangeStart: 16, rangeEnd: 16, airDate: "2026-12-24", label: "جديد ح16", color: "ea580c", isDynamic: true }, { nowMs, todayStr: "2026-12-25", sourceState: "ok" }).entry;
  const s2Live = applyUnifiedPosterStateToLive({ label: "جديد ح16", pillColor: "ea580c", textColor: "ea580c", season: 2, lastVerifiedEp: 16, rangeStart: 16, rangeEnd: 16, airDate: "2026-12-24" }, s1, { id: 707 }, { nowMs, todayStr: "2026-12-25" });
  assert.notEqual(s2Scan.stateHash, s1.stateHash);
  assert.equal(s2Live.stateHash, s2Scan.stateHash);

  const prevR = reconcileSeriesPosterState(null, { tmdbId: 808, season: 1, lastVerifiedEp: 16, rangeStart: 15, rangeEnd: 16, airDate: "2026-12-24", label: "جديد ح15-16", color: "ea580c", isDynamic: true }, { nowMs: nowMs - 3600000, todayStr: "2026-12-25", sourceState: "ok" }).entry;
  const sData = { episodes: [{ episode_number: 15, air_date: "2026-12-23" }, { episode_number: 16, air_date: "2026-12-24" }] };
  const c16 = { tmdbId: 808, season: 1, lastVerifiedEp: 16, rangeStart: 16, rangeEnd: 16, airDate: "2026-12-24", label: "جديد ح16", color: "ea580c", isDynamic: true };
  const sp1 = detectConfirmedRangeSplit(prevR, sData, 16, 16, "2026-12-24");
  const cyc1 = reconcileSeriesPosterState(prevR, c16, { nowMs, todayStr: "2026-12-25", sourceState: "ok", rangeSplitConfirmed: sp1.confirmed, pendingRangeSplitKey: sp1.splitKey });
  assert.equal(cyc1.entry.label, "جديد ح15-16");
  const sp2 = detectConfirmedRangeSplit(cyc1.entry, sData, 16, 16, "2026-12-24");
  const cyc2 = reconcileSeriesPosterState(cyc1.entry, c16, { nowMs: nowMs + 1800000, todayStr: "2026-12-25", sourceState: "ok", rangeSplitConfirmed: sp2.confirmed, pendingRangeSplitKey: sp2.splitKey });
  assert.equal(cyc2.decision, "range_split_confirmed");
  assert.equal(cyc2.entry.label, "جديد ح16");
});

test("v9.4.20 integration: A/B atomic snapshot slots with generationId and auto-rollback to previous slot", async () => {
  const genA = buildGenerationId(new Date("2026-12-25T17:00:00.000Z"));
  const genB = buildGenerationId(new Date("2026-12-25T17:30:00.000Z"));
  assert.equal(selectNextSnapshotSlot({ activeSlot: "a" }), "b");
  const slotA = getSnapshotSlotKeys("a");
  const nowIso = new Date().toISOString();
  const todayR = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new Date());
  const kvStore = new Map([
    [SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "b", previousSlot: "a", generationId: genB, previousGenerationId: genA, updatedAt: nowIso }],
    [slotA.prebuiltKey, { schema: 1, day: todayR, generationId: genA, generatedAt: nowIso, catalogs: { "movie:mov-trending": [{ id: "tt0133093", type: "movie", name: "The Matrix", posterPath: "/f89U3ADr1oiB1s9GkdPOEpXUk5H.jpg", label: "كلاسيكي", color: "7c3aed", stateHash: "aaaa1111" }] } }],
    [slotA.posterStateKey, { schema: POSTER_STATE_SCHEMA_VERSION, generationId: genA, verifiedAt: nowIso, updatedAt: nowIso, entries: {} }]
  ]);
  assert.equal(validateSnapshotPointer(kvStore.get(SNAPSHOT_POINTER_KV_KEY)), true);
  const env = { STATUS_KEY: "test-secret-key", TMDB_API_KEY: "test-tmdb-key", EARLY_KV: { async get(k) { return kvStore.has(k) ? structuredClone(kvStore.get(k)) : null; } } };
  const catRes = await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/movie/mov-trending.json"), env, { waitUntil() {} });
  assert.equal((await catRes.json()).metas[0].id, "tt0133093");

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    const st = await (await worker.fetch(new Request("https://nuvio-s.workers.dev/status", { headers: { "X-Status-Key": "test-secret-key" } }), env, { waitUntil() {} })).json();
    assert.equal(st.snapshot.activeSlot, "b");
    assert.equal(typeof st.diagnostics.prebuiltCacheHitRatePct, "number");
  } finally { globalThis.fetch = origFetch; }

  const wSrc = fs.readFileSync("worker.js", "utf8"), sSrc = fs.readFileSync("scanner.mjs", "utf8");
  assert.ok(wSrc.includes("readActiveSnapshotPointer") && sSrc.includes("evaluateMassDropTransition") && MASS_DROP_GUARD_KV_KEY.includes("mass_drop") && PREBUILT_KV_KEY.length > 0);
});
