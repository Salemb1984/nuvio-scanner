import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { resolveConsistentSnapshot, resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";
import { SNAPSHOT_POINTER_KV_KEY, getSnapshotSlotKeys } from "../src/shared/poster-state.mjs";
import { riyadhDay } from "./helpers/series-world.mjs";

function snapshotKv() {
  const now = new Date().toISOString(), keys = getSnapshotSlotKeys("a");
  return new Map([
    [keys.prebuiltKey, { schema: 1, day: riyadhDay(), generationId: "g1", generatedAt: now, catalogs: {} }],
    [keys.posterStateKey, { schema: 1, generationId: "g1", verifiedAt: now, updatedAt: now, entries: {} }],
    [SNAPSHOT_POINTER_KV_KEY, { schema: 1, activeSlot: "a", generationId: "g1", updatedAt: now }]
  ]);
}

// Cloudflare drops the pending I/O of a request whose client has left, so its promises never
// settle. Another request that waits on one of them hangs for as long as the isolate lives.
test("a request whose client left while loading the snapshot does not block the next ones", async () => {
  resetSnapshotStoreCache();
  const docs = snapshotKv();
  let clientLeft = true;
  const EARLY_KV = { get: (key) => clientLeft && key !== SNAPSHOT_POINTER_KV_KEY ? new Promise(() => {}) : Promise.resolve(structuredClone(docs.get(key) ?? null)) };
  resolveConsistentSnapshot({ EARLY_KV });
  await new Promise((r) => setTimeout(r, 10));
  clientLeft = false;

  const next = await Promise.race([resolveConsistentSnapshot({ EARLY_KV }), new Promise((r) => setTimeout(r, 500, "blocked"))]);
  assert.notEqual(next, "blocked");
  assert.equal(next.generationId, "g1");
  resetSnapshotStoreCache();
});

test("a 503 logs why it happened, without addresses or keys", async () => {
  const original = console.error, lines = [];
  console.error = (line) => lines.push(line);
  try {
    const request = { method: "GET", url: "https://w.dev/manifest.json", headers: { get() { throw new TypeError("I/O on behalf of a different request https://api.example.com/3/tv?api_key=SECRET123 api_key=SECRET123"); } } };
    const res = await worker.fetch(request, {}, { waitUntil() {} });
    assert.equal(res.status, 503);
  } finally { console.error = original; }
  const log = JSON.parse(lines[0]);
  assert.match(log.message, /different request/);
  assert.doesNotMatch(lines[0], /SECRET123|api\.example/);
});
