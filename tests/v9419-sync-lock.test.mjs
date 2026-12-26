import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { validatePrebuiltBundle } from "../src/shared/kv-schema.mjs";
import {
  SNAPSHOT_POINTER_KV_KEY, POSTER_STATE_SCHEMA_VERSION,
  getSnapshotSlotKeys, buildGenerationId, detectConfirmedRangeSplit,
  reconcileSeriesPosterState, applyUnifiedPosterStateToLive, deriveTimeAwareEpisodePresentation
} from "../src/shared/poster-state.mjs";
import {
  resolveConsistentSnapshotFromKv, extractLongTermEpisodeProgress,
  hasEpisodeProgressChanged, mergeEpisodeProgressIntoPosterEntries, updatePublishHealthDoc
} from "../src/shared/snapshot-sync.mjs";
import { resolveConsistentSnapshot, resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";
import { buildSyncDiagnosticReport } from "../src/worker/sync-debug.mjs";

const todayR = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new Date());

function makeSlotPair(slot, genId, day, nowIso, label = "جديد ح15-16", hash = "aaaa1111") {
  const keys = getSnapshotSlotKeys(slot);
  return [
    [keys.prebuiltKey, { schema: 1, day, generationId: genId, slot, generatedAt: nowIso, catalogs: { "movie:mov-trending": [{ id: "tt0133093", type: "movie", name: "The Matrix", posterPath: "/abc.jpg", label, color: "ea580c", stateHash: hash }] } }],
    [keys.posterStateKey, { schema: POSTER_STATE_SCHEMA_VERSION, generationId: genId, slot, verifiedAt: nowIso, updatedAt: nowIso, entries: { "603": { tmdbId: 603, season: 1, lastVerifiedEp: 16, highestVerifiedEp: 16, label, color: "ea580c", stateHash: hash, verifiedAt: nowIso, updatedAt: nowIso } } }]
  ];
}

test("v9.4.21 #1-4 & #6: atomic A/B consistency blocks mixed slots on partial writes, missing component, pointer fail, and gen mismatch", async () => {
  const nowIso = new Date().toISOString(), day = todayR();
  const genA = buildGenerationId(new Date(), "runA"), genB = buildGenerationId(new Date(), "runB");
  assert.notEqual(genA, genB);
  const slotB = getSnapshotSlotKeys("b");
  const basePtr = { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "b", previousSlot: "a", generationId: genB, previousGenerationId: genA, updatedAt: nowIso };

  const kv1 = new Map([[SNAPSHOT_POINTER_KV_KEY, basePtr], ...makeSlotPair("a", genA, day, nowIso), [slotB.prebuiltKey, makeSlotPair("b", genB, day, nowIso)[0][1]]]);
  const r1 = await resolveConsistentSnapshotFromKv((k) => kv1.get(k) ?? null);
  assert.equal(r1.source, "previous"); assert.equal(r1.slot, "a"); assert.equal(r1.prebuilt.generationId, genA); assert.equal(r1.posterState.generationId, genA);

  const kv2 = new Map([[SNAPSHOT_POINTER_KV_KEY, basePtr], ...makeSlotPair("a", genA, day, nowIso), [slotB.posterStateKey, makeSlotPair("b", genB, day, nowIso)[1][1]]]);
  const r2 = await resolveConsistentSnapshotFromKv((k) => kv2.get(k) ?? null);
  assert.equal(r2.source, "previous"); assert.equal(r2.slot, "a"); assert.equal(r2.prebuilt.generationId, genA); assert.equal(r2.posterState.generationId, genA);

  const kv3 = new Map([[SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "a", previousSlot: null, generationId: genA, updatedAt: nowIso }], ...makeSlotPair("a", genA, day, nowIso), ...makeSlotPair("b", genB, day, nowIso)]);
  const r3 = await resolveConsistentSnapshotFromKv((k) => kv3.get(k) ?? null);
  assert.equal(r3.source, "active"); assert.equal(r3.slot, "a");

  const kv4 = new Map([[SNAPSHOT_POINTER_KV_KEY, basePtr], ...makeSlotPair("a", genA, day, nowIso), ...makeSlotPair("b", "20261225-999999-wrong", day, nowIso)]);
  const r4 = await resolveConsistentSnapshotFromKv((k) => kv4.get(k) ?? null);
  assert.equal(r4.source, "previous"); assert.equal(r4.slot, "a"); assert.ok(r4.rollbackReason.includes("generation_mismatch"));
});

