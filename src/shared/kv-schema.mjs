import { daysBetweenIsoDates } from "./cinemeta-client.mjs";
/**
 * Nuvio Ultimate Cinematic Pro — Explicit KV Schema Validators
 * Protects Worker and Scanner from corrupted, partial, or legacy KV documents.
 */

import {
  MOVIE_FILTER_VER,
  SERIES_LOCK_VER,
  MOVIE_EARLY_VALID_MS,
  SERIES_LOCK_MAX_AGE_MS,
  PREBUILT_MAX_AGE_MS
} from "./constants.mjs";

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

export function validateMovieLock(lock, expectedImdbId, nowMs = Date.now(), isUnreleased = false) {
  if (!isPlainObject(lock)) return false;
  if (lock.status !== "active") return false;
  if (lock.filterVer !== MOVIE_FILTER_VER) return false;
  if (lock.isNewDigital === true) return false;
  if (typeof lock.imdbId !== "string" || !lock.imdbId || lock.imdbId !== expectedImdbId) return false;
  if (typeof lock.updatedAt !== "string") return false;
  const age = nowMs - Date.parse(lock.updatedAt);
  if (!Number.isFinite(age) || age < -60000 || age >= MOVIE_EARLY_VALID_MS) return false;
  if (!Number.isFinite(lock.distinctMatches) || lock.distinctMatches < 2) return false;
  if (isUnreleased && lock.strongSource !== true) return false;
  return true;
}

export function validateSeriesLock(lock, expectedImdbId, expectedSeason, nowMs = Date.now()) {
  if (!isPlainObject(lock)) return false;
  if (lock.status !== "active") return false;
  if (lock.seriesLockVer !== SERIES_LOCK_VER) return false;
  if (lock.season !== expectedSeason) return false;
  if (typeof lock.imdbId !== "string" || !lock.imdbId || lock.imdbId !== expectedImdbId) return false;
  if (!Array.isArray(lock.confirmed) || lock.confirmed.length === 0) return false;
  if (typeof lock.updatedAt !== "string") return false;
  const age = nowMs - Date.parse(lock.updatedAt);
  if (!Number.isFinite(age) || age < -60000 || age >= SERIES_LOCK_MAX_AGE_MS) return false;
  return true;
}

export function validateAwardsDoc(doc) {
  if (!isPlainObject(doc)) return false;
  if (!Array.isArray(doc.oscarIds)) return false;
  if (doc.otherAwardIds !== undefined && !Array.isArray(doc.otherAwardIds)) return false;
  return true;
}

// A list can be older than its bundle: one that TMDB did not answer for is copied from the previous
// bundle, and catalogsFetchedAt says when it was last fetched.
export function prebuiltListMsLeft(bundle, key, nowMs = Date.now()) {
  return Date.parse(bundle?.catalogsFetchedAt?.[key] ?? bundle?.generatedAt) + PREBUILT_MAX_AGE_MS - nowMs;
}
export function isPrebuiltListFresh(bundle, key, nowMs = Date.now()) {
  return prebuiltListMsLeft(bundle, key, nowMs) >= 0;
}

export function validatePrebuiltBundle(doc, expectedDay, nowMs = Date.now(), { midnightGraceMs = 3600000 } = {}) {
  if (!isPlainObject(doc) || doc.schema !== 1 || !isPlainObject(doc.catalogs) || typeof doc.generatedAt !== "string") return false;
  const ts = Date.parse(doc.generatedAt);
  if (!Number.isFinite(ts) || nowMs - ts > PREBUILT_MAX_AGE_MS || ts - nowMs > 300000) return false;
  if (doc.day === expectedDay) return true;
  const riyadhMsOfDay = ((nowMs + 3 * 3600000) % 86400000 + 86400000) % 86400000;
  if (expectedDay && doc.day && riyadhMsOfDay <= midnightGraceMs && daysBetweenIsoDates(expectedDay, doc.day) === 1 && nowMs - ts <= midnightGraceMs) return true;
  return false;
}
