import { PREBUILT_KV_KEY } from "../shared/constants.mjs";
import { validatePrebuiltBundle } from "../shared/kv-schema.mjs";
import { releaseDay } from "../shared/calendar.mjs";
import {
  POSTER_STATE_KV_KEY,
  SNAPSHOT_POINTER_KV_KEY,
  getSnapshotSlotKeys,
  validateSnapshotPointer,
  validatePosterStateBundle
} from "../shared/poster-state.mjs";

let _ptrMem = { kvRef: null, doc: null, expiresAt: 0 };
let _ptrInflight = null;
let _psMem = { kvRef: null, key: null, doc: null, expiresAt: 0 };
let _psInflight = null;

export async function readActiveSnapshotPointer(env, cache, ctx = null) {
  if (!env?.EARLY_KV) return null;
  const nowMs = Date.now();
  if (_ptrMem.kvRef === env.EARLY_KV && nowMs < _ptrMem.expiresAt) return _ptrMem.doc;
  if (_ptrInflight && _ptrInflight.kvRef === env.EARLY_KV) return _ptrInflight.promise;
  const edgeReq = new Request("https://nuvio-edge-cache.internal/v9418/snapshot-pointer");
  const promise = (async () => {
    if (cache) {
      try {
        const hit = await cache.match(edgeReq);
        if (hit?.ok) {
          const doc = await hit.json();
          if (validateSnapshotPointer(doc)) {
            _ptrMem = { kvRef: env.EARLY_KV, doc, expiresAt: Date.now() + 60000 };
            return doc;
          }
        }
      } catch {}
    }
    try {
      const doc = await env.EARLY_KV.get(SNAPSHOT_POINTER_KV_KEY, { type: "json" });
      const valid = validateSnapshotPointer(doc) ? doc : null;
      _ptrMem = { kvRef: env.EARLY_KV, doc: valid, expiresAt: Date.now() + 60000 };
      if (valid && cache) {
        const resp = new Response(JSON.stringify(valid), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" } });
        const putP = cache.put(edgeReq, resp).catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(putP); else await putP;
      }
      return valid;
    } catch { return null; }
  })();
  _ptrInflight = { kvRef: env.EARLY_KV, promise };
  try { return await promise; } finally {
    if (_ptrInflight?.promise === promise) _ptrInflight = null;
  }
}

export async function readPosterStateFromSnapshot(env, cache, ctx = null, onFallback = null) {
  if (!env?.EARLY_KV) return null;
  const pointer = await readActiveSnapshotPointer(env, cache, ctx);
  const tag = pointer ? `${pointer.activeSlot}:${pointer.generationId}` : "legacy";
  const nowMs = Date.now();
  if (_psMem.kvRef === env.EARLY_KV && _psMem.key === tag && _psMem.doc && nowMs < _psMem.expiresAt && validatePosterStateBundle(_psMem.doc, nowMs)) {
    return _psMem.doc;
  }
  if (_psInflight && _psInflight.kvRef === env.EARLY_KV && _psInflight.key === tag) return _psInflight.promise;
  const edgeReq = new Request(`https://nuvio-edge-cache.internal/v9418/poster-state/${encodeURIComponent(tag)}`);
  const promise = (async () => {
    if (cache) {
      try {
        const hit = await cache.match(edgeReq);
        if (hit?.ok) {
          const doc = await hit.json();
          if (validatePosterStateBundle(doc)) {
            _psMem = { kvRef: env.EARLY_KV, key: tag, doc, expiresAt: Date.now() + 60000 };
            return doc;
          }
        }
      } catch {}
    }
    const list = [];
    if (pointer) {
      list.push({ key: getSnapshotSlotKeys(pointer.activeSlot).posterStateKey, gen: pointer.generationId, fb: false });
      if (pointer.previousSlot && pointer.previousSlot !== pointer.activeSlot) {
        list.push({ key: getSnapshotSlotKeys(pointer.previousSlot).posterStateKey, gen: pointer.previousGenerationId || null, fb: true });
      }
    }
    list.push({ key: POSTER_STATE_KV_KEY, gen: null, fb: Boolean(pointer) });
    for (const c of list) {
      try {
        const doc = await env.EARLY_KV.get(c.key, { type: "json" });
        if (!validatePosterStateBundle(doc)) continue;
        if (c.gen && doc.generationId && doc.generationId !== c.gen) continue;
        if (c.fb && typeof onFallback === "function") onFallback();
        _psMem = { kvRef: env.EARLY_KV, key: tag, doc, expiresAt: Date.now() + 60000 };
        if (cache) {
          const resp = new Response(JSON.stringify(doc), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=120" } });
          const putP = cache.put(edgeReq, resp).catch(() => {});
          if (ctx?.waitUntil) ctx.waitUntil(putP); else await putP;
        }
        return doc;
      } catch {}
    }
    return null;
  })();
  _psInflight = { kvRef: env.EARLY_KV, key: tag, promise };
  try { return await promise; } finally {
    if (_psInflight?.promise === promise) _psInflight = null;
  }
}

export async function readPrebuiltFromActiveSnapshot(env, cache, ctx = null, onFallback = null) {
  if (!env?.EARLY_KV) return null;
  const pointer = await readActiveSnapshotPointer(env, cache, ctx);
  const list = [];
  if (pointer) {
    list.push({ key: getSnapshotSlotKeys(pointer.activeSlot).prebuiltKey, gen: pointer.generationId, fb: false });
    if (pointer.previousSlot && pointer.previousSlot !== pointer.activeSlot) {
      list.push({ key: getSnapshotSlotKeys(pointer.previousSlot).prebuiltKey, gen: pointer.previousGenerationId || null, fb: true });
    }
  }
  list.push({ key: PREBUILT_KV_KEY, gen: null, fb: Boolean(pointer) });
  for (const c of list) {
    try {
      const doc = await env.EARLY_KV.get(c.key, { type: "json" });
      if (!validatePrebuiltBundle(doc, releaseDay())) continue;
      if (c.gen && doc.generationId && doc.generationId !== c.gen) continue;
      if (c.fb && typeof onFallback === "function") onFallback();
      return doc;
    } catch {}
  }
  return null;
}
