import { PREBUILT_KV_KEY, LOCK_NAMESPACE } from "./constants.mjs";
import { validatePrebuiltBundle } from "./kv-schema.mjs";
import { releaseDay } from "./calendar.mjs";
import {
  POSTER_STATE_KV_KEY, SNAPSHOT_POINTER_KV_KEY, POSTER_STATE_SCHEMA_VERSION,
  getSnapshotSlotKeys, selectNextSnapshotSlot, validateSnapshotPointer, validatePosterStateBundle
} from "./poster-state.mjs";

export const EPISODE_PROGRESS_KV_KEY = `${LOCK_NAMESPACE}:episode_progress:v1`;
export const EPISODE_PROGRESS_TTL_SEC = 365 * 86400;
export const PUBLISH_HEALTH_KV_KEY = `${LOCK_NAMESPACE}:publish_health:v1`;
export const DEFAULT_SERVING_STALE_MS = 90 * 60 * 1000;

export async function resolveConsistentSnapshotFromKv(
  kvGetJson,
  { nowMs = Date.now(), todayStr = releaseDay(new Date(nowMs)), preloadedPointer = undefined } = {}
) {
  if (typeof kvGetJson !== "function") {
    return { consistent: false, source: "none", slot: null, generationId: null, prebuilt: null, posterState: null, pointer: null, rollbackReason: "no_kv" };
  }
  let pointerRaw = null;
  if (preloadedPointer !== undefined) pointerRaw = preloadedPointer;
  else { try { pointerRaw = await kvGetJson(SNAPSHOT_POINTER_KV_KEY); } catch {} }
  const hasPointer = Boolean(pointerRaw && typeof pointerRaw === "object");
  const pointer = validateSnapshotPointer(pointerRaw, nowMs) ? pointerRaw : null;

  const trySlot = async (slot, expectedGen) => {
    const keys = getSnapshotSlotKeys(slot);
    const [prebuilt, posterState] = await Promise.all([
      Promise.resolve().then(() => kvGetJson(keys.prebuiltKey)).catch(() => null),
      Promise.resolve().then(() => kvGetJson(keys.posterStateKey)).catch(() => null)
    ]);
    const prebuiltValid = validatePrebuiltBundle(prebuilt, todayStr, nowMs);
    const posterValid = validatePosterStateBundle(posterState, nowMs);
    if (!prebuiltValid && !posterValid) return { ok: false, reason: `slot_${slot}_both_invalid` };
    if (!prebuiltValid) return { ok: false, reason: `slot_${slot}_missing_or_invalid_prebuilt` };
    if (!posterValid) return { ok: false, reason: `slot_${slot}_missing_or_invalid_poster_state` };
    const pGen = prebuilt.generationId || null;
    const sGen = posterState.generationId || null;
    if (pGen !== sGen) return { ok: false, reason: `slot_${slot}_generation_mismatch_pair` };
    if (expectedGen && pGen !== expectedGen) return { ok: false, reason: `slot_${slot}_generation_mismatch_pointer` };
    return { ok: true, slot, generationId: pGen || expectedGen || null, prebuilt, posterState };
  };

  let rollbackReason = null;
  if (pointer) {
    const activeRes = await trySlot(pointer.activeSlot, pointer.generationId);
    if (activeRes.ok) {
      return { consistent: true, source: "active", slot: activeRes.slot, generationId: activeRes.generationId, prebuilt: activeRes.prebuilt, posterState: activeRes.posterState, pointer, rollbackReason: null };
    }
    rollbackReason = activeRes.reason;
    if (pointer.previousSlot && pointer.previousSlot !== pointer.activeSlot) {
      const prevRes = await trySlot(pointer.previousSlot, pointer.previousGenerationId || null);
      if (prevRes.ok) {
        return { consistent: true, source: "previous", slot: prevRes.slot, generationId: prevRes.generationId, prebuilt: prevRes.prebuilt, posterState: prevRes.posterState, pointer, rollbackReason };
      }
      rollbackReason = `${rollbackReason};${prevRes.reason}`;
    }
    return { consistent: false, source: "none", slot: null, generationId: null, prebuilt: null, posterState: null, pointer, rollbackReason };
  }

  const [legacyPrebuilt, legacyPosterState] = await Promise.all([
    Promise.resolve().then(() => kvGetJson(PREBUILT_KV_KEY)).catch(() => null),
    Promise.resolve().then(() => kvGetJson(POSTER_STATE_KV_KEY)).catch(() => null)
  ]);
  const lp = validatePrebuiltBundle(legacyPrebuilt, todayStr, nowMs);
  const ls = validatePosterStateBundle(legacyPosterState, nowMs);
  if (lp && ls) return { consistent: true, source: "legacy", slot: "legacy", generationId: legacyPrebuilt.generationId || legacyPosterState.generationId || "legacy", prebuilt: legacyPrebuilt, posterState: legacyPosterState, pointer: null, rollbackReason: hasPointer ? "expired_pointer_legacy_fallback" : null };
  if (lp && !hasPointer) return { consistent: true, source: "legacy_prebuilt_only", slot: "legacy", generationId: legacyPrebuilt.generationId || "legacy", prebuilt: legacyPrebuilt, posterState: null, pointer: null, rollbackReason: null };
  if (ls && !hasPointer) return { consistent: true, source: "legacy_poster_only", slot: "legacy", generationId: legacyPosterState.generationId || "legacy", prebuilt: null, posterState: legacyPosterState, pointer: null, rollbackReason: null };
  return { consistent: false, source: "none", slot: null, generationId: null, prebuilt: null, posterState: null, pointer: null, rollbackReason: hasPointer ? "expired_pointer_no_valid_fallback" : "no_snapshot_available" };
}