test("v9.4.21 #5 & #7-8: generation-bound Edge cache bypasses stale A, 4-catalog same-run split blocked, and outage recovery works", async () => {
  resetSnapshotStoreCache();
  const nowIso = new Date().toISOString(), day = todayR();
  const genA = buildGenerationId(new Date(), "edgeA"), genB = buildGenerationId(new Date(), "edgeB");
  const edgeMap = new Map();
  const mockCache = { async match(req) { const r = edgeMap.get(req.url); return r ? r.clone() : null; }, async put(req, res) { edgeMap.set(req.url, res.clone()); } };
  const kv = new Map([[SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "a", previousSlot: null, generationId: genA, updatedAt: nowIso }], ...makeSlotPair("a", genA, day, nowIso), ...makeSlotPair("b", genB, day, nowIso, "اليوم ح17-18", "bbbb2222")]);
  const env = { EARLY_KV: { async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; } } };
  assert.equal((await resolveConsistentSnapshot(env, mockCache)).generationId, genA);
  kv.set(SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "b", previousSlot: "a", generationId: genB, previousGenerationId: genA, updatedAt: nowIso });
  assert.equal((await resolveConsistentSnapshot(env, mockCache)).generationId, genB);

  const nowMs = Date.parse("2026-12-25T10:00:00.000Z");
  let entry = reconcileSeriesPosterState(null, { tmdbId: 901, season: 1, lastVerifiedEp: 16, rangeStart: 15, rangeEnd: 16, airDate: "2026-12-24", label: "جديد ح15-16", color: "ea580c", isDynamic: true }, { nowMs: nowMs - 3600000, todayStr: "2026-12-25", sourceState: "ok" }).entry;
  const splitSeason = { episodes: [{ episode_number: 15, air_date: "2026-12-23" }, { episode_number: 16, air_date: "2026-12-24" }] };
  const cand16 = { tmdbId: 901, season: 1, lastVerifiedEp: 16, rangeStart: 16, rangeEnd: 16, airDate: "2026-12-24", label: "جديد ح16", color: "ea580c", isDynamic: true };
  for (let i = 0; i < 4; i++) {
    const sp = detectConfirmedRangeSplit(entry, splitSeason, 16, 16, "2026-12-24", { currentGenerationId: genA, nowMs });
    assert.equal(sp.confirmed, false);
    entry = reconcileSeriesPosterState(entry, cand16, { nowMs, todayStr: "2026-12-25", sourceState: "ok", rangeSplitConfirmed: sp.confirmed, pendingRangeSplitKey: sp.splitKey, pendingRangeSplit: sp.pendingRangeSplit }).entry;
    assert.equal(entry.label, "جديد ح15-16");
  }
  assert.equal(detectConfirmedRangeSplit(entry, splitSeason, 16, 16, "2026-12-24", { currentGenerationId: genB, nowMs: nowMs + 1800000 }).confirmed, true);

  const out = reconcileSeriesPosterState(entry, null, { nowMs: nowMs + 1800000, todayStr: "2026-12-25", sourceState: "source_error" });
  assert.equal(out.decision, "preserved_on_source_error");
  assert.equal(reconcileSeriesPosterState(out.entry, { tmdbId: 901, season: 1, lastVerifiedEp: 17, rangeStart: 17, rangeEnd: 17, airDate: "2026-12-25", label: "اليوم ح17", color: "0284c7", isDynamic: true }, { nowMs: nowMs + 3600000, todayStr: "2026-12-25", sourceState: "ok" }).entry.label, "اليوم ح17");

  const h1 = updatePublishHealthDoc(null, { published: false, partialFailure: true, reason: "partial_slot_write", nowIso });
  const h2 = updatePublishHealthDoc(h1, { published: true, generationId: genB, slot: "b", nowIso });
  assert.equal(h1.partialWriteFailures, 1); assert.equal(h2.consecutivePublishFailures, 0); assert.equal(h2.lastSuccessfulRecoveryAt, nowIso);
});

