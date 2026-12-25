import { resolveConsistentSnapshotFromKv } from "../shared/snapshot-sync.mjs";
import { validateSnapshotPointer, SNAPSHOT_POINTER_KV_KEY, validatePosterStateBundle } from "../shared/poster-state.mjs";
import { validatePrebuiltBundle } from "../shared/kv-schema.mjs";
import { releaseDay } from "../shared/calendar.mjs";

let _snapMem = { kvRef: null, day: null, key: null, snap: null, expiresAt: 0 };
let _snapInflight = null;

export function resetSnapshotStoreCache() {
  _snapMem = { kvRef: null, day: null, key: null, snap: null, expiresAt: 0 };
  _snapInflight = null;
}

export async function readActiveSnapshotPointer(env) {
  if (!env?.EARLY_KV) return null;
  try {
    const doc = await env.EARLY_KV.get(SNAPSHOT_POINTER_KV_KEY, { type: "json" });
    return validateSnapshotPointer(doc) ? doc : null;
  } catch { return null; }
}

export async function resolveConsistentSnapshot(env, cache = null, ctx = null, callbacks = {}) {
  if (!env?.EARLY_KV) {
    return { consistent: false, source: "none", slot: null, generationId: null, prebuilt: null, posterState: null, pointer: null, rollbackReason: "no_kv" };
  }
  const nowMs = Date.now();
  const todayStr = releaseDay(new Date(nowMs));
  const pointer = await readActiveSnapshotPointer(env);
  const pointerTag = pointer ? `${pointer.activeSlot}:${pointer.generationId}` : "legacy";

  if (_snapMem.kvRef === env.EARLY_KV && _snapMem.day === todayStr && _snapMem.key === pointerTag && _snapMem.snap && nowMs < _snapMem.expiresAt) {
    return _snapMem.snap;
  }
  if (_snapInflight && _snapInflight.kvRef === env.EARLY_KV && _snapInflight.key === pointerTag && _snapInflight.day === todayStr) {
    return _snapInflight.promise;
  }

  const edgeReq = new Request(`https://nuvio-edge-cache.internal/v9419/consistent-snapshot/${encodeURIComponent(pointerTag)}/${todayStr}`);
  const promise = (async () => {
    if (cache && pointer) {
      try {
        const hit = await cache.match(edgeReq);
        if (hit?.ok) {
          const cached = await hit.json();
          if (cached?.consistent && cached.generationId === pointer.generationId && validatePrebuiltBundle(cached.prebuilt, todayStr, nowMs) && validatePosterStateBundle(cached.posterState, nowMs)) {
            _snapMem = { kvRef: env.EARLY_KV, day: todayStr, key: pointerTag, snap: cached, expiresAt: Date.now() + 30000 };
            return cached;
          }
        }
      } catch {}
    }

    const kvGetJson = (k) => env.EARLY_KV.get(k, { type: "json" }).catch(() => null);
    const snap = await resolveConsistentSnapshotFromKv(kvGetJson, { nowMs, todayStr });

    if (snap.rollbackReason && typeof callbacks.onRollback === "function") callbacks.onRollback(snap.rollbackReason, snap);
    if (snap.rollbackReason?.includes("generation_mismatch") && typeof callbacks.onGenerationMismatch === "function") callbacks.onGenerationMismatch(snap.rollbackReason);

    _snapMem = { kvRef: env.EARLY_KV, day: todayStr, key: pointerTag, snap, expiresAt: Date.now() + 30000 };

    if (cache && snap.consistent && snap.source === "active" && snap.generationId) {
      try {
        const resp = new Response(JSON.stringify(snap), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=120" } });
        const putP = cache.put(edgeReq, resp).catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(putP); else await putP;
      } catch {}
    }
    return snap;
  })();

  _snapInflight = { kvRef: env.EARLY_KV, key: pointerTag, day: todayStr, promise };
  try { return await promise; } finally {
    if (_snapInflight?.promise === promise) _snapInflight = null;
  }
}

export async function readPosterStateFromSnapshot(env, cache, ctx = null, onFallback = null) {
  const snap = await resolveConsistentSnapshot(env, cache, ctx, { onRollback: () => { if (typeof onFallback === "function") onFallback(); } });
  return snap?.posterState || null;
}

export async function readPrebuiltFromActiveSnapshot(env, cache, ctx = null, onFallback = null) {
  const snap = await resolveConsistentSnapshot(env, cache, ctx, { onRollback: () => { if (typeof onFallback === "function") onFallback(); } });
  return snap?.prebuilt || null;
}