export function selectRecoverySafeNextSlot(consistentSnap) {
  const recoveredSlot = (consistentSnap?.slot === "a" || consistentSnap?.slot === "b") ? consistentSnap.slot : null;
  const recoveredGenId = consistentSnap?.consistent ? (consistentSnap.generationId || null) : null;
  if (recoveredSlot) {
    return { nextSlot: selectNextSnapshotSlot({ activeSlot: recoveredSlot }), protectedSlot: recoveredSlot, protectedGenerationId: recoveredGenId };
  }
  const ptr = consistentSnap?.pointer || null;
  return {
    nextSlot: selectNextSnapshotSlot(ptr),
    protectedSlot: (ptr?.activeSlot === "a" || ptr?.activeSlot === "b") ? ptr.activeSlot : null,
    protectedGenerationId: ptr?.generationId || null
  };
}

export function classifyServingHealth(consistentSnap, { publishedThisRun = false, isPartial = false, isUnreadable = false, nowMs = Date.now(), staleAgeMs = DEFAULT_SERVING_STALE_MS } = {}) {
  if (publishedThisRun) return { servingHealthy: true, servingState: isPartial ? "degraded" : "healthy", ageMs: 0 };
  // The server may be serving it all the same: this run just cannot tell.
  if (isUnreadable) return { servingHealthy: false, servingState: "unknown", ageMs: null };
  if (!consistentSnap || !consistentSnap.consistent || !consistentSnap.prebuilt) {
    return { servingHealthy: false, servingState: "unavailable", ageMs: null };
  }
  const ts = consistentSnap.prebuilt.generatedAt ? Date.parse(consistentSnap.prebuilt.generatedAt) : NaN;
  const ageMs = Number.isFinite(ts) ? Math.max(0, nowMs - ts) : null;
  if (ageMs !== null && ageMs > staleAgeMs) return { servingHealthy: false, servingState: "stale", ageMs };
  if (consistentSnap.source === "previous") return { servingHealthy: true, servingState: "degraded", ageMs };
  return { servingHealthy: true, servingState: "healthy", ageMs };
}

export function extractLongTermEpisodeProgress(entries = {}) {
  const out = {};
  for (const [id, e] of Object.entries(entries || {})) {
    if (!e || typeof e !== "object") continue;
    const ep = Number(e.episodeProgress?.highestVerifiedEp ?? e.highestVerifiedEp ?? e.lastVerifiedEp ?? 0);
    const season = Number(e.episodeProgress?.season ?? e.highestVerifiedSeason ?? e.season ?? 0);
    if (!Number.isInteger(ep) || ep <= 0) continue;
    out[String(id)] = {
      season: Number.isInteger(season) && season > 0 ? season : 1,
      highestVerifiedEp: ep,
      rangeStart: e.episodeProgress?.rangeStart ?? e.highestVerifiedRangeStart ?? e.rangeStart ?? ep,
      rangeEnd: e.episodeProgress?.rangeEnd ?? e.highestVerifiedRangeEnd ?? e.rangeEnd ?? ep,
      airDate: e.episodeProgress?.airDate || e.highestVerifiedAirDate || e.airDate || null,
      verifiedAt: e.episodeProgress?.verifiedAt || e.verifiedAt || e.updatedAt || null
    };
  }
  return out;
}

