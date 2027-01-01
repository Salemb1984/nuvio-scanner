import { POSTER_HISTORY_KV_KEY, SNAPSHOT_POINTER_KV_KEY, MASS_DROP_GUARD_KV_KEY, POSTER_STATE_SCHEMA_VERSION, POSTER_STATE_TTL_SEC, getSnapshotSlotKeys, buildGenerationId, detectConfirmedRangeSplit, evaluateMassDropTransition, deriveTimeAwareEpisodePresentation, getExpectedSeasonEpisodeCount, resolveTodayAnchorAndFloor, buildValidatedSeriesBadge, reconcileSeriesPosterState, appendPosterHistoryEvent, prunePosterHistoryEntries, prunePosterStateEntries } from "./src/shared/poster-state.mjs";
import { EPISODE_PROGRESS_KV_KEY, EPISODE_PROGRESS_TTL_SEC, PUBLISH_HEALTH_KV_KEY, resolveConsistentSnapshotFromKv, selectRecoverySafeNextSlot, classifyServingHealth, extractLongTermEpisodeProgress, hasEpisodeProgressChanged, mergeEpisodeProgressIntoPosterEntries, updatePublishHealthDoc } from "./src/shared/snapshot-sync.mjs";
import { shouldSkipBackupScheduledRun } from "./src/shared/cron-guard.mjs";
import { pathToFileURL } from "node:url";
import {
  SCANNER_VERSION,
  LOCK_NAMESPACE,
  MOVIE_FILTER_VER,
  SERIES_LOCK_VER,
  NEW_DIGITAL_TTL_DAYS,
  AWARDS_KV_KEY,
  PREBUILT_KV_KEY,
  SCHEDULE_KV_KEY as SCHEDULE_KEY,
  MOVIE_WINDOW,
  MOVIE_EARLY_TTL_SEC,
  SERIES_LOCK_TTL_SEC,
  SCAN_BUDGET_MS,
  MAX_FUTURE_DAYS_MOVIE,
  MAX_FUTURE_DAYS_SERIES,
  EXCLUDED_INDIAN_LANGS,
  EXCLUDED_INDIAN_LANGS_PARAM,
  EXCLUDED_TV_GENRES,
  EXCLUDED_TODAY_TV_GENRES,
  GUARANTEED_OSCAR_IDS
} from "./src/shared/constants.mjs";

import {
  releaseDay,
  episodeLabel,
  formatArabicDayMonth,
  isComingDateDue,
  formatArabicComingDate,
  movieCalendar,
  getBatchInfoFromSeason,
  getTrueOfficialAiredEpisodeFromSeason,
  isPureLatinEnglish,
  findArabicTitle,
  isTodayCatalogLabel,
  getTodayCatalogRank,
  resolveArabicOrEnglishOverview
} from "./src/shared/calendar.mjs";

import { isUnwantedWork } from "./src/shared/content-filter.mjs";
import { RAMADAN_CATALOG_ID, beganInRamadan, isRamadanGenre, ramadanListUrl, sortRamadanFirst } from "./src/shared/ramadan.mjs";
import { STORY_QUEUE_KV_KEY, needsArabicStory, shortenStory, storyKey } from "./src/shared/stories.mjs";
import {
  validateMovieLock,
  validateSeriesLock,
  validateAwardsDoc,
  isPrebuiltListFresh
} from "./src/shared/kv-schema.mjs";
import {
  fetchCinemetaSeriesVideos,
  shouldFetchCinemetaForSeriesBadge,
  createPriorSeasonPurgeController,
  buildCinemetaSeriesOverlay
} from "./src/shared/cinemeta-series.mjs";
import { fetchTvMazeSeriesVideos } from "./src/shared/tvmaze-client.mjs";
import { buildSeasonDataFromVideos, shouldScannerRescueSeasonWithTvMaze, mergeSeasonDataWithTvMaze } from "./src/shared/episode-resolver.mjs";

const cinemetaSeriesVideosCache = new Map();
async function getCachedCinemetaSeriesVideos(imdbId) {
  if (!imdbId || !/^tt\d{1,12}$/i.test(imdbId)) return null;
  if (cinemetaSeriesVideosCache.has(imdbId)) return cinemetaSeriesVideosCache.get(imdbId);
  const videos = await fetchCinemetaSeriesVideos(imdbId, 900);
  cinemetaSeriesVideosCache.set(imdbId, videos);
  return videos;
}

const tvMazeSeriesVideosCache = new Map();
async function getCachedTvMazeRescue(details) {
  if (!details || typeof details !== "object") return null;
  const imdbId = details.external_ids?.imdb_id || null;
  const tvdbId = details.external_ids?.tvdb_id || null;
  const cacheKey = imdbId || (tvdbId ? `tvdb:${tvdbId}` : `tmdb:${details.id || ""}`);
  if (!cacheKey || cacheKey === "tmdb:") return null;
  if (tvMazeSeriesVideosCache.has(cacheKey)) {
    return tvMazeSeriesVideosCache.get(cacheKey);
  }
  const res = await fetchTvMazeSeriesVideos({
    imdbId,
    tvdbId,
    baseContentId: imdbId || `tmdb:${details.id}`,
    details,
    cacheTtl: 900,
    maxRetries: 2,
    maxRetryWaitMs: 3000,
    includeMeta: true
  });
  const cached = res ? { videos: res.videos || null, imdbId: res.imdbId || null, show: res.show || null } : null;
  tvMazeSeriesVideosCache.set(cacheKey, cached);
  if (cached?.imdbId && cached.imdbId !== cacheKey) {
    tvMazeSeriesVideosCache.set(cached.imdbId, cached);
  }
  return cached;
}

async function getCachedTvMazeSeasonData(details, seasonNumber) {
  if (!details || !Number.isInteger(seasonNumber) || seasonNumber <= 0) return null;
  const rescue = await getCachedTvMazeRescue(details);
  return buildSeasonDataFromVideos(rescue?.videos || null, seasonNumber);
}

/**
 * Nuvio Ultimate Cinematic Pro — External Scanner v9.4.3 (Modular Production Build)
 * Double-Confirmation Hysteresis (2 hits to activate / 3 misses to purge)
 * Early-Only Movies + Smart Cooldown Schedule + Daily KV Awards + Pre-Built Core & Early Catalogs
 */

const AWARDS_REFRESH_MS = 24 * 3600 * 1000;
const AWARDS_PARTIAL_REFRESH_MS = 2 * 3600 * 1000;
const KV_RETRY_DELAYS_MS = [500, 1500];
const PREBUILT_TTL_SEC = 4 * 3600;
const KV_BULK_KEYS = 100;
const STORY_QUEUE_TTL_SEC = 2 * 3600;
const RAMADAN_KEY = `series:${RAMADAN_CATALOG_ID}`;
const RAMADAN_PAGES = 3;
const MAX_RAMADAN_ROWS = 60;
const DEBUG_LOGS = String(process.env.DEBUG_LOGS || "").toLowerCase() === "true";

const CONFIRM_HITS_REQUIRED = 2;
const MISS_STREAK_TO_PURGE = 3;
const PENDING_LOCK_TTL_SEC = 3 * 3600;

const MOVIE_EARLY_REFRESH_MS = 24 * 3600 * 1000;


const SERIES_LOCK_REFRESH_MS = 6 * 3600 * 1000;

const CONCURRENCY = 2;
const AIO_MIN_GAP_MS = 500;
const MAX_AIO_RETRIES = 2;
const STREAM_TIMEOUT_MS = 25000;
const TMDB_TIMEOUT_MS = 10000;
const MAX_EP_PROBES_PER_SERIES = 10;
const MAX_PRIORITY_HINTS_PER_RUN = 20;
const SCHEDULE_MAX_ITEMS = 2000;
const SCHEDULE_RETENTION_MS = 7 * 86400000;
const MAX_BACKLOG_PER_TYPE = 20;
const HALF_HOUR_MS = 30 * 60000;
// Movies are searched first and may use this share of the time, so series always get a turn.
const MOVIE_SCAN_SHARE = 0.55;
// SCAN_BUDGET_MS may only shorten the search: a longer one would run into GitHub's own limit.
function resolveScanBudgetMs(raw) {
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, SCAN_BUDGET_MS) : SCAN_BUDGET_MS;
}
// One bounded KV document; only complete negative observations may defer a scan.
const scanSchedule = new Map();
let scheduleWritable = true;

function rotationPage(slot) {
  return 2 + ((slot % 5) + 5) % 5;
}
function negativeDelayMs(kind, daysUntil, theatrical = false) {
  if (theatrical || !Number.isFinite(daysUntil) || daysUntil <= 0) return HALF_HOUR_MS;
  if (kind === "movie") return (daysUntil <= 7 ? 1 : daysUntil <= 30 ? 3 : 12) * 3600000;
  return daysUntil <= 7 ? HALF_HOUR_MS : (daysUntil <= 14 ? 1 : 3) * 3600000;
}
function scheduleId(kind, id) { return `${kind}:${id}`; }
function forgetSchedule(kind, id) { scanSchedule.delete(scheduleId(kind,id)); }
function shouldSkipNegative(kind, id, fingerprint, now, force = false) {
  const row = scanSchedule.get(scheduleId(kind,id));
  if (force || !row || row.fingerprint !== fingerprint || row.checkedAt > now || row.nextAt <= now || row.nextAt-row.checkedAt <= HALF_HOUR_MS) return false;
  return true;
}
function rememberNegative(kind, id, fingerprint, now, delay, discovered = true) {
  const key = scheduleId(kind,id);
  const prev = scanSchedule.get(key);
  scanSchedule.set(key, { fingerprint, checkedAt: now, nextAt: now + delay,
    seenAt: discovered ? now : (prev?.seenAt ?? now) });
}
// A search removes a title from the schedule before the answer is known, so the due times are copied first.
const dueSince = new Map(), scannedTitles = new Set();
function rememberDueTitles(now) {
  dueSince.clear();
  scannedTitles.clear();
  for (const [key, row] of scanSchedule) if (row.nextAt <= now) dueSince.set(key, row.nextAt);
}
// A title that got no usable answer: its locks stay as they are, and it still counts as overdue.
function deferTitle(kind, id) {
  stats[kind === "movie" ? "moviesDeferred" : "seriesDeferred"]++;
  scannedTitles.delete(scheduleId(kind, id));
}
function oldestDeferredAgeSec(now) {
  const waiting = [...dueSince].filter(([key]) => !scannedTitles.has(key)).map(([, since]) => since);
  return waiting.length ? Math.round((now - Math.min(...waiting)) / 1000) : 0;
}
function touchDiscovery(kind,id,now) {
  const row = scanSchedule.get(scheduleId(kind,id));
  if (row) row.seenAt = now;
}
function dueBacklog(kind, current, now) {
  return [...scanSchedule.entries()]
    .filter(([key,row]) => key.startsWith(kind+":") && !current.has(key.split(":")[1]) && row.nextAt <= now && now-row.seenAt <= SCHEDULE_RETENTION_MS)
    .sort((a,b) => a[1].nextAt-b[1].nextAt || a[0].localeCompare(b[0]))
    .slice(0,MAX_BACKLOG_PER_TYPE).map(([key]) => key.split(":")[1]);
}
function loadSchedule(doc, now) {
  scanSchedule.clear();
  if (doc === null) return;
  if (doc?.schema !== 1 || !Array.isArray(doc.entries)) throw new Error("Invalid scanner schedule");
  for (const pair of doc.entries.slice(0,SCHEDULE_MAX_ITEMS)) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [key,row] = pair;
    if (!/^(movie|series):\d+$/.test(key) || typeof row?.fingerprint !== "string" || row.fingerprint.length > 4096) continue;
    if (![row.checkedAt,row.nextAt,row.seenAt].every(Number.isFinite) || row.checkedAt > now || row.seenAt > now || row.nextAt < row.checkedAt || row.nextAt-row.checkedAt > 12*3600000 || now-row.seenAt > SCHEDULE_RETENTION_MS) continue;
    scanSchedule.set(key,row);
  }
}
function schedulePayload(now) {
  const entries = [...scanSchedule.entries()].filter(([,r]) => now-r.seenAt <= SCHEDULE_RETENTION_MS)
    .sort((a,b) => b[1].seenAt-a[1].seenAt).slice(0,SCHEDULE_MAX_ITEMS);
  return {schema:1,entries};
}


const ENV = {
  TMDB_API_KEY: (process.env.TMDB_API_KEY || "").trim(),
  CF_ACCOUNT_ID: (process.env.CF_ACCOUNT_ID || "").trim(),
  CF_KV_NAMESPACE_ID: (process.env.CF_KV_NAMESPACE_ID || "").trim(),
  CF_API_TOKEN: (process.env.CF_API_TOKEN || "").trim(),
  AIOSTREAMS_URL: (process.env.AIOSTREAMS_URL || "").trim()
};

function assertEnv() {
  const missing = Object.entries(ENV)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
}

const AIO_BASE_URL = ENV.AIOSTREAMS_URL
  .replace(/\/manifest\.json$/i, "")
  .replace(/\/+$/, "");

const stats = {
  version: SCANNER_VERSION,
  source: "AIOStreams Stable",
  filterVersions: { movie: MOVIE_FILTER_VER, series: SERIES_LOCK_VER },
  startedAt: new Date().toISOString(),
  finishedAt: null,
  durationSec: 0,
  existingKeysFound: 0,
  purgedLegacyLocks: 0,
  purgedStaleLocks: 0,
  hintsCleared: 0,
  moviesScanned: 0,
  moviesSkippedHomeRelease: 0,
  moviesSkippedNegative: 0,
  seriesSkippedNegative: 0,
  moviesNegative: 0,
  seriesNegative: 0,
  digitalLocksRetired: 0,
  movieBacklog: 0,
  seriesBacklog: 0,
  discoveryPage: 0,
  discoveryFailures: 0,
  scheduleReadErrors: 0,
  scheduleWriteErrors: 0,
  scheduleEntries: 0,
  scheduleWrites: 0,
  awardsRefreshed: false,
  prebuiltCatalogs: 0,
  prebuiltItems: 0,
  prebuiltWritten: false,
  publishBlock: null,
  storiesTranslated: 0,
  storiesMissing: 0,
  catalogsFailed: 0,
  catalogsCarried: 0,
  moviesSkippedMetadata: 0,
  moviesDeferred: 0,
  moviesPending: 0,
  moviesMissHeld: 0,
  moviesLockedEarly: 0,
  moviesUnchanged: 0,
  seriesScanned: 0,
  seriesSkippedMetadata: 0,
  seriesDeferred: 0,
  seriesPending: 0,
  seriesMissHeld: 0,
  processingErrors: 0,
  scanCutShort: 0,
  // Seconds per phase, and how long the oldest due title that got no answer has been waiting.
  phaseSec: {},
  oldestDeferredAge: 0,
  seriesLockedEarly: 0,
  seriesUnchanged: 0,
  aioRequests: 0,
  aioRetries: 0,
  aioTimeouts: 0,
  aioErrors: 0,
  aioErrorCodes: {},
  kvWrites: 0,
  kvDeletes: 0
};

const activeSeriesReport = [];
const activeMoviesReport = [];
const liveActiveMovieLocks = new Map();
const liveActiveSeriesLocks = new Map();

function recordAioError(code) {
  stats.aioErrors++;
  stats.aioErrorCodes[code] = (stats.aioErrorCodes[code] || 0) + 1;
}

function sanitizeLogSnippet(text) {
  if (!text) return "";
  return String(text)
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
}

// -------------------- Global AIOStreams Rate-Limit Pacer --------------------

let aioPacerChain = Promise.resolve();
let aioCooldownUntilMs = 0;
// Once this moment passes no title is started, asked again or waited for. Titles without an answer
// are deferred, which never touches their locks.
let scanDeadlineMs = Infinity;
const scanTimeLeftMs = () => scanDeadlineMs - Date.now();

// No wait may outlast the phase: the movies would use up the time of the series.
const waitWithinPhase = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Math.min(ms, scanTimeLeftMs()))));

function waitForAioSlot() {
  const task = aioPacerChain.then(async () => {
    const now = Date.now();
    if (aioCooldownUntilMs > now) await waitWithinPhase(aioCooldownUntilMs - now);
    await waitWithinPhase(AIO_MIN_GAP_MS);
  });
  aioPacerChain = task.catch(() => {});
  return task;
}

function triggerAioCooldown(ms) {
  const target = Date.now() + Math.min(20000, Math.max(1500, ms));
  if (target > aioCooldownUntilMs) aioCooldownUntilMs = target;
}

// -------------------- Cloudflare KV REST API --------------------

function kvBaseUrl() {
  return `https://api.cloudflare.com/client/v4/accounts/${ENV.CF_ACCOUNT_ID}/storage/kv/namespaces/${ENV.CF_KV_NAMESPACE_ID}`;
}

