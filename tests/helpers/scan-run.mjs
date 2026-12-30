import "./scanner-mock.mjs";
import { SNAPSHOT_POINTER_KV_KEY, getSnapshotSlotKeys } from "../../src/shared/poster-state.mjs";
import { resolveConsistentSnapshotFromKv } from "../../src/shared/snapshot-sync.mjs";

export const POINTER = SNAPSHOT_POINTER_KV_KEY, SLOT_A = getSnapshotSlotKeys("a"), SLOT_B = getSnapshotSlotKeys("b");
export const CORE_LISTS = ["movie:mov-trending", "movie:mov-popular", "movie:mov-new", "movie:mov-now", "series:tv-trending", "series:tv-popular", "series:tv-today", "series:tv-now"];
export const riyadhDay = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(ms);
export const json = (data, status = 200) => Response.json(data, { status });
const respond = globalThis.fetch;
const RealDate = Date, realSetTimeout = globalThis.setTimeout;

// The documents of a published snapshot in slot A, with one old title in every core list.
export function publishedInA(now, { ageMs = 30 * 60000, lists = CORE_LISTS, day = riyadhDay(now - ageMs), ...bundle } = {}) {
  const at = new RealDate(now - ageMs).toISOString(), common = { schema: 1, generationId: "old", updatedAt: at };
  const row = (key) => ({ id: "tt-old-" + key, type: key.split(":")[0], name: "Old", posterPath: "/old.jpg", label: "متوفر", color: "059669" });
  return new Map([
    [POINTER, { ...common, activeSlot: "a" }],
    [SLOT_A.prebuiltKey, { ...common, generatedAt: at, day, catalogs: Object.fromEntries(lists.map((key) => [key, [row(key)]])), ...bundle }],
    [SLOT_A.posterStateKey, { ...common, entries: {} }]
  ]);
}

let runs = 0;
// One whole scanner run over `kv`, a Map that keeps what the run writes. `intercept(url, init, key)`
// may answer a request in place of the usual fake services. `now` moves the clock.
export async function runScan({ kv = new Map(), now = RealDate.now(), intercept = () => null } = {}) {
  const prev = { env: process.env, fetch: globalThis.fetch, log: console.log, warn: console.warn, code: process.exitCode };
  const writes = [], warnings = [], shift = now - RealDate.now();
  try {
    process.env = { TMDB_API_KEY: "k", CF_ACCOUNT_ID: "a", CF_API_TOKEN: "t", CF_KV_NAMESPACE_ID: "n", AIOSTREAMS_URL: "https://aio.test" };
    process.exitCode = 0;
    console.log = () => {};
    console.warn = (line) => warnings.push(String(line));
    globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.min(ms, 5), ...args); // retries need no real wait
    if (shift) globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [RealDate.now() + shift])); }
      static now() { return RealDate.now() + shift; }
    };
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input), key = decodeURIComponent(url.pathname.split("/values/")[1] || "");
      const answer = intercept(url, init, key);
      if (answer) return answer;
      if (key && init.method === "PUT") { kv.set(key, JSON.parse(init.body)); writes.push(key); }
      else if (key && kv.has(key)) return typeof kv.get(key) === "string" ? new Response(kv.get(key)) : json(kv.get(key));
      return respond(input, init);
    };
    const { main } = await import(`../../scanner.mjs?run=${++runs}`);
    await main();
    const snap = await resolveConsistentSnapshotFromKv((k) => kv.get(k) ?? null, { nowMs: now });
    return { kv, writes, warnings, snap, exitCode: process.exitCode, published: writes.includes(POINTER), heartbeat: [...kv].find(([key]) => key.endsWith(":heartbeat"))[1] };
  } finally {
    process.env = prev.env;
    process.exitCode = prev.code;
    globalThis.Date = RealDate;
    globalThis.setTimeout = realSetTimeout;
    Object.assign(globalThis, { fetch: prev.fetch });
    Object.assign(console, { log: prev.log, warn: prev.warn });
  }
}