test("v9.4.21 #9-12: Riyadh midnight rollover, 45d hiatus long-term progress, S1->S2 hash, JPEG/SVG parity, /debug/sync & X-Nuvio headers", async () => {
  assert.equal(validatePrebuiltBundle({ schema: 1, day: "2026-12-25", generatedAt: "2026-12-25T20:55:00.000Z", catalogs: {} }, "2026-12-26", Date.parse("2026-12-25T21:05:00.000Z")), true);
  assert.equal(deriveTimeAwareEpisodePresentation({ label: "اليوم ح15-16", color: "0284c7", airDate: "2026-12-25", rangeStart: 15, rangeEnd: 16, lastVerifiedEp: 16 }, "2026-12-26").entry.label, "جديد ح15-16");

  const prog = extractLongTermEpisodeProgress({ "601": { season: 1, highestVerifiedEp: 16, rangeStart: 15, rangeEnd: 16, airDate: "2026-12-01", verifiedAt: "2026-12-01T12:00:00.000Z" } });
  assert.equal(hasEpisodeProgressChanged({}, prog), true); assert.equal(hasEpisodeProgressChanged(prog, prog), false);
  const restored = mergeEpisodeProgressIntoPosterEntries({}, prog);
  assert.equal(reconcileSeriesPosterState(restored["601"], { tmdbId: 601, season: 1, lastVerifiedEp: 6, rangeStart: 5, rangeEnd: 6, airDate: "2027-01-15", label: "جديد ح5-6", color: "ea580c", isDynamic: true }, { nowMs: Date.parse("2027-01-15T12:00:00.000Z"), todayStr: "2027-01-15", sourceState: "ok" }).entry.label, "مستمر");

  const s1 = reconcileSeriesPosterState(null, { tmdbId: 77, season: 1, lastVerifiedEp: 10, label: "جديد ح10", color: "ea580c", airDate: "2026-12-24" }, { nowMs: Date.parse("2026-12-24T12:00:00.000Z"), todayStr: "2026-12-24", sourceState: "ok" }).entry;
  const s2 = applyUnifiedPosterStateToLive({ label: "جديد ح10", pillColor: "ea580c", textColor: "ea580c", season: 2, lastVerifiedEp: 10, airDate: "2026-12-24" }, s1, { id: 77 }, { nowMs: Date.parse("2026-12-25T12:00:00.000Z"), todayStr: "2026-12-25" });
  assert.notEqual(s2.stateHash, s1.stateHash);

  const nowIso = new Date().toISOString(), day = todayR(), gen = buildGenerationId(new Date(), "hdr1");
  const syncRep = await buildSyncDiagnosticReport({
    rawId: "603", apiKey: "k", env: {}, workerOrigin: "https://nuvio-s.workers.dev",
    fetchTmdbJson: async (u) => u.includes("/season/") ? { episodes: [{ episode_number: 16, air_date: day }] } : { id: 603, name: "Show", status: "Returning Series", poster_path: "/p.jpg", external_ids: { imdb_id: "tt0133093" }, last_episode_to_air: { season_number: 1, episode_number: 16, air_date: day } },
    determineLiveStatus: async () => ({ label: "اليوم ح16", pillColor: "0284c7", textColor: "0284c7", season: 1, lastVerifiedEp: 16, airDate: day }),
    resolveSnapshot: async () => ({ consistent: true, source: "active", slot: "b", generationId: gen, prebuilt: { day, generationId: gen, catalogs: {} }, posterState: { generationId: gen, entries: {} } }),
    buildBannerUrl: (wo, ev, img, lbl, col, sec, hash, fmt) => `${wo}/art1/poster.${fmt === "jpeg" ? "jpg" : "svg"}?v=${hash}`, todayStr: day
  });
  assert.equal(syncRep.report.allPathsSynced, true);
  assert.equal(syncRep.report.paths.find((p) => p.route === "poster_ipad_jpeg").stateHash, syncRep.report.paths.find((p) => p.route === "poster_tv_svg").stateHash);

  resetSnapshotStoreCache();
  const kv = new Map([[SNAPSHOT_POINTER_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: "b", previousSlot: null, generationId: gen, updatedAt: nowIso }], ...makeSlotPair("b", gen, day, nowIso)]);
  const res = await worker.fetch(new Request("https://nuvio-s.workers.dev/catalog/movie/mov-trending.json"), { TMDB_API_KEY: "k", EARLY_KV: { async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; } } }, { waitUntil() {} });
  assert.equal(res.status, 200); assert.equal(res.headers.get("X-Nuvio-Generation"), gen); assert.equal(res.headers.get("X-Nuvio-Slot"), "B");
});