async function kvListKeys(prefix) {
  const keys = [];
  let cursor = "";
  do {
    const url = new URL(`${kvBaseUrl()}/keys`);
    url.searchParams.set("prefix", prefix);
    url.searchParams.set("limit", "1000");
    if (cursor) url.searchParams.set("cursor", cursor);

    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${ENV.CF_API_TOKEN}` },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) {
      throw new Error(`KV list failed (${res.status}): ${await res.text()}`);
    }
    const data = await res.json();
    for (const item of data?.result || []) {
      if (item?.name) keys.push(item.name);
    }
    cursor = data?.result_info?.cursor || "";
  } while (cursor);
  return keys;
}

// Single KV value request with bounded retries on timeouts, 429 and 5xx. PUT/GET of a
// whole value are idempotent, so repeating one is safe. Throws only when every try failed.
async function kvValueRequest(url, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt < KV_RETRY_DELAYS_MS.length;
    try {
      const res = await fetch(url, {
        ...init,
        headers: { Authorization: `Bearer ${ENV.CF_API_TOKEN}`, ...(init.headers || {}) },
        signal: AbortSignal.timeout(10000)
      });
      if (!canRetry || (res.status !== 429 && res.status < 500)) return res;
    } catch (err) {
      if (!canRetry) throw err;
    }
    await new Promise((r) => setTimeout(r, KV_RETRY_DELAYS_MS[attempt]));
  }
}

async function kvGetJson(fullKey, strict = false) {
  try {
    const res = await kvValueRequest(`${kvBaseUrl()}/values/${encodeURIComponent(fullKey)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`KV GET ${res.status}`);
    return await res.json();
  } catch (err) {
    if (strict) throw err;
    return null;
  }
}

// Reads a document that this run may replace. A key that is missing (404) or holds damaged text gives
// null, as it does for the server; one that could not be read is also added to `unreadable`.
async function kvReadPublished(fullKey, unreadable) {
  let text;
  try {
    const res = await kvValueRequest(`${kvBaseUrl()}/values/${encodeURIComponent(fullKey)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`KV GET ${res.status}`);
    text = await res.text();
  } catch {
    unreadable.push(fullKey);
    return null;
  }
  try { return JSON.parse(text); } catch { return null; }
}

// Why nothing may be published in this run. The slot in use is unknown without the pointer, and an
// unread slot looks damaged: writing then could replace the very snapshot that is being served.
function findPublishBlock(unreadable) {
  if (unreadable.includes(SNAPSHOT_POINTER_KV_KEY)) return "pointer_unreadable";
  const slotKeys = ["a", "b"].flatMap((slot) => Object.values(getSnapshotSlotKeys(slot)));
  return unreadable.some((key) => slotKeys.includes(key)) ? "slot_unreadable" : null;
}

// Up to 100 JSON documents at once; a key that does not exist has the value null.
async function kvGetMany(keys) {
  const res = await kvValueRequest(`${kvBaseUrl()}/bulk/get`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keys, type: "json" })
  });
  if (!res.ok) throw new Error(`KV bulk GET ${res.status}`);
  return (await res.json())?.result?.values || {};
}

async function kvPutJson(fullKey, valueObj, expirationTtlSec = null) {
  const url = new URL(`${kvBaseUrl()}/values/${encodeURIComponent(fullKey)}`);
  if (expirationTtlSec && Number.isFinite(expirationTtlSec) && expirationTtlSec >= 60) {
    url.searchParams.set("expiration_ttl", String(Math.round(expirationTtlSec)));
  }
  // Never throws: callers rely on `false` to record the failure (publish health, exit code).
  let failure = null;
  try {
    const res = await kvValueRequest(url.toString(), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(valueObj)
    });
    if (!res.ok) failure = res.status;
  } catch (err) {
    failure = err?.name || "NETWORK_ERROR";
  }
  if (failure !== null) {
    stats.processingErrors++;
    console.warn(`[KV PUT WARN] ${fullKey}: ${failure}`);
    return false;
  }
  stats.kvWrites++;
  return true;
}

async function kvDelete(fullKey) {
  try {
    const res = await fetch(`${kvBaseUrl()}/values/${encodeURIComponent(fullKey)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ENV.CF_API_TOKEN}` },
      signal: AbortSignal.timeout(10000)
    });
    if (res.ok || res.status === 404) {
      stats.kvDeletes++;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// -------------------- Utility & Concurrency --------------------

async function mapWithConcurrency(items, limit, fn, shouldStop = () => false) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length && !shouldStop()) {
      const current = idx++;
      try {
        results[current] = await fn(items[current], current);
      } catch (err) {
        stats.processingErrors++;
        console.warn(`[WORKER ERR] item #${current}`, err?.name || "UNKNOWN");
        results[current] = null;
      }
    }
  }
  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
}

// Searches until `deadlineMs`; whatever is left is counted and waits for the next run.
async function scanUntil(deadlineMs, kind, ids, fn) {
  let started = 0;
  scanDeadlineMs = deadlineMs;
  await mapWithConcurrency(ids, CONCURRENCY, (id) => {
    started++;
    scannedTitles.add(scheduleId(kind, id));
    return fn(id);
  }, () => scanTimeLeftMs() <= 0);
  scanDeadlineMs = Infinity;
  stats.scanCutShort += ids.length - started;
}

async function fetchJsonSafe(url, timeoutMs = TMDB_TIMEOUT_MS, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "User-Agent": `Nuvio-Scanner/${SCANNER_VERSION}` }
      });
      if (res.ok) return await res.json();
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      return null;
    } catch {
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      return null;
    }
  }
  return null;
}

const TRANSIENT_STREAM_ERROR_REGEX =
  /still[ ._-]*searching|timed? ?out|invalid[ ._-]*api|unauthorized|rate[ ._-]*limit|service unavailable|temporarily unavailable|failed to fetch/i;

function isCompleteStreamResponse(data) {
  if (!Array.isArray(data?.streams) || data.error || data.errors?.length) return false;
  if (data.streams.length === 0) return true;

  let playableCount = 0;
  let transientNoticeCount = 0;

  for (const row of data.streams) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const raw = extractStreamText(row);
    if (hasPlayableStreamUrl(row)) {
      playableCount++;
    } else if (TRANSIENT_STREAM_ERROR_REGEX.test(raw)) {
      transientNoticeCount++;
    }
  }

  if (playableCount > 0) return true;
  if (transientNoticeCount > 0) return false;
  return true;
}

async function fetchAioStreams(mediaType, streamId) {
  const url = `${AIO_BASE_URL}/stream/${mediaType}/${encodeURIComponent(streamId)}.json`;
  let lastReason = "UNKNOWN";

  for (let attempt = 0; attempt <= MAX_AIO_RETRIES; attempt++) {
    if (scanTimeLeftMs() > 0) await waitForAioSlot();
    if (scanTimeLeftMs() <= 0) {
      lastReason = "SCAN_TIME_UP";
      break;
    }
    if (attempt > 0) stats.aioRetries++;
    stats.aioRequests++;

    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(STREAM_TIMEOUT_MS, scanTimeLeftMs())))),
        headers: {
          "User-Agent": `Nuvio-Scanner/${SCANNER_VERSION}`,
          "Accept": "application/json"
        }
      });

      if (res.ok) {
        const data = await res.json();
        if (!isCompleteStreamResponse(data)) {
          lastReason = "INCOMPLETE_RESPONSE";
          if (attempt < MAX_AIO_RETRIES) {
            triggerAioCooldown(2000 * (attempt + 1));
            continue;
          }
          break;
        }
        return { fetchOk: true, streams: data.streams };
      }

      if (res.status === 404) {
        lastReason = "HTTP_404";
        break;
      }

      lastReason = `HTTP_${res.status}`;

      if (res.status === 429 || res.status >= 500) {
        const retryAfterRaw = res.headers.get("retry-after");
        const retryAfterSec = retryAfterRaw ? parseInt(retryAfterRaw, 10) : NaN;
        const backoffMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec * 1000
          : (res.status === 429 ? 4000 : 2500) * (attempt + 1);
        triggerAioCooldown(backoffMs);
        if (attempt < MAX_AIO_RETRIES) continue;
      } else {
        break;
      }
    } catch (err) {
      const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
      lastReason = isTimeout ? "TIMEOUT" : "NETWORK_ERROR";
      if (isTimeout) stats.aioTimeouts++;
      if (attempt < MAX_AIO_RETRIES) {
        triggerAioCooldown(2000 * (attempt + 1));
        continue;
      }
    }
  }

  recordAioError(lastReason);
  return { fetchOk: false, streams: [], reason: lastReason };
}

// -------------------- Title & Stream Filtering Engine --------------------

const ROMAN_MAP = new Map([
  ["ii", "2"], ["iii", "3"], ["iv", "4"], ["v", "5"],
  ["vi", "6"], ["vii", "7"], ["viii", "8"], ["ix", "9"], ["x", "10"]
]);

const WORD_NUM_MAP = new Map([
  ["two", "2"], ["three", "3"], ["four", "4"], ["five", "5"],
  ["six", "6"], ["seven", "7"], ["eight", "8"], ["nine", "9"], ["ten", "10"]
]);

function normalizeTitleForCompare(str) {
  if (!str) return "";
  const cleaned = String(str)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, " ")
    .trim();

  if (!cleaned) return "";
  return cleaned
    .split(/\s+/)
    .map((tok) => ROMAN_MAP.get(tok) || WORD_NUM_MAP.get(tok) || tok)
    .join(" ");
}

function stripLeadingThe(str) {
  const m = String(str || "").match(/^the\s+(.+)$/);
  return m && m[1].length >= 4 ? m[1] : str;
}

function extractStreamText(stream) {
  const parts = [
    stream?.name || "",
    stream?.title || "",
    stream?.description || "",
    stream?.behaviorHints?.filename || ""
  ];
  return parts.filter(Boolean).join("\n");
}

function extractStreamSampleName(stream, rawText) {
  if (stream?.behaviorHints?.filename) {
    return sanitizeLogSnippet(stream.behaviorHints.filename);
  }
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const bestLine = lines.find((l) => l.length >= 12) || lines[0] || "";
  return sanitizeLogSnippet(bestLine);
}