export function hasEpisodeProgressChanged(prevMap = {}, nextMap = {}) {
  const pk = Object.keys(prevMap || {}), nk = Object.keys(nextMap || {});
  if (pk.length !== nk.length) return true;
  for (const k of nk) {
    const a = prevMap[k], b = nextMap[k];
    if (!a || !b) return true;
    if (a.season !== b.season || a.highestVerifiedEp !== b.highestVerifiedEp || a.rangeStart !== b.rangeStart || a.rangeEnd !== b.rangeEnd || a.airDate !== b.airDate) return true;
  }
  return false;
}

export function mergeEpisodeProgressIntoPosterEntries(posterEntries = {}, progressEntries = {}) {
  const merged = { ...(posterEntries || {}) };
  for (const [id, p] of Object.entries(progressEntries || {})) {
    if (!p || !Number.isInteger(Number(p.highestVerifiedEp)) || Number(p.highestVerifiedEp) <= 0) continue;
    const cur = merged[id];
    const curEp = Number(cur?.episodeProgress?.highestVerifiedEp ?? cur?.highestVerifiedEp ?? 0);
    const curSeason = Number(cur?.episodeProgress?.season ?? cur?.highestVerifiedSeason ?? cur?.season ?? 0);
    if (!cur) {
      merged[id] = {
        tmdbId: Number(id) || id, season: p.season || 1, lastVerifiedEp: p.highestVerifiedEp,
        highestVerifiedEp: p.highestVerifiedEp, highestVerifiedSeason: p.season || 1,
        highestVerifiedRangeStart: p.rangeStart ?? p.highestVerifiedEp, highestVerifiedRangeEnd: p.rangeEnd ?? p.highestVerifiedEp,
        highestVerifiedAirDate: p.airDate || null, displayEpisode: null, rangeStart: null, rangeEnd: null,
        label: null, color: null, verificationStatus: "verified",
        verifiedAt: p.verifiedAt || new Date().toISOString(), updatedAt: p.verifiedAt || new Date().toISOString(),
        episodeProgress: { ...p }, posterPresentation: null
      };
    } else if ((p.season || 1) > curSeason || ((p.season || 1) === curSeason && p.highestVerifiedEp > curEp)) {
      merged[id] = {
        ...cur, highestVerifiedEp: p.highestVerifiedEp, highestVerifiedSeason: p.season || 1,
        highestVerifiedRangeStart: p.rangeStart ?? p.highestVerifiedEp, highestVerifiedRangeEnd: p.rangeEnd ?? p.highestVerifiedEp,
        highestVerifiedAirDate: p.airDate || cur.highestVerifiedAirDate || null, episodeProgress: { ...p }
      };
    }
  }
  return merged;
}

export function updatePublishHealthDoc(prevDoc, outcome = {}) {
  const nowIso = outcome.nowIso || new Date().toISOString();
  const prev = prevDoc && typeof prevDoc === "object" ? prevDoc : {};
  const published = Boolean(outcome.published);
  const prevConsec = Number(prev.consecutivePublishFailures || 0);
  return {
    schema: POSTER_STATE_SCHEMA_VERSION,
    lastAttemptAt: nowIso,
    lastSuccessfulPublishAt: published ? nowIso : (prev.lastSuccessfulPublishAt || null),
    lastPublishedGenerationId: published ? (outcome.generationId || null) : (prev.lastPublishedGenerationId || null),
    lastPublishedSlot: published ? (outcome.slot || null) : (prev.lastPublishedSlot || null),
    consecutivePublishFailures: published ? 0 : (prevConsec + 1),
    partialWriteFailures: Number(prev.partialWriteFailures || 0) + (outcome.partialFailure ? 1 : 0),
    pointerWriteFailures: Number(prev.pointerWriteFailures || 0) + (outcome.pointerFailure ? 1 : 0),
    lastFailureReason: published ? null : (outcome.reason || "publish_failed"),
    lastSuccessfulRecoveryAt: (published && prevConsec > 0) ? nowIso : (prev.lastSuccessfulRecoveryAt || null)
  };
}
