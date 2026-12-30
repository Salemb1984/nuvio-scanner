import test from "node:test";
import assert from "node:assert/strict";
import { POINTER, SLOT_A, SLOT_B, json, publishedInA, runScan } from "./helpers/scan-run.mjs";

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