function hasPlayableStreamUrl(stream) {
  if (!stream || typeof stream.url !== "string") return false;
  const rawUrl = stream.url.trim();
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  if (/\b(donate|ko-fi|patreon|discord\.gg)\b/i.test(rawUrl)) return false;
  try {
    const u = new URL(rawUrl);
    if (!u.hostname || u.username || u.password) return false;
    if (/\.(?:html?|json|jpg|jpeg|png|webp|srt|ass|vtt|nfo|torrent)$/i.test(u.pathname)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function parseSizeGb(text) {
  if (!text) return null;
  const matches = [...text.matchAll(/(\d+(?:\.\d+)?)\s*(tb|tib|gb|gib|mb|mib)\b/gi)];
  if (matches.length === 0) return null;
  let chosenGb = null;
  for (const m of matches) {
    const val = parseFloat(m[1]);
    const unit = m[2].toLowerCase();
    if (!Number.isFinite(val) || val <= 0) continue;
    let gb = val;
    if (unit.startsWith("t")) gb = val * 1024;
    else if (unit.startsWith("m")) gb = val / 1024;
    chosenGb = gb;
  }
  return chosenGb;
}

function extractStreamSizeGb(stream, rawText) {
  if (Number(stream?.behaviorHints?.videoSize) > 0) {
    return Number(stream.behaviorHints.videoSize) / (2 ** 30);
  }
  return parseSizeGb(rawText);
}

const BLOCKED_CONTENT_REGEX =
  /\b(cam|camrip|hdcam|hd-cam|ts|hdts|hd-ts|telesync|telecine|tc|hdtc|screener|scr|dvdscr|bdscr|r5|workprint|wp|dcprip|dcp|semiclean|semi-clean|clean[\s._-]?audio|line[\s._-]?audio|hc|hardcoded|korsub|hcsub|1xbet|betting|casino|slot|trailer|teaser|sample|featurette|preview|bitmagnet|3d|fs3d|hsbs|sbs|hou|half-sbs|half-ou)\b|трейлер/i;

const UNCACHED_OR_NOTICE_REGEX =
  /\b(uncached|not[\s._-]?cached|download[\s._-]?to[\s._-]?debrid|no[\s._-]?results|filtered[\s._-]?out|still[\s._-]?searching|support[\s._-]?the[\s._-]?project|donate|ko-fi|patreon|invalid[\s._-]?api|unauthorized|configure[\s._-]?addon|p2p)\b|⏳/i;

const GENERIC_FAKE_FILENAME_REGEX =
  /(?:^|[\\/])(video|movie|film|sample|trailer|teaser)\.(mkv|mp4|avi|mov|ts)$/i;

const NON_ORIGINAL_DUB_REGEX =
  /\b(ukr(?:ainian)?\s*dub|rus(?:sian)?\s*dub|hin(?:di)?\s*dub|tam(?:il)?\s*dub|tel(?:ugu)?\s*dub|fre(?:nch)?\s*dub|spa(?:nish)?\s*dub|ita(?:lian)?\s*dub|ger(?:man)?\s*dub|pol(?:ish)?\s*dub|tur(?:kish)?\s*dub)\b/i;

const QUALITY_SIGNAL_REGEX =
  /\b(web[\s._-]?dl|webdl|web[\s._-]?rip|webrip|blu[\s._-]?ray|bluray|bdrip|brrip|remux|hdrip|amzn|nf|netflix|dsnp|atvp|hmax|itunes|uhd|2160p|1080p|720p|4k|h\.?264|h\.?265|x264|x265|hevc|avc)\b/i;

const STRONG_UNRELEASED_SOURCE_REGEX =
  /\b(web[\s._-]?dl|webdl|blu[\s._-]?ray|bluray|remux|amzn|atvp|dsnp|nf|hmax|itunes|ma)\b/i;

const YTS_REGEX = /\b(yts|yify)\b/i;

// إثبات مصدر رقمي فعلي للأفلام (منع مرور MovieBox / الدقة وحدها / نسخ الكاميرا)
const MOVIE_DIGITAL =
  /\b(?:web[ ._-]?(?:dl|rip)\b|blu[ ._-]?ray\b|bdremux\b|bdrip\b|brrip\b|remux\b|web(?=[ ._-]+(?:h[.]?26[45]|x26[45]|hevc|avc|aac|ddp|dd|ac3|1080p|720p|2160p|4k|uhd|dv|hdr)\b))/i;

const MOVIE_CAMERA =
  /\b(?:hd[ ._-]?)?(?:cam(?:rip|era)?|ts|tc|telesync|telecine)(?:rip|v\d+|\d{3,4}p)?\b/i;

const MOVIE_POST_TITLE_TOKENS =
  /^(?:19\d{2}|20\d{2}|web|webdl|webrip|bluray|blu ray|bdrip|brrip|bdremux|remux|amzn|nf|netflix|dsnp|atvp|hmax|itunes|ma|viu|uhd|2160p|1080p|720p|480p|4k|hdr|hdr10|hdr10plus|dv|dvhdr|hybrid|multi|dual|extended|unrated|uncut|directors|imax|proper|repack|internal|nordic|ita|eng|kor|jpn|fre|ger|spa|rus|vfq|vff|vo|sub|subs|h264|h265|h 264|h 265|x264|x265|hevc|avc|aac|ddp|dd|ac3|atmos|10bit|dt|pk|mkv|mp4|avi|m4v|webm)\b/i;

const VIDEO_EXT_REGEX = /\.(?:mkv|mp4|m4v|avi|mov|ts|webm)$/i;
const NON_VIDEO_EXT_REGEX = /\.(?:srt|ass|vtt|nfo|jpg|jpeg|png|zip|rar|torrent|html?)$/i;

function isBlockedStream(stream, rawText, originalLang = "en") {
  if (!hasPlayableStreamUrl(stream)) return true;
  if (UNCACHED_OR_NOTICE_REGEX.test(rawText)) return true;
  if (BLOCKED_CONTENT_REGEX.test(rawText)) return true;

  const filename = (stream?.behaviorHints?.filename || "").trim();
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  if (filename && GENERIC_FAKE_FILENAME_REGEX.test(filename)) return true;
  for (const line of lines) {
    if (GENERIC_FAKE_FILENAME_REGEX.test(line)) return true;
    if (/\/\s*(video|movie|film|sample)\.(mkv|mp4|avi)\b/i.test(line)) return true;
  }

  const isMultiOrDual = /\b(multi|dual[\s._-]?audio|eng(?:lish)?)\b/i.test(rawText);
  if (NON_ORIGINAL_DUB_REGEX.test(rawText) && !isMultiOrDual) {
    const orig = (originalLang || "").toLowerCase();
    if (!["uk", "ru", "hi", "ta", "te", "fr", "es", "it", "de", "pl", "tr"].includes(orig)) {
      return true;
    }
  }

  return false;
}

function collectCandidateTitles(details, isMovie) {
  const set = new Set();
  const add = (t) => {
    const norm = normalizeTitleForCompare(t);
    if (norm && norm.length >= 2) set.add(norm);
  };

  if (isMovie) {
    add(details.title);
    add(details.original_title);
    for (const alt of details.alternative_titles?.titles || []) {
      if (["US", "GB", "CA", "AU", "INT", ""].includes(alt.iso_3166_1 || "")) add(alt.title);
    }
    for (const tr of details.translations?.translations || []) {
      if (tr.iso_639_1 === "en") add(tr.data?.title);
    }
  } else {
    add(details.name);
    add(details.original_name);
    for (const alt of details.alternative_titles?.results || []) {
      if (["US", "GB", "CA", "AU", "INT", ""].includes(alt.iso_3166_1 || "")) add(alt.title);
    }
    for (const tr of details.translations?.translations || []) {
      if (tr.iso_639_1 === "en") add(tr.data?.name);
    }
  }

  return [...set];
}

function extractYearsFromText(text) {
  const years = new Set();
  const matches = text.matchAll(/\b(19[5-9]\d|20[0-3]\d)\b/g);
  for (const m of matches) years.add(parseInt(m[1], 10));
  return [...years];
}

function buildStreamSignature(stream, rawText, sizeGb) {
  if (stream?.infoHash) return `ih:${String(stream.infoHash).toLowerCase()}`;
  const roundedSize = sizeGb ? Math.round(sizeGb * 10) / 10 : 0;
  const normLine = normalizeTitleForCompare(
    stream?.behaviorHints?.filename || rawText.split(/\r?\n/).find((l) => l.length > 15) || rawText
  ).slice(0, 60);
  return `sig:${normLine}|${roundedSize}`;
}

// تنظيف آمن لبادئات محددة فقط (الأقواس، أسماء المواقع، والكتابة غير اللاتينية) دون قص أي كلمة إنجليزية أو شرطة (-)
function stripSafeMoviePrefixes(text, allowSlashSplit = false) {
  const variants = new Set();
  const addVariant = (val) => {
    const cleaned = String(val || "")
      .replace(/^(?:\s*[\[(][^\])]*[\])]\s*)+/, "")
      .replace(/^(?:www\.[a-z0-9.-]+\.[a-z]{2,}\s*[-–—|:]\s*)/i, "")
      .trim();
    if (!cleaned) return;
    variants.add(cleaned);
    if (/^[^\x00-\x7F]/.test(cleaned)) {
      const strippedNonLatin = cleaned.replace(/^[^\x00-\x7F]+[\d\s._-]*/, "").trim();
      if (strippedNonLatin) variants.add(strippedNonLatin);
    }
  };

  addVariant(text);
  if (allowSlashSplit) {
    for (const part of String(text || "").split(/\s+\/\s+/)) {
      addVariant(part);
    }
  }
  return [...variants];
}

// أولوية حصرية لاسم الملف الفعلي + اشتراط بداية السطر بالعنوان لمنع Behind/Beyond The Eyes
function movieTitleMatches(stream, raw, titles) {
  const hinted = String(stream?.behaviorHints?.filename || "").trim();
  let targetSegments = [];
  let allowSlashSplit = false;

  if (hinted) {
    const baseName = hinted.split(/[\\/]/).at(-1).trim();
    if (!baseName || NON_VIDEO_EXT_REGEX.test(baseName)) return false;
    targetSegments = [baseName];
  } else {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const videoLines = lines.filter((l) => VIDEO_EXT_REGEX.test(l));
    if (videoLines.length > 0) {
      targetSegments = videoLines.map((l) => l.split(/[\\/]/).at(-1).trim()).filter(Boolean);
    } else {
      targetSegments = lines;
      allowSlashSplit = true;
    }
  }

  for (const seg of targetSegments) {
    if (NON_VIDEO_EXT_REGEX.test(seg)) continue;
    for (const candidate of stripSafeMoviePrefixes(seg, allowSlashSplit)) {
      const norm = normalizeTitleForCompare(candidate);
      if (!norm) continue;
      for (const title of titles) {
        if (norm === title) return true;
        if (norm.startsWith(title + " ")) {
          const suffix = norm.slice(title.length + 1);
          if (MOVIE_POST_TITLE_TOKENS.test(suffix)) return true;
        }
      }
    }
  }

  return false;
}

// requireStrictEarly = true لجميع أفلام "نسخة مبكرة" (السينما والقادمة): ستريمان مختلفان + سنة مطابقة إلزامية
function evaluateMovieStreams(streams, details, isUnreleased, requireStrictEarly = isUnreleased, reject = () => {}) {
  const candidateTitles = collectCandidateTitles(details, true);
  const releaseYear = details.release_date ? parseInt(details.release_date.slice(0, 4), 10) : null;
  const origLang = details.original_language || "en";

  const distinctValidSigs = new Set();
  let strongUnreleasedCount = 0;
  let validTotal = 0;
  let sampleName = "";

  for (const stream of streams) {
    const rawText = extractStreamText(stream);
    if (!rawText) { reject("NO_TEXT"); continue; }

    if (!hasPlayableStreamUrl(stream)) { reject("URL"); continue; }
    if (isBlockedStream(stream, rawText, origLang)) {
      reject(UNCACHED_OR_NOTICE_REGEX.test(rawText) ? "NOTICE_OR_UNCACHED" : "BLOCKED");
      continue;
    }

    const sourceText = rawText.replace(/_/g, " ");
    if (TRANSIENT_STREAM_ERROR_REGEX.test(sourceText)) { reject("NOTICE"); continue; }
    if (MOVIE_CAMERA.test(sourceText)) { reject("CAMERA"); continue; }
    if (!MOVIE_DIGITAL.test(sourceText)) { reject("NO_DIGITAL_SOURCE"); continue; }
    if (/\bS\d{1,2}E\d{1,2}\b/i.test(rawText)) { reject("EPISODE_IN_MOVIE"); continue; }

    const sizeGb = extractStreamSizeGb(stream, rawText);
    const minGb = isUnreleased ? 0.9 : 0.7;
    if (sizeGb !== null && (sizeGb < minGb || sizeGb > 120)) { reject("SIZE"); continue; }

    if (!movieTitleMatches(stream, rawText, candidateTitles)) {
      reject("TITLE");
      continue;
    }

    const streamYears = extractYearsFromText(rawText);
    if (releaseYear && streamYears.length > 0) {
      const yearAllowed = isUnreleased
        ? streamYears.includes(releaseYear)
        : streamYears.some((y) => Math.abs(y - releaseYear) <= 1);
      if (!yearAllowed) { reject("YEAR"); continue; }
    } else if (requireStrictEarly && releaseYear) {
      reject("YEAR_MISSING");
      continue;
    }

    if (isUnreleased && YTS_REGEX.test(rawText)) { reject("YTS"); continue; }

    const sig = buildStreamSignature(stream, rawText, sizeGb);
    if (!distinctValidSigs.has(sig)) {
      distinctValidSigs.add(sig);
      validTotal++;
      if (!sampleName) sampleName = extractStreamSampleName(stream, rawText);
      if (STRONG_UNRELEASED_SOURCE_REGEX.test(rawText)) {
        strongUnreleasedCount++;
      }
    }
  }

  if (isUnreleased) {
    const passed = distinctValidSigs.size >= 2 && strongUnreleasedCount >= 1;
    return {
      passed,
      strongSource: strongUnreleasedCount > 0,
      distinctCount: distinctValidSigs.size,
      validTotal,
      sampleName
    };
  }

  if (requireStrictEarly) {
    const passed = distinctValidSigs.size >= 2;
    return {
      passed,
      strongSource: strongUnreleasedCount > 0,
      distinctCount: distinctValidSigs.size,
      validTotal,
      sampleName
    };
  }

  return {
    passed: distinctValidSigs.size >= 1,
    strongSource: strongUnreleasedCount > 0,
    distinctCount: distinctValidSigs.size,
    validTotal,
    sampleName
  };
}

function getAllowedCountryTags(details) {
  const allowed = new Set();
  for (const c of details?.origin_country || []) {
    const code = String(c || "").toLowerCase();
    if (!code) continue;
    allowed.add(code);
    if (code === "gb") allowed.add("uk");
  }
  return allowed;
}

function isYearOrResolutionNumber(n) {
  return (n >= 1950 && n <= 2039) || [240, 360, 480, 540, 576, 720, 1080, 2160].includes(n);
}

// فحص صارم ومتوازن للمسلسلات: نطاق سنوات المسلسل + دعم حذف "The" + منع تداخل Yellowstone 1923
function seriesVerdict(stream, details, season, episode, seasonData, titles) {
  const raw = extractStreamText(stream);
  if (!raw.trim()) return "NO_TEXT";
  if (!hasPlayableStreamUrl(stream)) return "URL";
  if (isBlockedStream(stream, raw, details.original_language || "en")) return "BLOCKED";
  if (!QUALITY_SIGNAL_REGEX.test(raw)) return "QUALITY";

  const animation = details.genres?.some((g) => Number(g.id) === 16) || details.genre_ids?.includes(16);
  const anime = animation && (details.original_language === "ja" || details.origin_country?.includes("JP"));
  const size = extractStreamSizeGb(stream, raw);
  if (size !== null && size < (animation ? 0.08 : 0.12)) return "SIZE";

  const hinted = String(stream.behaviorHints?.filename || "").trim();
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const file = (
    hinted ||
    lines.find((l) => /\.(?:mkv|mp4|m4v|avi|ts|webm)\b/i.test(l)) ||
    lines.find((l) => /s\d+[ ._-]*e\d+|\d+x\d+|\bep?\.?\s*\d{1,3}\b|\s-\s\d{1,3}(?:v\d)?\b/i.test(l)) ||
    ""
  ).split(/[\\/]/).at(-1).trim();

  if (!file) return "MISSING_FILE";
  if (NON_VIDEO_EXT_REGEX.test(file)) return "NOT_VIDEO";

  let epMatchIndex = -1;
  let epMatchEnd = -1;

  const stdTokens = [...file.matchAll(/(?:^|[^a-z0-9])(?:s(\d{1,3})[ ._-]*e(\d{1,4})|(\d{1,3})x(\d{1,4}))(?!\d)/gi)];
  if (stdTokens.length > 1) return "AMBIGUOUS_EPISODE";

  if (stdTokens.length === 1) {
    const m = stdTokens[0];
    const sNum = Number(m[1] || m[3]);
    const eStart = Number(m[2] || m[4]);
    const afterStart = file.slice(m.index + m[0].length);

    const rangeMatch = afterStart.match(/^(?:e(\d{1,3})|\s*-\s*e(\d{1,3}))(?!\d)/i);
    let eEnd = eStart;
    if (rangeMatch) {
      eEnd = Number(rangeMatch[1] || rangeMatch[2]);
      if (eEnd <= eStart || eEnd - eStart > 2) return "AMBIGUOUS_EPISODE";
    } else if (/^\s*(?:to|-)\s*\d{1,3}(?![0-9pk]|bit|fps|mb|gb)/i.test(afterStart)) {
      return "AMBIGUOUS_EPISODE";
    }

    if (sNum !== season || episode < eStart || episode > eEnd) return "EPISODE";
    epMatchIndex = m.index;
    epMatchEnd = m.index + m[0].length + (rangeMatch ? rangeMatch[0].length : 0);
  } else if (season === 1 && !/\bs0?[2-9]\b/i.test(file)) {
    const epOnlyMatches = [...file.matchAll(/(?:^|[^a-z0-9])ep?\.?\s*0?(\d{1,3})(?!\d)/gi)];
    if (epOnlyMatches.length === 1 && Number(epOnlyMatches[0][1]) === episode) {
      epMatchIndex = epOnlyMatches[0].index;
      epMatchEnd = epMatchIndex + epOnlyMatches[0][0].length;
    } else if (animation || anime) {
      const dashMatches = [...file.matchAll(/\s-\s0?(\d{1,3})(?:v\d)?(?=\s|$|[\[(._])/gi)];
      if (dashMatches.length === 1 && Number(dashMatches[0][1]) === episode) {
        epMatchIndex = dashMatches[0].index;
        epMatchEnd = epMatchIndex + dashMatches[0][0].length;
      } else {
        return "EPISODE";
      }
    } else {
      return "EPISODE";
    }
  } else {
    return "EPISODE";
  }

  // حساب نطاق السنوات الصالحة للمسلسل
  const firstYear = Number(details.first_air_date?.slice(0, 4));
  const lastAirYear = Number(details.last_air_date?.slice(0, 4));
  const seasonInfo = details.seasons?.find((s) => Number(s.season_number) === season);
  const seasonYear = Number(
    (seasonInfo?.air_date || seasonData?.air_date || seasonData?.episodes?.find((e) => e.episode_number === 1)?.air_date || "").slice(0, 4)
  );
  const airYear = Number(seasonData?.episodes?.find((e) => e.episode_number === episode)?.air_date?.slice(0, 4));
  const knownYears = [firstYear, lastAirYear, seasonYear, airYear].filter((y) => Number.isFinite(y) && y >= 1900);
  const minSeriesYear = knownYears.length > 0 ? Math.min(...knownYears) : null;
  const maxSeriesYear = knownYears.length > 0 ? Math.max(...knownYears) : null;
  const isSeriesYearInRange = (y) =>
    minSeriesYear === null || (y >= minSeriesYear && y <= maxSeriesYear + 1);

  const titleVariants = new Set();
  for (const t of titles) {
    if (!t) continue;
    titleVariants.add(t);
    titleVariants.add(stripLeadingThe(t));
    const tm = t.match(/^(.+?)\s+((?:19|20)\d{2})$/);
    if (tm && tm[1].length >= 2 && isSeriesYearInRange(Number(tm[2]))) {
      titleVariants.add(tm[1]);
      titleVariants.add(stripLeadingThe(tm[1]));
    }
  }

  const matchesExact = (s) => Boolean(s && (titleVariants.has(s) || titleVariants.has(stripLeadingThe(s))));

  const prefix = file
    .slice(0, epMatchIndex)
    .replace(/^(?:\s*\[[^\]]*\]\s*)+/, "")
    .replace(/^[^\p{L}\p{N}]+/u, "");
  const base = normalizeTitleForCompare(prefix);
  if (!base) return "TITLE";

  const allowedCountryTags = getAllowedCountryTags(details);
  let working = base;
  let titleMatched = matchesExact(working);

  if (!titleMatched) {
    for (let pass = 0; pass < 2 && !titleMatched; pass++) {
      const ym = working.match(/^(.+?)\s+((?:18|19|20)\d{2})$/);
      if (ym) {
        const y = Number(ym[2]);
        if (!isSeriesYearInRange(y)) return "YEAR";
        working = ym[1].trim();
        if (matchesExact(working)) { titleMatched = true; break; }
      }
      const cm = working.match(/^(.+?)\s+(us|uk|gb|kr|jp|au|ca)$/);
      if (cm && allowedCountryTags.has(cm[2])) {
        working = cm[1].trim();
        if (matchesExact(working)) { titleMatched = true; break; }
      }
    }
  }

  if (!titleMatched) return "TITLE";

  // حماية الأنمي: التحقق من الترقيم المطلق مع تجاهل سنوات الإصدار والدقة والأرقام التقنية
  if (anime) {
    const tail = file.slice(epMatchEnd);
    const absLeadMatch = tail.match(
      /^\s*(?:[([]\s*(?:ep\.?\s*|episode\s*|#)?(\d{1,4})\s*[)\]]|(?:[-._ ]+\s*(?:ep\.?\s*|episode\s*|#)|(?:\s+-\s+))(\d{1,4})(?![a-z0-9]))/i
    );
    const absLeadNum = absLeadMatch ? Number(absLeadMatch[1] || absLeadMatch[2]) : null;
    const labeledExplicit = [...tail.matchAll(/[([]\s*(?:ep\.?|episode|#)\s*(\d{1,4})\s*[)\]]/gi)]
      .map((em) => Number(em[1]))
      .filter((n) => !isYearOrResolutionNumber(n));

    let expected = episode;
    for (let n = 1; n < season; n++) {
      const count = Number(details.seasons?.find((s) => Number(s.season_number) === n)?.episode_count);
      if (!Number.isInteger(count) || count <= 0) { expected = null; break; }
      expected += count;
    }

    if (
      expected !== null &&
      ((absLeadNum !== null && !isYearOrResolutionNumber(absLeadNum) && absLeadNum !== expected) ||
        labeledExplicit.some((n) => n !== expected))
    ) {
      return "ABSOLUTE_MISMATCH";
    }
    if (/\b(?:seasons?\s*\d+\s*(?:-|to|\+)\s*\d+|s\d+\s*[-+]\s*s\d+|complete|batch)\b/i.test(raw)) {
      return "PACK";
    }
    if (/\b(?:blu[ ._-]?ray|b[dr]rip|bd(?:remux)?|remux)\b/i.test(raw)) {
      return "ARCHIVE_SOURCE";
    }
  }

  return "MATCH";
}

function evaluateSeriesEpisodeStreams(streams, details, season, episode, seasonData) {
  const titles = collectCandidateTitles(details, false);
  const reasons = {};
  let sampleName = "";

  for (const stream of streams) {
    let code;
    try {
      code = seriesVerdict(stream, details, season, episode, seasonData, titles);
    } catch {
      code = "INVALID_ROW";
    }
    reasons[code] = (reasons[code] || 0) + 1;
    if (code === "MATCH" && !sampleName) {
      sampleName = extractStreamSampleName(stream, extractStreamText(stream));
    }
  }

  return { matched: Boolean(reasons.MATCH), reasons, sampleName };
}

// -------------------- TMDB Discovery & Candidate Builders --------------------

async function fetchTmdbCandidates(todayStr) {
  const movieIds = new Set();
  const seriesIds = new Set();

  const futureMovieLimit = releaseDay(Date.now() + MAX_FUTURE_DAYS_MOVIE * 86400000);
  const pastMovieWindow = releaseDay(Date.now() - MOVIE_WINDOW * 86400000);
  const futureSeriesLimit = releaseDay(Date.now() + MAX_FUTURE_DAYS_SERIES * 86400000);

  const slot = Math.floor(Date.now() / 1800000);
  const asianLangs = ["ja", "zh", "th", "id", "cn"];
  const rotatingAsian = asianLangs[slot % asianLangs.length];
  const rotatingPage = rotationPage(slot);
  stats.discoveryPage = rotatingPage;

  const movieUrls = [
    `https://api.themoviedb.org/3/discover/movie?api_key=${ENV.TMDB_API_KEY}&language=en-US&with_original_language=ko&sort_by=popularity.desc&primary_release_date.gte=${pastMovieWindow}&primary_release_date.lte=${futureMovieLimit}&page=1`,
    `https://api.themoviedb.org/3/discover/movie?api_key=${ENV.TMDB_API_KEY}&language=en-US&with_original_language=${rotatingAsian}&without_genres=16&sort_by=popularity.desc&primary_release_date.gte=${pastMovieWindow}&primary_release_date.lte=${futureMovieLimit}&page=1`,
    `https://api.themoviedb.org/3/trending/movie/week?api_key=${ENV.TMDB_API_KEY}&page=1`,
    `https://api.themoviedb.org/3/trending/movie/week?api_key=${ENV.TMDB_API_KEY}&page=${rotatingPage}`,
    `https://api.themoviedb.org/3/movie/now_playing?api_key=${ENV.TMDB_API_KEY}&language=en-US&page=1`,
    `https://api.themoviedb.org/3/movie/now_playing?api_key=${ENV.TMDB_API_KEY}&language=en-US&page=${rotatingPage}`,
    `https://api.themoviedb.org/3/movie/upcoming?api_key=${ENV.TMDB_API_KEY}&language=en-US&page=1`,
    `https://api.themoviedb.org/3/discover/movie?api_key=${ENV.TMDB_API_KEY}&language=en-US&sort_by=popularity.desc&primary_release_date.gte=${pastMovieWindow}&primary_release_date.lte=${futureMovieLimit}&page=1`,
    `https://api.themoviedb.org/3/discover/movie?api_key=${ENV.TMDB_API_KEY}&language=en-US&sort_by=popularity.desc&primary_release_date.gte=${pastMovieWindow}&primary_release_date.lte=${futureMovieLimit}&page=${rotatingPage}`
  ];

  const seriesUrls = [
    `https://api.themoviedb.org/3/discover/tv?api_key=${ENV.TMDB_API_KEY}&language=en-US&with_original_language=ko&sort_by=popularity.desc&air_date.gte=${todayStr}&air_date.lte=${futureSeriesLimit}&without_genres=10763,10764,10767&page=1`,
    `https://api.themoviedb.org/3/discover/tv?api_key=${ENV.TMDB_API_KEY}&language=en-US&with_original_language=${rotatingAsian}&sort_by=popularity.desc&air_date.gte=${todayStr}&air_date.lte=${futureSeriesLimit}&without_genres=16,10763,10764,10767&page=1`,
    `https://api.themoviedb.org/3/trending/tv/week?api_key=${ENV.TMDB_API_KEY}&page=1`,
    `https://api.themoviedb.org/3/trending/tv/week?api_key=${ENV.TMDB_API_KEY}&page=${rotatingPage}`,
    `https://api.themoviedb.org/3/tv/on_the_air?api_key=${ENV.TMDB_API_KEY}&language=en-US&page=1`,
    `https://api.themoviedb.org/3/tv/on_the_air?api_key=${ENV.TMDB_API_KEY}&language=en-US&page=${rotatingPage}`,
    `https://api.themoviedb.org/3/discover/tv?api_key=${ENV.TMDB_API_KEY}&language=en-US&sort_by=popularity.desc&air_date.gte=${todayStr}&air_date.lte=${futureSeriesLimit}&without_genres=10763,10764,10767&page=1`,
    `https://api.themoviedb.org/3/discover/tv?api_key=${ENV.TMDB_API_KEY}&language=en-US&sort_by=popularity.desc&air_date.gte=${todayStr}&air_date.lte=${futureSeriesLimit}&without_genres=10763,10764,10767&page=${rotatingPage}`
  ];

  const [moviePages, seriesPages] = await Promise.all([
    mapWithConcurrency(movieUrls, 5, (u) => fetchJsonSafe(u)),
    mapWithConcurrency(seriesUrls, 5, (u) => fetchJsonSafe(u))
  ]);

  for (const page of moviePages) {
    if (!Array.isArray(page?.results)) { stats.discoveryFailures++; continue; }
    for (const item of page?.results || []) {
      if (!item?.id || EXCLUDED_INDIAN_LANGS.has(item.original_language)) continue;
      movieIds.add(String(item.id));
    }
  }

  for (const page of seriesPages) {
    if (!Array.isArray(page?.results)) { stats.discoveryFailures++; continue; }
    for (const item of page?.results || []) {
      if (!item?.id || EXCLUDED_INDIAN_LANGS.has(item.original_language)) continue;
      if (Array.isArray(item.genre_ids) && item.genre_ids.some((g) => EXCLUDED_TV_GENRES.has(g))) continue;
      seriesIds.add(String(item.id));
    }
  }

  return { movieIds, seriesIds, rotatingAsian };
}


function inspectMovieReleaseInfo(details, now, todayStr) {
  return movieCalendar(details, todayStr || releaseDay(now));
}

// -------------------- Main Scan Routines --------------------

async function processMovie(tmdbId, existingLockMap, priorityHintSet, now, todayStr, discovered = true) {
  const idStr = String(tmdbId);
  const fullKey = `${LOCK_NAMESPACE}:movie:${idStr}`;
  const hintKey = `${LOCK_NAMESPACE}:movie-request:${idStr}`;
  const existing = existingLockMap.get(fullKey) || null;
  const existingAge = existing?.updatedAt ? now.getTime() - Date.parse(existing.updatedAt) : Infinity;

  const clearHintIfNeeded = async () => {
    if (priorityHintSet.has(idStr)) {
      if (await kvDelete(hintKey)) stats.hintsCleared++;
    }
  };

  const details = await fetchJsonSafe(
    `https://api.themoviedb.org/3/movie/${idStr}?api_key=${ENV.TMDB_API_KEY}&language=en-US&append_to_response=release_dates,external_ids,alternative_titles,translations`
  );
  if (!details || !details.id || String(details.id) !== idStr) {
    deferTitle("movie", idStr);
    return;
  }

  if (EXCLUDED_INDIAN_LANGS.has(details.original_language)) {
    forgetSchedule("movie",idStr);
    if (existing) {
      if (await kvDelete(fullKey)) { stats.purgedStaleLocks++; liveActiveMovieLocks.delete(idStr); }
      else stats.processingErrors++;
    }
    await clearHintIfNeeded();
    return;
  }

  const imdbId = details.external_ids?.imdb_id;
  if (!imdbId || !Array.isArray(details.release_dates?.results)) {
    stats.moviesSkippedMetadata++;
    if (existing && existing.filterVer !== MOVIE_FILTER_VER) {
      if (await kvDelete(fullKey)) stats.purgedLegacyLocks++;
    }
    await clearHintIfNeeded();
    return;
  }

  const rel = inspectMovieReleaseInfo(details, now, todayStr);
  const releaseYear = Number(details.release_date?.slice(0, 4)) || 2020;
  const withinFutureLimit = !rel.isUnreleased || rel.daysSinceRelease >= -MAX_FUTURE_DAYS_MOVIE;

  const isEarlyCandidate =
    !rel.hasHomeRelease &&
    releaseYear >= 2024 &&
    withinFutureLimit &&
    (rel.isUnreleased || rel.daysSinceRelease <= MOVIE_WINDOW || Boolean(rel.upcomingHome));

  if (!isEarlyCandidate) {
    forgetSchedule("movie", idStr);
    if (rel.hasHomeRelease) stats.moviesSkippedHomeRelease++;
    if (existing) {
      if (await kvDelete(fullKey)) {
        stats.purgedStaleLocks++;
        liveActiveMovieLocks.delete(idStr);
        if (existing.isNewDigital === true || existing.label === "جديد رقمي") stats.digitalLocksRetired++;
      } else stats.processingErrors++;
    }
    await clearHintIfNeeded();
    return;
  }

  const fingerprint = JSON.stringify([imdbId, details.release_date, rel.hasTheatrical, rel.upcomingHome, rel.isUnreleased]);
  if (shouldSkipNegative("movie",idStr,fingerprint,now.getTime(),Boolean(existing || priorityHintSet.has(idStr)))) {
    stats.moviesSkippedNegative++;
    return;
  }
  // A failed or incomplete refresh must not renew a cached negative result.
  const previousSeen = scanSchedule.get(scheduleId("movie",idStr))?.seenAt;
  forgetSchedule("movie",idStr);

  stats.moviesScanned++;

  const { fetchOk, streams, reason } = await fetchAioStreams("movie", imdbId);
  if (!fetchOk) {
    deferTitle("movie", idStr);
    console.warn(`[HOLD MOVIE] ${imdbId} ${reason}`);
    return;
  }

  const requireStrictEarly = true;
  const reasons = {};
  const result = evaluateMovieStreams(streams, details, rel.isUnreleased, requireStrictEarly, (key) => {
    reasons[key] = (reasons[key] || 0) + 1;
  });

  const sameTrack = Boolean(existing && !existing.isNewDigital && existing.label === "نسخة مبكرة" && existing.filterVer === MOVIE_FILTER_VER && existing.imdbId === imdbId);
  const wasActive = sameTrack && existing.status === "active";

  if (!result.passed) {
    if (streams.some((row) => TRANSIENT_STREAM_ERROR_REGEX.test(extractStreamText(row)))) {
      deferTitle("movie", idStr);
      console.warn(`[HOLD MOVIE] ${imdbId} PARTIAL_RESPONSE`);
      return;
    }

    if (!existing) {
      stats.moviesNegative++;
      rememberNegative("movie",idStr,fingerprint,now.getTime(),negativeDelayMs("movie",-rel.daysSinceRelease,rel.hasTheatrical),discovered);
      if (!discovered && Number.isFinite(previousSeen)) scanSchedule.get(scheduleId("movie",idStr)).seenAt = previousSeen;
    }
    if (existing) {
      if (!wasActive) {
        // حذف فوري للأقفال القديمة أو المعلّقة (pending) التي أخفقت في التأكيد الثاني
        if (await kvDelete(fullKey)) {
          if (existing.filterVer !== MOVIE_FILTER_VER) stats.purgedLegacyLocks++;
          else stats.purgedStaleLocks++;
        } else {
          stats.processingErrors++;
        }
        console.log(`[DROPPED PENDING/LEGACY MOVIE] ${details.title} (${imdbId}) — ${JSON.stringify(reasons)}`);
      } else {
        const nextMiss = Number(existing.missStreak || 0) + 1;
        if (nextMiss >= MISS_STREAK_TO_PURGE) {
          if (await kvDelete(fullKey)) { stats.purgedStaleLocks++; liveActiveMovieLocks.delete(idStr); }
          else stats.processingErrors++;
          console.log(`[PURGED MOVIE (${nextMiss}/${MISS_STREAK_TO_PURGE})] ${details.title} (${imdbId}) — ${JSON.stringify(reasons)}`);
        } else {
          const holdTtl = MOVIE_EARLY_TTL_SEC;
          const heldPayload = {
            ...existing,
            missStreak: nextMiss,
            lastMissAt: now.toISOString()
          };
          if (await kvPutJson(fullKey, heldPayload, holdTtl)) {
            stats.moviesMissHeld++;
            liveActiveMovieLocks.set(idStr, heldPayload);
            activeMoviesReport.push({
              title: existing.title || details.title,
              imdbId,
              label: existing.label,
              sample: `(miss ${nextMiss}/${MISS_STREAK_TO_PURGE})`
            });
            console.log(`[MISS MOVIE (${nextMiss}/${MISS_STREAK_TO_PURGE})] ${details.title} (${imdbId}) — holding active lock`);
          }
        }
      }
    }
    await clearHintIfNeeded();
    return;
  }

  const isNewDigital = false;
  const label = "نسخة مبكرة";
  const color = "f43f5e";
  const prevHits = sameTrack ? Number(existing.confirmHits || 0) : 0;
  const nextHits = wasActive ? Math.max(CONFIRM_HITS_REQUIRED, prevHits) : prevHits + 1;
  const nextStatus = wasActive || nextHits >= CONFIRM_HITS_REQUIRED ? "active" : "pending";

  const refreshMs = MOVIE_EARLY_REFRESH_MS;
  const ttlSec = nextStatus === "pending" ? PENDING_LOCK_TTL_SEC : MOVIE_EARLY_TTL_SEC;

  if (nextStatus === "active") {
    activeMoviesReport.push({
      title: details.title,
      imdbId,
      label,
      sample: result.sampleName
    });
  }

  if (
    wasActive &&
    existing.label === label &&
    Boolean(existing.isNewDigital) === isNewDigital &&
    Number(existing.missStreak || 0) === 0 &&
    Number.isFinite(existingAge) &&
    existingAge >= 0 &&
    existingAge < refreshMs &&
    existing.distinctMatches >= (requireStrictEarly ? 2 : 1) &&
    (!rel.isUnreleased || existing.strongSource === true)
  ) {
    stats.moviesUnchanged++;
    liveActiveMovieLocks.set(idStr, existing);
    await clearHintIfNeeded();
    return;
  }

  const payload = {
    status: nextStatus,
    confirmHits: nextHits,
    missStreak: 0,
    label,
    pillColor: color,
    textColor: color,
    filterVer: MOVIE_FILTER_VER,
    isNewDigital,
    source: "AIOStreams Stable",
    imdbId,
    title: details.title,
    distinctMatches: result.distinctCount,
    strongSource: result.strongSource,
    detectedAt: (sameTrack && existing.isNewDigital === isNewDigital && existing.detectedAt) || now.toISOString(),
    updatedAt: now.toISOString()
  };

  if (await kvPutJson(fullKey, payload, ttlSec)) {
    await clearHintIfNeeded();
    if (nextStatus === "pending") {
      stats.moviesPending++;
      console.log(`[PENDING MOVIE (${nextHits}/${CONFIRM_HITS_REQUIRED})] ${details.title} (${imdbId}) => ${label}${DEBUG_LOGS ? " | " + result.sampleName : ""}`);
    } else {
      stats.moviesLockedEarly++;
      liveActiveMovieLocks.set(idStr, payload);
      console.log(`[LOCKED MOVIE] ${details.title} (${imdbId}) => ${label}${DEBUG_LOGS ? " | " + result.sampleName : ""}`);
    }
  }
}

async function processSeries(tvId, existingLockMap, lockedSeriesKeysByTvId, now, todayStr, discovered = true) {
  let details = await fetchJsonSafe(
    `https://api.themoviedb.org/3/tv/${tvId}?api_key=${ENV.TMDB_API_KEY}&language=en-US&append_to_response=external_ids,alternative_titles,translations`
  );
  if (!details || !details.id || String(details.id) !== String(tvId)) {
    deferTitle("series", tvId);
    return;
  }

  let cinemetaOverlay = null;
  if (shouldFetchCinemetaForSeriesBadge(details)) {
    const cinemetaVideos = await getCachedCinemetaSeriesVideos(details.external_ids?.imdb_id);
    cinemetaOverlay = buildCinemetaSeriesOverlay(details, cinemetaVideos, todayStr);
    if (cinemetaOverlay) details = cinemetaOverlay.details;
  }
  const lastEp = details.last_episode_to_air;
  const nextEp = details.next_episode_to_air;
  const activeSeason = Math.max(1, Number(nextEp?.season_number || lastEp?.season_number || 1));
  const fullKey = `${LOCK_NAMESPACE}:tv:${tvId}:s${activeSeason}:range`;
  const existingLock = existingLockMap.get(fullKey) || null;

  const priorSeasonKeys = (lockedSeriesKeysByTvId.get(String(tvId)) || []).filter((k) => k !== fullKey);
  const lockTransition = createPriorSeasonPurgeController({
    cinemetaOverlay,
    existingLock,
    priorSeasonKeys,
    kvDelete,
    onPurged: () => { stats.purgedLegacyLocks++; }
  });
  await lockTransition.purgeIfImmediate();

  if (
    EXCLUDED_INDIAN_LANGS.has(details.original_language) ||
    details.status === "Ended" ||
    details.status === "Canceled" ||
    details.status === "Planned" ||
    details.status === "Pilot"
  ) {
    forgetSchedule("series",tvId);
    if (existingLock) {
      if (await kvDelete(fullKey)) { stats.purgedStaleLocks++; liveActiveSeriesLocks.delete(`${tvId}:${activeSeason}`); }
      else stats.processingErrors++;
    }
    await lockTransition.purgeNow();
    return;
  }

  let imdbId = details.external_ids?.imdb_id || null;
  if (!imdbId) {
    const tvMazeRescue = await getCachedTvMazeRescue(details);
    if (tvMazeRescue?.imdbId) {
      imdbId = tvMazeRescue.imdbId;
      details = {
        ...details,
        external_ids: { ...(details.external_ids || {}), imdb_id: imdbId }
      };
    }
  }
  if (!imdbId) {
    stats.seriesSkippedMetadata++;
    if (existingLock && existingLock.seriesLockVer !== SERIES_LOCK_VER) {
      if (await kvDelete(fullKey)) stats.purgedLegacyLocks++;
    }
    return;
  }

  let seasonData = cinemetaOverlay?.seasonSnapshot?.get(activeSeason) || await fetchJsonSafe(
    `https://api.themoviedb.org/3/tv/${tvId}/season/${activeSeason}?api_key=${ENV.TMDB_API_KEY}&language=en-US`
  );
  if (shouldScannerRescueSeasonWithTvMaze(seasonData, details, activeSeason, todayStr)) {
    const tvMazeSeason = await getCachedTvMazeSeasonData(details, activeSeason);
    seasonData = mergeSeasonDataWithTvMaze(seasonData, tvMazeSeason, activeSeason);
  }
  if (!seasonData || !Array.isArray(seasonData.episodes) || seasonData.episodes.length === 0) {
    stats.seriesSkippedMetadata++;
    return;
  }
  const snapFailureStats = () => Object.entries(stats)
    .filter(([k, v]) => typeof v === "number" && /err|fail|transient|skip|incomplete/i.test(k))
    .map(([k, v]) => `${k}:${v}`)
    .join("|");
  const failSnapBefore = snapFailureStats();
  let hadProcessErr = false;
  try {

  const maxFutureStr = releaseDay(now.getTime() + MAX_FUTURE_DAYS_SERIES * 86400000);
  const future = new Map();

  for (const ep of seasonData.episodes) {
    const n = Number(ep?.episode_number);
    if (!Number.isInteger(n) || n <= 0 || !/^\d{4}-\d\d-\d\d$/.test(ep?.air_date || "")) continue;
    if (ep.air_date > todayStr && ep.air_date <= maxFutureStr) {
      future.set(n, ep.air_date);
    }
  }

  const declared = Number(details.seasons?.find((s) => Number(s.season_number) === activeSeason)?.episode_count) || 0;
  if (
    Number(seasonData.season_number) !== activeSeason ||
    new Set(seasonData.episodes.map((e) => e?.episode_number)).size !== seasonData.episodes.length
  ) {
    stats.seriesSkippedMetadata++;
    return;
  }

  const missingConfirmedDate = Boolean(
    existingLock?.confirmed?.some(
      (e) => !seasonData.episodes.find((row) => Number(row?.episode_number) === e.episode)?.air_date
    )
  );
  if (missingConfirmedDate) {
    stats.seriesSkippedMetadata++;
    return;
  }

  const queue = [...future.keys()].sort((a, b) => a - b).slice(0, MAX_EP_PROBES_PER_SERIES);
  if (queue.length === 0) {
    forgetSchedule("series",tvId);
    if (existingLock) {
      if (await kvDelete(fullKey)) { stats.purgedStaleLocks++; liveActiveSeriesLocks.delete(`${tvId}:${activeSeason}`); }
      else stats.processingErrors++;
    }
    return;
  }

  const fingerprint = JSON.stringify([imdbId,activeSeason,queue.map(n=>[n,future.get(n)])]);
  if (shouldSkipNegative("series",tvId,fingerprint,now.getTime(),Boolean(existingLock || priorSeasonKeys.length))) {
    stats.seriesSkippedNegative++;
    return;
  }
  const previousSeen = scanSchedule.get(scheduleId("series",tvId))?.seenAt;
  forgetSchedule("series",tvId);
  stats.seriesScanned++;

  const maxPrevConfirmed = Math.max(
    0,
    ...(Array.isArray(existingLock?.confirmed) ? existingLock.confirmed.map((e) => Number(e.episode) || 0) : [])
  );

  const confirmed = [];
  let firstSample = "";
  let consecutiveMisses = 0;

  for (const n of queue) {
    const response = await fetchAioStreams("series", `${imdbId}:${activeSeason}:${n}`);
    if (!response.fetchOk) {
      console.warn(`[HOLD] ${imdbId} S${activeSeason}E${n} ${response.reason}`);
      deferTitle("series", tvId);
      return;
    }

    const { matched, reasons, sampleName } = evaluateSeriesEpisodeStreams(
      response.streams,
      details,
      activeSeason,
      n,
      seasonData
    );

    if (matched) {
      confirmed.push({ episode: n, airDate: future.get(n) });
      if (!firstSample) firstSample = sampleName;
      consecutiveMisses = 0;
      if (DEBUG_LOGS) console.log(`[CHECK] ${imdbId} S${activeSeason}E${n} MATCH | ${sampleName}`);
    } else {
      if (reasons.INVALID_ROW || response.streams.some(row => TRANSIENT_STREAM_ERROR_REGEX.test(extractStreamText(row)))) {
        deferTitle("series", tvId);
        return;
      }
      consecutiveMisses++;
      if (consecutiveMisses >= 2 && n >= maxPrevConfirmed) break;
    }
  }

  const sameTrack = Boolean(existingLock?.seriesLockVer === SERIES_LOCK_VER && existingLock.imdbId === imdbId);
  const wasActive = sameTrack && existingLock.status === "active";

  if (!confirmed.length) {
    if (!existingLock) {
      stats.seriesNegative++;
      const daysUntil = (Date.parse(future.get(queue[0]))-Date.parse(todayStr))/86400000;
      rememberNegative("series",tvId,fingerprint,now.getTime(),negativeDelayMs("series",daysUntil),discovered);
      if (!discovered && Number.isFinite(previousSeen)) scanSchedule.get(scheduleId("series",tvId)).seenAt = previousSeen;
    }
    if (existingLock) {
      if (!wasActive) {
        if (await kvDelete(fullKey)) {
          if (existingLock.seriesLockVer !== SERIES_LOCK_VER) stats.purgedLegacyLocks++;
          else stats.purgedStaleLocks++;
        } else {
          stats.processingErrors++;
        }
        console.log(`[DROPPED PENDING/LEGACY SERIES] ${details.name} S${activeSeason} (${imdbId})`);
      } else {
        const nextMiss = Number(existingLock.missStreak || 0) + 1;
        if (nextMiss >= MISS_STREAK_TO_PURGE) {
          if (await kvDelete(fullKey)) { stats.purgedStaleLocks++; liveActiveSeriesLocks.delete(`${tvId}:${activeSeason}`); }
          else stats.processingErrors++;
          console.log(`[PURGED SERIES (${nextMiss}/${MISS_STREAK_TO_PURGE})] ${details.name} S${activeSeason} (${imdbId})`);
        } else {
          const heldPayload = {
            ...existingLock,
            missStreak: nextMiss,
            lastMissAt: now.toISOString()
          };
          if (await kvPutJson(fullKey, heldPayload, SERIES_LOCK_TTL_SEC)) {
            stats.seriesMissHeld++;
            liveActiveSeriesLocks.set(`${tvId}:${activeSeason}`, heldPayload);
            activeSeriesReport.push({
              title: existingLock.title || details.name,
              season: activeSeason,
              imdbId,
              label: existingLock.label,
              episodes: (existingLock.confirmed || []).map((e) => e.episode).join(","),
              sample: `(miss ${nextMiss}/${MISS_STREAK_TO_PURGE})`
            });
            console.log(`[MISS SERIES (${nextMiss}/${MISS_STREAK_TO_PURGE})] ${details.name} S${activeSeason} (${imdbId}) — holding active lock`);
          }
        }
      }
    }
    return;
  }

  let effectiveConfirmed = confirmed;
  let nextStatus = "pending";
  let nextHits = 1;

  if (wasActive) {
    nextStatus = "active";
    nextHits = Math.max(CONFIRM_HITS_REQUIRED, Number(existingLock.confirmHits || 0));
  } else if (sameTrack && existingLock.status === "pending") {
    const prevEps = new Set((existingLock.confirmed || []).map((e) => Number(e.episode)));
    const overlapping = confirmed.filter((e) => prevEps.has(e.episode));
    if (overlapping.length > 0) {
      effectiveConfirmed = overlapping;
      nextHits = Number(existingLock.confirmHits || 1) + 1;
      nextStatus = nextHits >= CONFIRM_HITS_REQUIRED ? "active" : "pending";
    } else {
      effectiveConfirmed = confirmed;
      nextHits = 1;
      nextStatus = "pending";
    }
  }

  const totalIfComplete = declared > 0 && seasonData.episodes.length >= declared ? declared : 0;
  const label = episodeLabel(effectiveConfirmed.map((e) => e.episode), totalIfComplete);

  if (nextStatus === "active") {
    activeSeriesReport.push({
      title: details.name,
      season: activeSeason,
      imdbId,
      label,
      episodes: effectiveConfirmed.map((e) => e.episode).join(","),
      sample: firstSample
    });
  }

  const updatedTs = Date.parse(existingLock?.updatedAt || "");
  if (
    wasActive &&
    JSON.stringify(existingLock.confirmed) === JSON.stringify(effectiveConfirmed) &&
    existingLock.label === label &&
    Number(existingLock.missStreak || 0) === 0 &&
    Number.isFinite(updatedTs) &&
    now.getTime() >= updatedTs &&
    now.getTime() - updatedTs < SERIES_LOCK_REFRESH_MS
  ) {
    stats.seriesUnchanged++;
    liveActiveSeriesLocks.set(`${tvId}:${activeSeason}`, existingLock);
    return;
  }

  const payload = {
    status: nextStatus,
    confirmHits: nextHits,
    missStreak: 0,
    label,
    pillColor: "f43f5e",
    textColor: "f43f5e",
    season: activeSeason,
    confirmed: effectiveConfirmed,
    seriesLockVer: SERIES_LOCK_VER,
    source: "AIOStreams Stable",
    imdbId,
    title: details.name,
    detectedAt: (sameTrack && existingLock.detectedAt) || now.toISOString(),
    updatedAt: now.toISOString()
  };

  const ttlSec = nextStatus === "pending" ? PENDING_LOCK_TTL_SEC : SERIES_LOCK_TTL_SEC;
  if (await kvPutJson(fullKey, payload, ttlSec)) {
    if (nextStatus === "pending") {
      stats.seriesPending++;
      console.log(`[PENDING SERIES (${nextHits}/${CONFIRM_HITS_REQUIRED})] ${details.name} S${activeSeason} (${imdbId}) => ${label}${DEBUG_LOGS ? " | " + firstSample : ""}`);
    } else {
      stats.seriesLockedEarly++;
      liveActiveSeriesLocks.set(`${tvId}:${activeSeason}`, payload);
      console.log(`[LOCKED SERIES] ${details.name} S${activeSeason} (${imdbId}) => ${label}${DEBUG_LOGS ? " | " + firstSample : ""}`);
    }
  }
  } catch (err) {
    hadProcessErr = true;
    throw err;
  } finally {
    await lockTransition.finalizeAfterSeasonCheck({
      seasonFetched: true,
      savedNewLock: liveActiveSeriesLocks.has(`${tvId}:${activeSeason}`),
      cleanCompletion: !hadProcessErr && snapFailureStats() === failSnapBefore
    });
  }
}

// -------------------- Daily Awards Sync & Pre-Built Core Catalogs --------------------


// -------------------- Daily Awards Sync & Pre-Built Core Catalogs --------------------

async function fetchCinemetaEnglishTitle(imdbId, mediaType) {
  if (!imdbId) return "";
  try {
    const res = await fetch(`https://v3-cinemeta.strem.io/meta/${mediaType}/${imdbId}.json`, {
      signal: AbortSignal.timeout(3000)
    });
    if (!res.ok) return "";
    const data = await res.json();
    const name = data?.meta?.name || "";
    return isPureLatinEnglish(name) ? name.trim() : "";
  } catch {
    return "";
  }
}

async function resolvePrebuiltTitle(details, fallbackItem, isMovie) {
  const candidates = [];
  const arabicTitle = findArabicTitle(details, fallbackItem);
  if (arabicTitle) return arabicTitle;

  if (isMovie) {
    if (details?.title) candidates.push(details.title);
    if (fallbackItem?.title) candidates.push(fallbackItem.title);
    for (const tr of details?.translations?.translations || []) {
      if (tr.iso_639_1 === "en" && tr.data?.title) candidates.push(tr.data.title);
    }
    const altTitles = details?.alternative_titles?.titles || [];
    for (const alt of altTitles) {
      if (["US", "GB", "CA", "AU", "NZ", "IE", "SG", "PH", "INT"].includes(alt.iso_3166_1) && alt.title) {
        candidates.push(alt.title);
      }
    }
    for (const alt of altTitles) if (alt.title) candidates.push(alt.title);
    if (details?.original_title) candidates.push(details.original_title);
    if (fallbackItem?.original_title) candidates.push(fallbackItem.original_title);
  } else {
    if (details?.name) candidates.push(details.name);
    if (fallbackItem?.name) candidates.push(fallbackItem.name);
    for (const tr of details?.translations?.translations || []) {
      if (tr.iso_639_1 === "en" && tr.data?.name) candidates.push(tr.data.name);
    }
    const altResults = details?.alternative_titles?.results || [];
    for (const alt of altResults) {
      if (["US", "GB", "CA", "AU", "NZ", "IE", "SG", "PH", "INT"].includes(alt.iso_3166_1) && alt.title) {
        candidates.push(alt.title);
      }
    }
    for (const alt of altResults) if (alt.title) candidates.push(alt.title);
    if (details?.original_name) candidates.push(details.original_name);
    if (fallbackItem?.original_name) candidates.push(fallbackItem.original_name);
  }

  const clean = candidates.map((t) => (t || "").trim()).filter(Boolean);
  const pureEn = clean.find((t) => isPureLatinEnglish(t));
  if (pureEn) return pureEn;

  const imdbId = details?.external_ids?.imdb_id;
  if (imdbId) {
    const cmTitle = await fetchCinemetaEnglishTitle(imdbId, isMovie ? "movie" : "series");
    if (cmTitle) return cmTitle;
  }

  return null;
}


function computeMovieBadgeForPrebuilt(details, awardsDb, activeMovieLocks, now, todayStr) {
  const releaseYear = Number(details.release_date?.slice(0, 4)) || 2020;
  const rel = movieCalendar(details, todayStr);
  const { hasHomeRelease } = rel;
  const withinFutureLimit = !rel.isUnreleased || rel.daysSinceRelease >= -MAX_FUTURE_DAYS_MOVIE;
  const isEarlyCandidate =
    !hasHomeRelease &&
    releaseYear >= 2024 &&
    withinFutureLimit &&
    (rel.isUnreleased || rel.daysSinceRelease <= MOVIE_WINDOW || Boolean(rel.upcomingHome));
  const isNewDigitalWindow =
    hasHomeRelease &&
    rel.daysSinceHome !== null &&
    rel.daysSinceHome >= 0 &&
    rel.daysSinceHome <= NEW_DIGITAL_TTL_DAYS;

  if (isEarlyCandidate) {
    const lock = activeMovieLocks.get(String(details.id));
    const valid = validateMovieLock(lock, details.external_ids?.imdb_id, now.getTime(), rel.isUnreleased);
    if (valid) {
      return { label: "نسخة مبكرة", color: "f43f5e", isDynamic: true };
    }
  }

  if (rel.isUnreleased) {
    return { label: formatArabicComingDate(details.release_date, todayStr), color: "4f46e5", isDynamic: true };
  }

  if (isEarlyCandidate) {
    if (rel.hasTheatrical) {
      const next = formatArabicDayMonth(rel.upcomingHome);
      return {
        label: "سينما",
        color: "ea580c",
        isDynamic: true,
        ...(next ? { secondaryLabel: `قادم ${next}` } : {})
      };
    }
    return { label: formatArabicComingDate(rel.upcomingHome, todayStr), color: "4f46e5", isDynamic: true };
  }

  if (isNewDigitalWindow) {
    return { label: "جديد", color: "0284c7", isDynamic: false };
  }

  const keywordsList = (details.keywords?.keywords || []).map((k) => k.name.toLowerCase());
  const isOscar =
    (awardsDb && awardsDb.oscarSet.has(details.id)) ||
    GUARANTEED_OSCAR_IDS.has(details.id) ||
    keywordsList.some((k) => k.includes("oscar winner") || k.includes("academy award winner") || k.includes("won an oscar"));
  if (isOscar) return { label: "أوسكار", color: "d97706", isDynamic: false };

  const isMajor =
    (awardsDb && awardsDb.otherAwardsSet.has(details.id)) ||
    keywordsList.some(
      (k) =>
        k.includes("palme d'or") || k.includes("cannes") || k.includes("golden globe") ||
        k.includes("bafta") || k.includes("golden lion") || k.includes("golden bear") ||
        k.includes("award winner")
    );
  if (isMajor) return { label: "جوائز كبرى", color: "b45309", isDynamic: false };
  if (releaseYear < 2000) return { label: "كلاسيكي", color: "7c3aed", isDynamic: false };
  if (hasHomeRelease || (details.release_date && details.release_date <= todayStr)) {
    return { label: "متوفر", color: "059669", isDynamic: false };
  }
  return { label: formatArabicComingDate(rel.upcomingHome || details.release_date, todayStr), color: "4f46e5", isDynamic: true };
}

async function computeSeriesBadgeForPrebuilt(details, activeSeriesLocks, seasonCache, now, todayStr, fetchMeta = null) {
  let cinemetaOverlay = null;
  if (shouldFetchCinemetaForSeriesBadge(details)) {
    const cinemetaVideos = await getCachedCinemetaSeriesVideos(details.external_ids?.imdb_id);
    cinemetaOverlay = buildCinemetaSeriesOverlay(details, cinemetaVideos, todayStr);
    if (cinemetaOverlay) details = cinemetaOverlay.details;
  }
  const maxLeakCheckDate = releaseDay(now.getTime() + MAX_FUTURE_DAYS_SERIES * 86400000);
  const firstAirStr = details.first_air_date || "";
  const lastAirStr = details.last_air_date || "";
  const lastAir = lastAirStr ? new Date(lastAirStr + "T00:00:00Z") : null;
  const lastEp = details.last_episode_to_air;
  const nextEp = details.next_episode_to_air;
  const activeSeason = Math.max(1, Number(nextEp?.season_number || lastEp?.season_number || 1));

  if (details.status === "Ended" && (!lastAir || (now - lastAir) / 86400000 > 14)) {
    return { label: "منتهي", color: "059669", isDynamic: false };
  }
  if (details.status === "Canceled" && (!lastAir || (now - lastAir) / 86400000 > 14)) {
    return { label: "ملغى", color: "dc2626", isDynamic: false };
  }

  const isUnscheduledOrDistant =
    details.status === "Planned" ||
    details.status === "Pilot" ||
    (!lastEp && (!nextEp || !nextEp.air_date)) ||
    !firstAirStr ||
    firstAirStr > maxLeakCheckDate ||
    (nextEp && (!nextEp.air_date || nextEp.air_date > maxLeakCheckDate) && !lastEp);

  const lock = !isUnscheduledOrDistant ? activeSeriesLocks.get(`${details.id}:${activeSeason}`) : null;
  const validLock = lock?.status === "active" && lock?.seriesLockVer === SERIES_LOCK_VER ? lock : null;
  const needsSeason = Boolean(validLock) || Boolean(nextEp) || (lastAir && (now - lastAir) / 86400000 <= 14);

  let seasonData = null;
  if (needsSeason) {
    const sk = `${details.id}:${activeSeason}`;
    if (cinemetaOverlay?.seasonSnapshot?.has(activeSeason)) {
      seasonData = cinemetaOverlay.seasonSnapshot.get(activeSeason);
    } else if (seasonCache.has(sk)) {
      seasonData = seasonCache.get(sk);
    } else {
      seasonData = await fetchJsonSafe(
        `https://api.themoviedb.org/3/tv/${details.id}/season/${activeSeason}?api_key=${ENV.TMDB_API_KEY}&language=en-US`,
        TMDB_TIMEOUT_MS, 1
      );
      if (shouldScannerRescueSeasonWithTvMaze(seasonData, details, activeSeason, todayStr)) {
        const tvMazePrebuilt = await getCachedTvMazeSeasonData(details, activeSeason);
        seasonData = mergeSeasonDataWithTvMaze(seasonData, tvMazePrebuilt, activeSeason);
      }
      seasonCache.set(sk, seasonData);
    }
  }

  if (needsSeason && !seasonData && fetchMeta) fetchMeta.seasonFetchFailed = true;

  if (validLock && details.status !== "Ended" && details.status !== "Canceled" && Array.isArray(seasonData?.episodes)) {
    if (validateSeriesLock(validLock, details.external_ids?.imdb_id, activeSeason, now.getTime())) {
      const dates = new Map(seasonData.episodes.map((e) => [Number(e.episode_number), e.air_date]));
      const nums = [
        ...new Set(
          validLock.confirmed
            .filter((e) => e && Number.isInteger(e.episode) && e.episode > 0 && e.airDate === dates.get(e.episode) && e.airDate > todayStr && e.airDate <= maxLeakCheckDate)
            .map((e) => e.episode)
        )
      ].sort((a, b) => a - b);
      if (nums.length > 0) {
        const target = details.seasons?.find((s) => Number(s.season_number) === activeSeason);
        const total = target?.episode_count > 0 ? Number(target.episode_count) : 0;
        return { label: episodeLabel(nums, total === dates.size ? total : 0), color: "f43f5e", isDynamic: true };
      }
    }
  }

  if (isUnscheduledOrDistant || !firstAirStr || firstAirStr > todayStr) {
    return { label: formatArabicComingDate(firstAirStr, todayStr), color: "4f46e5", isDynamic: true };
  }

  const todayBatch = getBatchInfoFromSeason(seasonData, todayStr, getExpectedSeasonEpisodeCount(details, activeSeason));
  if (
    (nextEp && nextEp.air_date === todayStr) ||
    (lastEp && lastEp.air_date === todayStr) ||
    (todayBatch && todayBatch.sameDayEps.length > 0)
  ) {
    const { todayAnchorEp, minFloorEp } = resolveTodayAnchorAndFloor(details, seasonData, activeSeason, todayStr);
    return buildValidatedSeriesBadge({ prefix: "اليوم", batchInfo: todayBatch, anchorEpNum: todayAnchorEp, minFloorEp, allowExceedAnchor: true, conflictFallbackLabel: "اليوم", color: "0284c7", isDynamic: true, fullSeasonLabel: "الموسم كامل", season: activeSeason, airDate: todayStr });
  }

  const trueOfficialAiredEp = getTrueOfficialAiredEpisodeFromSeason(details, activeSeason, todayStr, seasonData);
  const effectiveLastEpNum = Math.max(
    lastEp && (!trueOfficialAiredEp || Number(lastEp.season_number) === activeSeason) ? Number(lastEp.episode_number) : 0,
    trueOfficialAiredEp
  );

  if ((lastAir && lastAir <= now && lastEp) || effectiveLastEpNum > 0) {
    const epSeason = trueOfficialAiredEp > 0 ? activeSeason : Number(lastEp?.season_number || activeSeason);
    let effectiveAirStr = lastAirStr;
    if (
      trueOfficialAiredEp &&
      (activeSeason !== lastEp?.season_number || effectiveLastEpNum > Number(lastEp?.episode_number || 0)) &&
      seasonData?.episodes
    ) {
      const latestObj = seasonData.episodes.find((e) => Number(e?.episode_number) === effectiveLastEpNum);
      if (latestObj?.air_date) effectiveAirStr = latestObj.air_date;
    }
    const effectiveLastAir = effectiveAirStr ? new Date(effectiveAirStr + "T00:00:00Z") : lastAir;
    const daysSinceLastAir = effectiveLastAir ? (now - effectiveLastAir) / 86400000 : 999;

    if (daysSinceLastAir <= 14 && effectiveAirStr) {
      const batchInfo = getBatchInfoFromSeason(seasonData, effectiveAirStr, getExpectedSeasonEpisodeCount(details, epSeason));
      const isSeasonCompletedNow =
        details.status === "Ended" ||
        details.status === "Canceled" ||
        Boolean(batchInfo?.isFullSeasonSingleDrop) ||
        Boolean(batchInfo?.reachesSeasonEnd && !nextEp);
      const newBadgeWindowDays = isSeasonCompletedNow ? 4 : 7;

      if (batchInfo && batchInfo.isFullSeasonSingleDrop) {
        if (daysSinceLastAir <= 4) {
          return { label: epSeason > 1 ? `موسم جديد ${epSeason}` : "موسم جديد 1", color: "7c3aed", isDynamic: true };
        }
      } else {
        if (epSeason > 1 && effectiveLastEpNum === 1 && daysSinceLastAir <= 14) {
          return { label: `موسم جديد ${epSeason}`, color: "7c3aed", isDynamic: true };
        }
        if (daysSinceLastAir <= newBadgeWindowDays) {
        return buildValidatedSeriesBadge({ prefix: "جديد", batchInfo, anchorEpNum: effectiveLastEpNum, allowExceedAnchor: false, color: "ea580c", isDynamic: true, season: epSeason, airDate: effectiveAirStr });
        }
      }
    }
  }

  if (nextEp && nextEp.air_date && nextEp.air_date > todayStr) {
    const nextDayMonth = formatArabicDayMonth(nextEp.air_date);
    if (nextEp.episode_number === 1 && nextEp.season_number > 1 && nextDayMonth) {
      return { label: `موسم ${nextEp.season_number} قريباً ${nextDayMonth}`, color: "4f46e5", isDynamic: true };
    }
    if (nextDayMonth) {
      return { label: "مستمر", color: "ad1681", secondaryLabel: `قادم ${nextDayMonth}`, isDynamic: true };
    }
  }

  if (details.status === "Ended") return { label: "منتهي", color: "059669", isDynamic: false };
  if (details.status === "Canceled") return { label: "ملغى", color: "dc2626", isDynamic: false };
  return { label: "مستمر", color: "ad1681", isDynamic: false };
}

async function syncAwardsToKv(now) {
  let existing = null;
  let existingReadFailed = false;
  try {
    const doc = await kvGetJson(AWARDS_KV_KEY, true);
    if (validateAwardsDoc(doc)) existing = doc;
  } catch {
    existingReadFailed = true;
  }
  const toSets = (oscarIds, otherAwardIds) => ({
    oscarSet: new Set([...GUARANTEED_OSCAR_IDS, ...(oscarIds || [])]),
    otherAwardsSet: new Set(otherAwardIds || [])
  });

  try {
    const refreshMs = existing?.complete === false ? AWARDS_PARTIAL_REFRESH_MS : AWARDS_REFRESH_MS;
    const existingTs = Date.parse(existing?.updatedAt || "");
    if (existing && Number.isFinite(existingTs) && now.getTime() - existingTs < refreshMs) {
      return toSets(existing.oscarIds, existing.otherAwardIds);
    }

    // ok=false when any page is missing, so a short list is never mistaken for the full one.
    const fetchListAllPages = async (listId, maxPages) => {
      const pageUrl = (p) => `https://api.themoviedb.org/3/list/${listId}?api_key=${ENV.TMDB_API_KEY}&page=${p}`;
      const first = await fetchJsonSafe(pageUrl(1));
      if (!Array.isArray(first?.items)) return { ok: false, ids: [] };
      const totalPages = Math.min(first.total_pages || 1, maxPages);
      const nums = Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) => i + 2);
      const pages = [first, ...(await mapWithConcurrency(nums, 4, (p) => fetchJsonSafe(pageUrl(p))))];
      return {
        ok: pages.every((pd) => Array.isArray(pd?.items)),
        ids: pages.flatMap((pd) => (Array.isArray(pd?.items) ? pd.items : [])).map((m) => m?.id).filter(Boolean)
      };
    };

    const [bestPic, oscarAll, goldenGlobe] = await Promise.all([
      fetchListAllPages(28, 6),
      fetchListAllPages(3679, 8),
      fetchListAllPages(3682, 8)
    ]);

    // A list that failed keeps its previously stored IDs instead of wiping them.
    const oscarOk = bestPic.ok && oscarAll.ok;
    const oscarIds = [...new Set([...GUARANTEED_OSCAR_IDS, ...bestPic.ids, ...oscarAll.ids, ...(oscarOk ? [] : existing?.oscarIds || [])])];
    const otherAwardIds = [...new Set([...goldenGlobe.ids, ...(goldenGlobe.ok ? [] : existing?.otherAwardIds || [])])];
    const complete = oscarOk && goldenGlobe.ok;
    const gotAny = bestPic.ids.length + oscarAll.ids.length + goldenGlobe.ids.length > 0;

    if (!complete) console.warn("[AWARDS] TMDB list incomplete; kept stored IDs, retrying in 2h");
    // With an unreadable stored copy, a partial result could overwrite better data.
    if (gotAny && (complete || !existingReadFailed)) {
      if (await kvPutJson(AWARDS_KV_KEY, { version: 1, oscarIds, otherAwardIds, complete, updatedAt: now.toISOString() }, 7 * 86400)) {
        stats.awardsRefreshed = true;
      }
    }
    return toSets(oscarIds, otherAwardIds);
  } catch (err) {
    console.warn("[AWARDS SYNC WARN]", err?.name || "UNKNOWN");
  }
  return toSets(existing?.oscarIds, existing?.otherAwardIds);
}

// A row of the previous snapshot, without what only its own run knew: an early release has no lock
// that confirms it any more, and "اليوم" may have been yesterday.
function refreshCarriedRow(row, fromDay, todayStr) {
  const plain = { ...row, label: undefined, color: undefined, secondaryLabel: undefined, stateHash: undefined };
  if (row.color === "f43f5e" || isComingDateDue(row.label, todayStr)) return plain;
  if (isComingDateDue(row.secondaryLabel, todayStr)) row = { ...row, secondaryLabel: undefined, stateHash: undefined };
  if (!row.label || fromDay === todayStr) return row;
  const rolled = deriveTimeAwareEpisodePresentation({ label: row.label, color: row.color, airDate: fromDay, isFullSeason: row.label === "الموسم كامل" }, todayStr);
  if (rolled.expired) return plain;
  return rolled.timeShifted ? { ...row, label: rolled.entry.label, color: rolled.entry.color, stateHash: rolled.entry.stateHash } : row;
}

let _lastPosterStateSync = null;
async function buildPrebuiltCatalogsBundle(activeMovieLocks, activeSeriesLocks, awardsDb, now, todayStr) {
  const past45Days = releaseDay(now.getTime() - 45 * 86400000);
  const next14Days = releaseDay(now.getTime() + 14 * 86400000);
  const detailsCache = new Map();
  const seasonCache = new Map();
  const unreadable = [];
  const [consistentSnap, prevMassDropGuardDoc, prevProgressDoc, prevPublishHealthDoc, prevPosterHistoryDoc] = await Promise.all([
    resolveConsistentSnapshotFromKv((k) => kvReadPublished(k, unreadable), { nowMs: now.getTime(), todayStr }),
    kvGetJson(MASS_DROP_GUARD_KV_KEY).catch(() => null), kvReadPublished(EPISODE_PROGRESS_KV_KEY, unreadable),
    kvReadPublished(PUBLISH_HEALTH_KV_KEY, unreadable), kvReadPublished(POSTER_HISTORY_KV_KEY, unreadable)
  ]);
  const prevPointerDoc = consistentSnap.pointer || null;
  const prevPosterStateDoc = consistentSnap.posterState || null;
  const restoredEntries = mergeEpisodeProgressIntoPosterEntries(prunePosterStateEntries(prevPosterStateDoc?.entries || {}, now.getTime()), prevProgressDoc?.entries || {});
  _lastPosterStateSync = {
    publishBlock: findPublishBlock(unreadable), unreadable,
    generationId: buildGenerationId(now), consistentSnap, prevPointerDoc, prevMassDropGuardDoc, prevProgressDoc, prevPublishHealthDoc,
    prevDoc: prevPosterStateDoc, recoverySource: consistentSnap.source, recoveryRollbackReason: consistentSnap.rollbackReason,
    entries: restoredEntries, historyEntries: (prevPosterHistoryDoc?.entries && typeof prevPosterHistoryDoc.entries === "object") ? { ...prevPosterHistoryDoc.entries } : {},
    reconciledSeriesMap: new Map(), changed: !prevPosterStateDoc, historyChanged: false, checkedCount: 0, sourceErrors: 0, regressionsBlocked: 0, rangeShrinksBlocked: 0
  };

  const getDetails = async (mediaType, tmdbId) => {
    const key = `${mediaType}:${tmdbId}`;
    if (detailsCache.has(key)) return detailsCache.get(key);
    const isMovie = mediaType === "movie";
    const endpoint = isMovie ? "movie" : "tv";
    const append = isMovie
      ? "release_dates,external_ids,keywords,alternative_titles,translations"
      : "external_ids,keywords,alternative_titles,translations";
    const data = await fetchJsonSafe(
      `https://api.themoviedb.org/3/${endpoint}/${tmdbId}?api_key=${ENV.TMDB_API_KEY}&language=en-US&append_to_response=${append}`
    );
    detailsCache.set(key, data);
    return data;
  };

  // The whole story of a row whose story is not in Arabic.
  const englishStories = new Map();
  const buildItemRow = async (mediaType, item, isTodayCatalog = false, requireEarlyOnly = false, isWanted = () => true) => {
    const isMovie = mediaType === "movie";
    const tmdbId = String(item.id);
    const details = await getDetails(mediaType, tmdbId);
    if (!details?.id) {
      if (!isMovie && _lastPosterStateSync) {
        _lastPosterStateSync.sourceErrors += 1;
        const prevE = _lastPosterStateSync.entries[String(tmdbId)] || null;
        if (prevE) {
          const recErr = reconcileSeriesPosterState(prevE, null, { nowMs: now.getTime(), todayStr, sourceState: "source_error" });
          if (recErr) {
            if (recErr.changed) _lastPosterStateSync.changed = true;
            if (recErr.historyEvent && appendPosterHistoryEvent(_lastPosterStateSync.historyEntries, tmdbId, recErr.historyEvent)) _lastPosterStateSync.historyChanged = true;
            if (recErr.entry) _lastPosterStateSync.entries[String(tmdbId)] = recErr.entry;
            else delete _lastPosterStateSync.entries[String(tmdbId)];
          }
        }
      }
      return null;
    }
    if (!details.poster_path || !isWanted(details)) return null;

    const isIndianBlocked =
      EXCLUDED_INDIAN_LANGS.has(details.original_language) ||
      (Array.isArray(details.origin_country) && details.origin_country.includes("IN")) ||
      (Array.isArray(details.production_countries) && details.production_countries.some((c) => c.iso_3166_1 === "IN"));
    if (isIndianBlocked || isUnwantedWork(details, item, isMovie)) return null;

    if (isTodayCatalog && Array.isArray(details.genres) && details.genres.some((g) => Number(g.id) === 10766)) {
      return null;
    }

    const title = await resolvePrebuiltTitle(details, item, isMovie);
    if (!title) return null;

    const seriesMemoKey = (!isMovie && details?.id) ? String(details.id) : null;
    const memoized = seriesMemoKey && _lastPosterStateSync?.reconciledSeriesMap?.get(seriesMemoKey);
    const badgeFetchMeta = {};
    const badgeInfo = memoized ? { ...memoized.badgeInfo } : (isMovie ? computeMovieBadgeForPrebuilt(details, awardsDb, activeMovieLocks, now, todayStr) : await computeSeriesBadgeForPrebuilt(details, activeSeriesLocks, seasonCache, now, todayStr, badgeFetchMeta));

    if (requireEarlyOnly && badgeInfo.color !== "f43f5e") return null;
    if (!memoized && !isMovie && details?.id && _lastPosterStateSync) {
      _lastPosterStateSync.checkedCount += 1;
      if (badgeFetchMeta.seasonFetchFailed) _lastPosterStateSync.sourceErrors += 1;
      const isConflict = Boolean(badgeInfo?.batchDecision?.startsWith("conflict_"));
      const isSeasonErrorDegraded = Boolean(badgeFetchMeta.seasonFetchFailed && (!badgeInfo?.label || badgeInfo.label === "مستمر"));
      const sourceState = isSeasonErrorDegraded ? "source_error" : (isConflict ? "conflict" : (badgeInfo?.label ? "ok" : "expired"));
      const candidatePayload = (!isSeasonErrorDegraded && badgeInfo?.label) ? {
        tmdbId: details.id, season: badgeInfo.season || Number(details.last_episode_to_air?.season_number || 1),
        lastVerifiedEp: badgeInfo.lastVerifiedEp ?? null, rangeStart: badgeInfo.rangeStart ?? null, rangeEnd: badgeInfo.rangeEnd ?? null,
        airDate: badgeInfo.airDate || details.last_episode_to_air?.air_date || null, isFullSeason: Boolean(badgeInfo.isFullSeason),
        label: badgeInfo.label, color: badgeInfo.color, secondaryLabel: badgeInfo.secondaryLabel || null, isDynamic: Boolean(badgeInfo.isDynamic)
      } : null;
      const dataCompleteness = badgeFetchMeta.seasonFetchFailed ? "partial_no_season" : "complete";
      const prevSeriesEntry = _lastPosterStateSync.entries[String(details.id)] || null;
      const candSeason = candidatePayload?.season || Number(details.last_episode_to_air?.season_number || 1);
      const cachedSeasonForSplit = seasonCache.get(String(details.id) + ":" + String(candSeason)) || null;
      const splitCheck = detectConfirmedRangeSplit(prevSeriesEntry, cachedSeasonForSplit, candidatePayload?.rangeStart, candidatePayload?.rangeEnd, candidatePayload?.airDate, { dataCompleteness, currentGenerationId: _lastPosterStateSync.generationId, nowMs: now.getTime() });
      const rec = reconcileSeriesPosterState(prevSeriesEntry, candidatePayload, { nowMs: now.getTime(), todayStr, sourceState, dataCompleteness, rangeSplitConfirmed: splitCheck.confirmed, pendingRangeSplitKey: splitCheck.splitDetected ? splitCheck.splitKey : null, pendingRangeSplit: splitCheck.splitDetected ? splitCheck.pendingRangeSplit : null, seriesStatus: details.status || null });
      if (rec?.decision === "preserved_against_regression" || rec?.decision === "preserved_season_regression") _lastPosterStateSync.regressionsBlocked += 1;
      if (rec?.decision === "preserved_range_against_shrinkage") _lastPosterStateSync.rangeShrinksBlocked += 1;
      if (rec) {
        if (rec.changed) _lastPosterStateSync.changed = true;
        if (rec.historyEvent && appendPosterHistoryEvent(_lastPosterStateSync.historyEntries, details.id, rec.historyEvent)) {
          _lastPosterStateSync.historyChanged = true;
        }
        if (rec.entry) {
          _lastPosterStateSync.entries[String(details.id)] = rec.entry;
          if (badgeInfo) {
            badgeInfo.label = rec.entry.label; badgeInfo.color = rec.entry.color;
            badgeInfo.secondaryLabel = rec.entry.secondaryLabel || undefined; badgeInfo.stateHash = rec.entry.stateHash;
          }
        } else {
          delete _lastPosterStateSync.entries[String(details.id)];
        }
      }
      if (seriesMemoKey) _lastPosterStateSync.reconciledSeriesMap.set(seriesMemoKey, { badgeInfo: badgeInfo ? { ...badgeInfo } : null, seasonFetchFailed: Boolean(badgeFetchMeta.seasonFetchFailed) });
    }

    const contentId = details.external_ids?.imdb_id || `tmdb:${details.id}`;
    const ratingVal = Number(item.vote_average || details.vote_average || 0);
    const imdbRating = ratingVal > 0 ? ratingVal.toFixed(1) : undefined;
    const dateStr = isMovie ? (item.release_date || details.release_date) : (item.first_air_date || details.first_air_date);
    const year = dateStr ? dateStr.split("-")[0] : "";
    const story = resolveArabicOrEnglishOverview(details, item.overview);
    if (needsArabicStory(story)) englishStories.set(contentId, story);
    const overview = shortenStory(story);

    const row = {
      id: contentId,
      type: mediaType,
      name: title,
      posterPath: details.poster_path,
      ...(details.backdrop_path ? { backdropPath: details.backdrop_path } : {}),
      label: badgeInfo.label,
      color: badgeInfo.color,
      ...(badgeInfo.secondaryLabel ? { secondaryLabel: badgeInfo.secondaryLabel } : {}),
      ...(imdbRating ? { imdbRating } : {}),
      releaseInfo: year,
      overview,
      ...(badgeInfo.stateHash ? { stateHash: badgeInfo.stateHash } : {}),
      isDynamic: Boolean(badgeInfo.isDynamic)
    };

    if (isTodayCatalog) {
      // A failed season lookup says nothing about today: keep what TMDB listed.
      const seasonFetchFailed = memoized ? Boolean(memoized.seasonFetchFailed) : Boolean(badgeFetchMeta.seasonFetchFailed);
      if (!seasonFetchFailed && !isTodayCatalogLabel(row.label, row.color)) return null;
      return { ...row, _todayRank: getTodayCatalogRank(details) };
    }
    return row;
  };

  const catalogs = {};

  // 1. Dedicated Early Releases catalogs (from active locks)
  const earlyMovieIds = [...activeMovieLocks.entries()]
    .filter(([, v]) => v?.status === "active" && v.filterVer === MOVIE_FILTER_VER)
    .sort((a, b) => Date.parse(b[1].updatedAt || 0) - Date.parse(a[1].updatedAt || 0))
    .slice(0, 20)
    .map(([id]) => ({ id }));
  const earlyMovieRows = (await mapWithConcurrency(earlyMovieIds, 5, (it) => buildItemRow("movie", it, false, true))).filter(Boolean);
  catalogs["movie:mov-early"] = earlyMovieRows;

  const seenEarlySeries = new Set();
  const earlySeriesIds = [...activeSeriesLocks.entries()]
    .filter(([, v]) => v?.status === "active" && v.seriesLockVer === SERIES_LOCK_VER)
    .sort((a, b) => Date.parse(b[1].updatedAt || 0) - Date.parse(a[1].updatedAt || 0))
    .map(([key]) => key.split(":")[0])
    .filter((tvId) => {
      if (seenEarlySeries.has(tvId)) return false;
      seenEarlySeries.add(tvId);
      return true;
    })
    .slice(0, 20)
    .map((id) => ({ id }));
  const earlySeriesRows = (await mapWithConcurrency(earlySeriesIds, 5, (it) => buildItemRow("series", it, false, true))).filter(Boolean);
  catalogs["series:tv-early"] = earlySeriesRows;

  // 2. Core Page-1 Default Catalogs
  const coreDefs = [
    {
      key: "movie:mov-trending",
      type: "movie",
      url: `https://api.themoviedb.org/3/trending/movie/week?api_key=${ENV.TMDB_API_KEY}&page=1&language=en-US`
    },
    {
      key: "movie:mov-popular",
      type: "movie",
      url: `https://api.themoviedb.org/3/discover/movie?api_key=${ENV.TMDB_API_KEY}&sort_by=popularity.desc&primary_release_date.lte=${todayStr}&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&page=1&language=en-US`
    },
    {
      key: "movie:mov-new",
      type: "movie",
      url: `https://api.themoviedb.org/3/discover/movie?api_key=${ENV.TMDB_API_KEY}&sort_by=primary_release_date.desc&primary_release_date.lte=${todayStr}&vote_count.gte=6&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&page=1&language=en-US`
    },
    {
      key: "movie:mov-now",
      type: "movie",
      url: `https://api.themoviedb.org/3/discover/movie?api_key=${ENV.TMDB_API_KEY}&sort_by=popularity.desc&with_release_type=2|3&release_date.gte=${past45Days}&release_date.lte=${todayStr}&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&page=1&language=en-US`
    },
    {
      key: "series:tv-trending",
      type: "series",
      url: `https://api.themoviedb.org/3/trending/tv/week?api_key=${ENV.TMDB_API_KEY}&page=1&language=en-US`
    },
    {
      key: "series:tv-popular",
      type: "series",
      url: `https://api.themoviedb.org/3/discover/tv?api_key=${ENV.TMDB_API_KEY}&sort_by=popularity.desc&first_air_date.lte=${todayStr}&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&without_genres=10763,10764,10767&page=1&language=en-US`
    },
    {
      key: "series:tv-today",
      type: "series",
      isToday: true,
      url: `https://api.themoviedb.org/3/discover/tv?api_key=${ENV.TMDB_API_KEY}&sort_by=popularity.desc&air_date.gte=${todayStr}&air_date.lte=${todayStr}&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&without_genres=10763,10764,10766,10767&page=1&language=en-US`
    },
    {
      key: "series:tv-now",
      type: "series",
      url: `https://api.themoviedb.org/3/discover/tv?api_key=${ENV.TMDB_API_KEY}&sort_by=popularity.desc&air_date.gte=${todayStr}&air_date.lte=${next14Days}&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&without_genres=10763,10764,10767&page=1&language=en-US`
    },
    { key: RAMADAN_KEY, type: "series", isRamadan: true }
  ];

  const failedKeys = [], catalogsFetchedAt = {};
  const fetchedLists = await mapWithConcurrency(coreDefs, 4, async (def) => ({
    def,
    data: def.isRamadan ? await fetchRamadanList(todayStr) : await fetchJsonSafe(def.url)
  }));

  for (const { def, data } of fetchedLists) {
    if (!Array.isArray(data?.results)) { failedKeys.push(def.key); continue; }
    const tvEx = def.isToday ? EXCLUDED_TODAY_TV_GENRES : EXCLUDED_TV_GENRES;
    const filtered = data.results.filter((item) => {
      if (!item?.id || !item.poster_path) return false;
      if (EXCLUDED_INDIAN_LANGS.has(item.original_language)) return false;
      if (Array.isArray(item.origin_country) && item.origin_country.includes("IN")) return false;
      if (def.isRamadan) return isRamadanGenre(item.genre_ids);
      if (def.type === "series" && Array.isArray(item.genre_ids) && item.genre_ids.some((g) => tvEx.has(g))) {
        return false;
      }
      return true;
    });

    let rows = (await mapWithConcurrency(filtered, 6, (it) => buildItemRow(def.type, it, Boolean(def.isToday), false, def.isRamadan ? (details) => beganInRamadan(details, todayStr) : undefined))).filter(Boolean);
    const unanswered = filtered.filter((item) => !detailsCache.get(`${def.type}:${item.id}`)?.id).length;
    if (unanswered * 2 > filtered.length) { failedKeys.push(def.key); continue; }
    if (def.isToday) {
      rows.sort((a, b) => (a._todayRank || 0) - (b._todayRank || 0));
      rows = rows.map(({ _todayRank, ...clean }) => clean);
    }
    if (def.isRamadan) rows = sortRamadanFirst(rows, (row) => row.label).slice(0, MAX_RAMADAN_ROWS);
    // Only "Today" and Ramadan, before its series are announced, can really be empty. For the others, no title to show means that TMDB did not answer properly.
    if (rows.length > 0) { catalogs[def.key] = rows; catalogsFetchedAt[def.key] = now.toISOString(); }
    else if (!def.isToday && !def.isRamadan) failedKeys.push(def.key);
  }

  // 3. Lists that failed come from the previous snapshot, while they are recent.
  const carriedKeys = failedKeys.filter((key) => {
    const previous = consistentSnap.prebuilt, rows = previous?.catalogs?.[key];
    if (!Array.isArray(rows) || !rows.length || !isPrebuiltListFresh(previous, key, now.getTime())) return false;
    return key !== "series:tv-today" || previous.day === todayStr;
  });
  const builtRows = new Map(Object.values(catalogs).flat().map((row) => [row.id, row]));
  for (const key of carriedKeys) {
    const previous = consistentSnap.prebuilt;
    catalogs[key] = previous.catalogs[key].map((row) => builtRows.get(row.id) || refreshCarriedRow(row, previous.day, todayStr));
    catalogsFetchedAt[key] = previous.catalogsFetchedAt?.[key] || previous.generatedAt;
  }
  await addArabicStories(Object.values(catalogs).flat(), englishStories);
  stats.catalogsFailed = failedKeys.length;
  stats.catalogsCarried = carriedKeys.length;
  const isNoneBuilt = !coreDefs.some(({ key }) => catalogs[key]?.length && !carriedKeys.includes(key));
  if (isNoneBuilt) _lastPosterStateSync.publishBlock ||= failedKeys.length === coreDefs.length ? "core_lists_failed" : "core_lists_empty";
  else if (failedKeys.length) console.warn(`::warning::TMDB gave no usable answer for ${failedKeys.join(", ")}. Taken from the previous snapshot: ${carriedKeys.join(", ") || "none"}.`);

  return {
    schema: 1,
    version: SCANNER_VERSION,
    day: todayStr,
    generationId: _lastPosterStateSync?.generationId || buildGenerationId(now),
    generatedAt: now.toISOString(),
    catalogsFetchedAt,
    catalogs
  };
}

// Puts the translated stories into the rows, and leaves the missing ones to the Worker.
async function addArabicStories(rows, englishStories) {
  const waiting = rows.filter((row) => englishStories.has(row.id));
  const texts = new Map(waiting.map((row) => [storyKey(englishStories.get(row.id)), { text: englishStories.get(row.id), title: row.name }]));
  const keys = [...texts.keys()];
  if (!keys.length) return;
  const stored = {};
  try {
    for (let i = 0; i < keys.length; i += KV_BULK_KEYS) Object.assign(stored, await kvGetMany(keys.slice(i, i + KV_BULK_KEYS)));
  } catch (err) {
    console.warn(`[STORIES] translations could not be read: ${err?.message || err}`);
    return;
  }
  for (const row of waiting) {
    const ar = stored[storyKey(englishStories.get(row.id))]?.ar;
    if (ar) { row.overview = shortenStory(ar); stats.storiesTranslated++; }
  }
  const missing = keys.filter((key) => !stored[key]).map((key) => texts.get(key));
  stats.storiesMissing = missing.length;
  if (missing.length) await kvPutJson(STORY_QUEUE_KV_KEY, { schema: 1, stories: missing.slice(0, KV_BULK_KEYS) }, STORY_QUEUE_TTL_SEC);
}

// New series by their first day, and every series with an episode in that month: an older one can
// have a new season in Ramadan. The most popular come first.
async function fetchRamadanList(todayStr) {
  const found = new Map();
  for (const dateField of ["air_date", "first_air_date"]) {
    for (let page = 1; page <= RAMADAN_PAGES; page++) {
      const data = await fetchJsonSafe(ramadanListUrl(todayStr, ENV.TMDB_API_KEY, page, dateField));
      if (!Array.isArray(data?.results)) return null;
      for (const item of data.results) if (item?.id && !found.has(item.id)) found.set(item.id, item);
      if (page >= Number(data.total_pages || 1)) break;
    }
  }
  return { results: [...found.values()].sort((a, b) => (b.popularity || 0) - (a.popularity || 0)) };
}

// -------------------- Entry Point --------------------

async function main() {
  assertEnv();
  const startMs = Date.now();
  const now = new Date();
  const todayStr = releaseDay(now);
  let phaseStartMs = startMs;
  const endPhase = (name) => {
    const endMs = Date.now();
    stats.phaseSec[name] = Math.round((endMs - phaseStartMs) / 100) / 10;
    phaseStartMs = endMs;
  };

  console.log(`=== Nuvio Scanner v${SCANNER_VERSION} (Hysteresis 2/3 | strict-v12 / seq-v13) ===`);

  if (process.env.GITHUB_EVENT_NAME === "schedule" && process.env.FORCE_SCAN !== "true") {
    const recentHb = await kvGetJson(`${LOCK_NAMESPACE}:scanner:heartbeat`).catch(() => null);
    const skipCheck = shouldSkipBackupScheduledRun(recentHb, startMs, { eventName: process.env.GITHUB_EVENT_NAME });
    if (skipCheck.skip) {
      console.log(`[BACKUP-GUARD] ${skipCheck.reason} — skipping redundant GitHub scheduled scan.`);
      return;
    }
  }

  const manifestCheck = await fetchJsonSafe(`${AIO_BASE_URL}/manifest.json`, 15000, 1);
  // Catalogs, badges and awards come from TMDB. Without AIOStreams only the early-release
  // scan is skipped (existing locks stay untouched); the snapshot is still published.
  const aioAvailable = Boolean(manifestCheck?.id);
  if (!aioAvailable) {
    console.error("[DEGRADED] AIOStreams Stable manifest unreachable. Skipping the early-release scan; locks are kept and catalogs are still published.");
  }

  const allKeys = await kvListKeys(`${LOCK_NAMESPACE}:`);
  const lockKeys = allKeys.filter(
    (k) =>
      k !== `${LOCK_NAMESPACE}:scanner:heartbeat` &&
      k !== `${LOCK_NAMESPACE}:scanner:lastRun` &&
      k !== SCHEDULE_KEY &&
      k !== AWARDS_KV_KEY &&
      k !== PREBUILT_KV_KEY &&
      !k.startsWith(`${LOCK_NAMESPACE}:movie-request:`)
  );
  stats.existingKeysFound = lockKeys.length;

  const existingLockMap = new Map();
  const lockedMovieIds = new Set();
  const lockedSeriesIds = new Set();
  const lockedSeriesKeysByTvId = new Map();
  const movieKeyRe = new RegExp(`^${LOCK_NAMESPACE}:movie:(\\d+)$`);
  const tvKeyRe = new RegExp(`^${LOCK_NAMESPACE}:tv:(\\d+):s(\\d+):range$`);
  const hintKeyRe = new RegExp(`^${LOCK_NAMESPACE}:movie-request:(\\d+)$`);

  scheduleWritable = true;
  try { loadSchedule(await kvGetJson(SCHEDULE_KEY,true),now.getTime()); }
  catch { scanSchedule.clear(); scheduleWritable = false; stats.scheduleReadErrors++; console.warn("[SCHEDULE] read failed; full scan without saved cooldowns"); }

  rememberDueTitles(now.getTime());

  liveActiveMovieLocks.clear();
  liveActiveSeriesLocks.clear();
  await mapWithConcurrency(lockKeys, 8, async (fullKey) => {
    const movieMatch = fullKey.match(movieKeyRe);
    if (movieMatch) {
      const val = await kvGetJson(fullKey,true);
      if (val) {
        existingLockMap.set(fullKey, val);
        lockedMovieIds.add(movieMatch[1]);
        if (val.status === "active" && val.filterVer === MOVIE_FILTER_VER && !val.isNewDigital) {
          liveActiveMovieLocks.set(movieMatch[1], val);
        }
      }
      return;
    }

    const tvMatch = fullKey.match(tvKeyRe);
    if (tvMatch) {
      const val = await kvGetJson(fullKey,true);
      if (val) {
        existingLockMap.set(fullKey, val);
        lockedSeriesIds.add(tvMatch[1]);
        const list = lockedSeriesKeysByTvId.get(tvMatch[1]) || [];
        list.push(fullKey);
        lockedSeriesKeysByTvId.set(tvMatch[1], list);
        if (val.status === "active" && val.seriesLockVer === SERIES_LOCK_VER) {
          liveActiveSeriesLocks.set(`${tvMatch[1]}:${tvMatch[2]}`, val);
        }
      }
    }
  });

  if (stats.processingErrors) throw new Error("Existing lock read failed; aborting to preserve locks");
  endPhase("locks");
  if (aioAvailable) {
    const { movieIds, seriesIds, rotatingAsian } = await fetchTmdbCandidates(todayStr);

    // إعادة التدوير مع الحذف الفوري عند إتمام الفحص لمنع احتكار الطلبات المتعثرة
    const hints = allKeys.map((k) => k.match(hintKeyRe)?.[1]).filter(Boolean);
    const offset = (Math.floor(Date.now() / 1800000) * MAX_PRIORITY_HINTS_PER_RUN) % Math.max(1, hints.length);
    const priority = hints
      .slice(offset)
      .concat(hints.slice(0, offset))
      .slice(0, MAX_PRIORITY_HINTS_PER_RUN);
    const priorityHintSet = new Set(priority);

    const discoveredMovies = new Set(movieIds);
    const discoveredSeries = new Set(seriesIds);
    for (const id of movieIds) touchDiscovery("movie",id,now.getTime());
    for (const id of seriesIds) touchDiscovery("series",id,now.getTime());
    const baseMovies = new Set([...priority,...lockedMovieIds,...movieIds]);
    for (const id of lockedSeriesIds) seriesIds.add(id);
    const movieBacklog = dueBacklog("movie",baseMovies,now.getTime());
    const seriesBacklog = dueBacklog("series",seriesIds,now.getTime());
    stats.movieBacklog = movieBacklog.length;
    stats.seriesBacklog = seriesBacklog.length;
    const scanMovieIds = [...new Set([...priority,...lockedMovieIds,...movieBacklog,...movieIds])];
    const scanSeriesIds = [...new Set([...lockedSeriesIds,...seriesBacklog,...seriesIds])];

    console.log(
      `[QUEUE] Movies: ${scanMovieIds.length} (hints:${priority.length}/${hints.length}) | Series: ${scanSeriesIds.length} | AsianSlot: ${rotatingAsian} | RotatingPage: ${stats.discoveryPage} | Concurrency: ${CONCURRENCY}x`
    );

    endPhase("discovery");
    const budgetMs = resolveScanBudgetMs(process.env.SCAN_BUDGET_MS);
    await scanUntil(startMs + budgetMs * MOVIE_SCAN_SHARE, "movie", scanMovieIds, (id) =>
      processMovie(id, existingLockMap, priorityHintSet, now, todayStr, discoveredMovies.has(id) || priorityHintSet.has(id))
    );
    endPhase("movies");

    await scanUntil(startMs + budgetMs, "series", scanSeriesIds, (id) =>
      processSeries(id, existingLockMap, lockedSeriesKeysByTvId, now, todayStr, discoveredSeries.has(id))
    );
    endPhase("series");
    if (stats.scanCutShort) {
      console.log(`::warning::AIOStreams is slow: ${stats.scanCutShort} titles were left for the next run (timeouts: ${stats.aioTimeouts}). Catalogs are still published.`);
    }
  }

  stats.oldestDeferredAge = oldestDeferredAgeSec(now.getTime());

  console.log(`--- ACTIVE LOCKED SERIES (${activeSeriesReport.length}) ---`);
  for (const s of activeSeriesReport) {
    console.log(`* ${s.title} S${s.season} (${s.imdbId}) => ${s.label} [eps:${s.episodes}]${DEBUG_LOGS ? " | " + s.sample : ""}`);
  }

  console.log(`--- ACTIVE LOCKED MOVIES (${activeMoviesReport.length}) ---`);
  for (const m of activeMoviesReport) {
    console.log(`* ${m.title} (${m.imdbId}) => ${m.label}${DEBUG_LOGS ? " | " + m.sample : ""}`);
  }

  // Daily Awards KV sync + Pre-Built Core & Early Catalogs bundle (1 KV write per run)
  const awardsDb = await syncAwardsToKv(now);
  try {
    const prebuiltBundle = await buildPrebuiltCatalogsBundle(
      liveActiveMovieLocks,
      liveActiveSeriesLocks,
      awardsDb,
      now,
      todayStr
    ).finally(() => endPhase("catalogs"));
    const catalogNames = Object.keys(prebuiltBundle.catalogs || {});
    stats.prebuiltCatalogs = catalogNames.length;
    stats.prebuiltItems = catalogNames.reduce((acc, k) => acc + (prebuiltBundle.catalogs[k]?.length || 0), 0);
    stats.publishBlock = _lastPosterStateSync?.publishBlock || null;
    if (stats.publishBlock) {
      console.warn(`::warning::Nothing was published (${stats.publishBlock}). The current snapshot stays as it is.`);
    } else if (_lastPosterStateSync) {
      const nowIso = now.toISOString();
      const entryCount = Object.keys(_lastPosterStateSync.entries).length;
      const prevEntryCount = Object.keys(_lastPosterStateSync.prevDoc?.entries || {}).length;
      const guardRes = evaluateMassDropTransition(_lastPosterStateSync.prevMassDropGuardDoc, { entryCount, prevEntryCount, catalogsBuilt: stats.prebuiltCatalogs, checkedCount: _lastPosterStateSync.checkedCount, errorCount: _lastPosterStateSync.sourceErrors, nowIso });
      if (guardRes.shouldPersistGuard && guardRes.nextGuardDoc) await kvPutJson(MASS_DROP_GUARD_KV_KEY, guardRes.nextGuardDoc, POSTER_STATE_TTL_SEC);
      if (!guardRes.allowed) {
        stats.massDropRejections = (stats.massDropRejections || 0) + 1;
        console.warn("[SNAPSHOT] Publish aborted (" + guardRes.reason + ")");
      } else if (catalogNames.length > 0) {
        const generationId = _lastPosterStateSync.generationId || buildGenerationId(now);
        const slotPlan = selectRecoverySafeNextSlot(_lastPosterStateSync.consistentSnap);
        const nextSlot = slotPlan.nextSlot;
        const { unreadable, prevPublishHealthDoc } = _lastPosterStateSync;
        // Its failure counters add up over many runs.
        const recordPublishHealth = (outcome) => !unreadable.includes(PUBLISH_HEALTH_KV_KEY) && kvPutJson(PUBLISH_HEALTH_KV_KEY, updatePublishHealthDoc(prevPublishHealthDoc, outcome), POSTER_STATE_TTL_SEC);
        const slotKeys = getSnapshotSlotKeys(nextSlot);
        prebuiltBundle.generationId = generationId; prebuiltBundle.slot = nextSlot;
        const posterStateDoc = { schema: POSTER_STATE_SCHEMA_VERSION, generationId, slot: nextSlot, changedAt: _lastPosterStateSync.changed ? nowIso : (_lastPosterStateSync.prevDoc?.changedAt || nowIso), verifiedAt: nowIso, generatedAt: nowIso, updatedAt: nowIso, count: entryCount, stats: { regressionsBlocked: _lastPosterStateSync.regressionsBlocked, rangeShrinksBlocked: _lastPosterStateSync.rangeShrinksBlocked }, entries: _lastPosterStateSync.entries };
        const [prebuiltOk, posterOk] = await Promise.all([kvPutJson(slotKeys.prebuiltKey, prebuiltBundle, PREBUILT_TTL_SEC), kvPutJson(slotKeys.posterStateKey, posterStateDoc, POSTER_STATE_TTL_SEC)]);
        if (prebuiltOk && posterOk) {
          const pointerDoc = { schema: POSTER_STATE_SCHEMA_VERSION, activeSlot: nextSlot, previousSlot: slotPlan.protectedSlot, generationId, previousGenerationId: slotPlan.protectedGenerationId, stats: { catalogs: stats.prebuiltCatalogs, items: stats.prebuiltItems, posterStates: entryCount, regressionsBlocked: _lastPosterStateSync.regressionsBlocked, rangeShrinksBlocked: _lastPosterStateSync.rangeShrinksBlocked }, updatedAt: nowIso };
          if (await kvPutJson(SNAPSHOT_POINTER_KV_KEY, pointerDoc, POSTER_STATE_TTL_SEC)) {
            stats.prebuiltWritten = true; stats.generationId = generationId; stats.activeSlot = nextSlot; stats.posterRegressionsBlocked = _lastPosterStateSync.regressionsBlocked;
            const nextProgress = extractLongTermEpisodeProgress(_lastPosterStateSync.entries);
            // Like the history and the publishing record, not replaced when its stored copy could not be read.
            if (!unreadable.includes(EPISODE_PROGRESS_KV_KEY) && hasEpisodeProgressChanged(_lastPosterStateSync.prevProgressDoc?.entries || {}, nextProgress)) await kvPutJson(EPISODE_PROGRESS_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, updatedAt: nowIso, generationId, entries: nextProgress }, EPISODE_PROGRESS_TTL_SEC);
            await recordPublishHealth({ published: true, generationId, slot: nextSlot, nowIso });
            console.log("[SNAPSHOT] Published " + generationId + " to slot " + nextSlot.toUpperCase() + " (" + stats.prebuiltCatalogs + " catalogs, " + entryCount + " states)");
          } else {
            stats.pointerWriteFailures = (stats.pointerWriteFailures || 0) + 1;
            await recordPublishHealth({ published: false, pointerFailure: true, reason: "pointer_write_failed", nowIso });
            console.warn("[SNAPSHOT] Pointer write failed for slot " + nextSlot.toUpperCase());
          }
        } else { stats.partialWriteFailures = (stats.partialWriteFailures || 0) + 1; await recordPublishHealth({ published: false, partialFailure: true, reason: "partial_slot_write", nowIso }); console.warn("[SNAPSHOT] Partial write on slot " + nextSlot.toUpperCase()); }
      }
      if (_lastPosterStateSync.historyChanged && !_lastPosterStateSync.unreadable.includes(POSTER_HISTORY_KV_KEY)) {
        const prunedHistory = prunePosterHistoryEntries(_lastPosterStateSync.historyEntries, now.getTime());
        await kvPutJson(POSTER_HISTORY_KV_KEY, { schema: POSTER_STATE_SCHEMA_VERSION, updatedAt: nowIso, entries: prunedHistory }, POSTER_STATE_TTL_SEC);
      }
    }
  } catch (err) {
    console.warn("[PREBUILT WARN]", err?.name || "UNKNOWN");
  }

  const state = schedulePayload(now.getTime());
  stats.scheduleEntries = state.entries.length;
  if (scheduleWritable && aioAvailable) {
    try {
      if (await kvPutJson(SCHEDULE_KEY,state,8*86400)) stats.scheduleWrites++;
      else stats.scheduleWriteErrors++;
    } catch { stats.scheduleWriteErrors++; console.warn("[SCHEDULE] write failed"); }
  }
  console.log(`[EFFICIENCY] home-release skipped=${stats.moviesSkippedHomeRelease} | negative cooldown skipped=${stats.moviesSkippedNegative+stats.seriesSkippedNegative} | retired digital locks=${stats.digitalLocksRetired} | schedule entries=${stats.scheduleEntries} | prebuilt=${stats.prebuiltCatalogs}(${stats.prebuiltItems}) | discovery failures=${stats.discoveryFailures}`);
  endPhase("publish");
  stats.finishedAt = new Date().toISOString();
  stats.durationSec = Math.round((Date.now() - startMs) / 1000);

  const scannerHealthy = aioAvailable && !stats.processingErrors && !stats.scanCutShort && !stats.moviesDeferred && !stats.seriesDeferred && !stats.aioErrors && !stats.discoveryFailures && !stats.scheduleReadErrors && !stats.scheduleWriteErrors;
  const publishHealthy = Boolean(stats.prebuiltWritten) && !stats.catalogsFailed && !(stats.partialWriteFailures > 0) && !(stats.pointerWriteFailures > 0);
  const servingEval = classifyServingHealth(_lastPosterStateSync?.consistentSnap, { publishedThisRun: Boolean(stats.prebuiltWritten), isPartial: stats.catalogsFailed > 0, isUnreadable: /_unreadable$/.test(stats.publishBlock || ""), nowMs: Date.now() });
  const servingHealthy = servingEval.servingHealthy;
  const servingState = servingEval.servingState;
  const healthy = scannerHealthy && publishHealthy;

  if (!(await kvPutJson(LOCK_NAMESPACE + ":scanner:heartbeat", { ...stats, healthy, scannerHealthy, publishHealthy, servingHealthy, servingState, ...(aioAvailable ? {} : { error: "AIO_MANIFEST_UNREACHABLE" }) })) || stats.processingErrors || !aioAvailable || (!stats.prebuiltWritten && !stats.massDropRejections)) {
    process.exitCode = 1;
  }

  console.log("=== SCAN COMPLETE ===");
  console.log(JSON.stringify(stats, null, 2));
}

export {
  EXCLUDED_INDIAN_LANGS,
  isCompleteStreamResponse,
  evaluateSeriesEpisodeStreams,
  evaluateMovieStreams,
  movieTitleMatches,
  stripSafeMoviePrefixes,
  stripLeadingThe,
  movieCalendar,
  hasPlayableStreamUrl,
  inspectMovieReleaseInfo,
  releaseDay,
  episodeLabel,
  processMovie,
  processSeries,
  fetchAioStreams,
  resolveScanBudgetMs, rotationPage, negativeDelayMs, loadSchedule, schedulePayload, shouldSkipNegative, dueBacklog,
  syncAwardsToKv, buildPrebuiltCatalogsBundle,
  stats,
  main
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async (err) => {
    console.error("[FATAL ERROR]", err?.name || "UNKNOWN");
    try {
      stats.finishedAt = new Date().toISOString();
      await kvPutJson(`${LOCK_NAMESPACE}:scanner:heartbeat`, {
        ...stats,
        healthy: false,
        error: err?.name || "UNKNOWN"
      });
    } catch {}
    process.exit(1);
  });
}
