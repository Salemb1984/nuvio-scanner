// Nuvio Ultimate Cinematic Pro 9.6.2 (Modular Production Build)
// Single Source of Truth on GitHub -> Automated CI Tests -> Wrangler Deployment.
// Zero-Cloudinary Local Posters: TV SVG (w342) + iPad/iOS JPEG (w342 default, w185 auto-rescue).

import { handleScheduledCron, CRON_STATE_KV_KEY, buildCronStatusReport } from "./src/worker/cron-dispatcher.mjs";
import { buildMergedSeriesCacheKey, computeMergedEpisodesCacheTtl, readMergedVideosEdgeCache, writeMergedVideosEdgeCache } from "./src/worker/series-cache.mjs";
import { buildSeriesDiagnosticReport } from "./src/worker/series-debug.mjs";
import { POSTER_HISTORY_KV_KEY, SNAPSHOT_POINTER_KV_KEY, MASS_DROP_GUARD_KV_KEY, getSnapshotSlotKeys, validateSnapshotPointer, getExpectedSeasonEpisodeCount, resolveTodayAnchorAndFloor, buildValidatedSeriesBadge, applyUnifiedPosterStateToLive, extractEpisodeMetaFromLabel, deriveTimeAwareEpisodePresentation, computePosterFingerprint } from "./src/shared/poster-state.mjs";
import { createRequestScopedEnv, readActiveSnapshotPointer, readPosterStateFromSnapshot, readPrebuiltFromActiveSnapshot, resolveConsistentSnapshot } from "./src/worker/snapshot-store.mjs";
import { PUBLISH_HEALTH_KV_KEY, classifyServingHealth } from "./src/shared/snapshot-sync.mjs";
import { LEDGER_TITLES_HEADER, readEpisodeLedger, applyEpisodeLedger, detectEpisodeDiscovery, recordEpisodeDiscoveries, describeLedgerTitles, isBehindLedger } from "./src/worker/episode-ledger.mjs";
import { createSubrequestBudget, countCacheCalls, canAfford } from "./src/worker/subrequest-budget.mjs";
import { buildPersonMeta, describeDepartment, findPeople, selectWorks } from "./src/worker/person-search.mjs";
import { isArabicText, tidyQuery } from "./src/shared/search-text.mjs";
import { searchTitles, suggestTitles } from "./src/worker/title-search.mjs";
import { UNRELEASED_STATUS, adaptMetaForMobile, buildAppExtras, extractTrailers, resolveMovieStatus, topWriters, resolveCountryAndLanguage, resolveRuntimeMinutes, topCast, topDirectors } from "./src/worker/title-details.mjs";
import { isUnwantedWork } from "./src/shared/content-filter.mjs";
import { findArabicStory, translateQueuedStories } from "./src/worker/story-translator.mjs";
import { RAMADAN_CATALOG_ID, beganInRamadan, isRamadanGenre, ramadanListUrl, sortRamadanFirst } from "./src/shared/ramadan.mjs";
import { UNVERIFIED_NOTE, describePage, readPageFacts, secondsToEpisodeChange } from "./src/worker/title-description.mjs";
import { buildListItemsKey, readListItems, buildListItemsResponse } from "./src/worker/list-items-cache.mjs";
import { buildSyncDiagnosticReport } from "./src/worker/sync-debug.mjs";
import { buildPosterDiagnosticReport } from "./src/worker/poster-debug.mjs";
import {
  ADDON_VERSION,
  RENDER_VERSION,
  STATIC_ADDON_ID,
  LOCK_NAMESPACE,
  AWARDS_KV_KEY,
  PREBUILT_KV_KEY,
  HEARTBEAT_KV_KEY,
  MOVIE_FILTER_VER,
  SERIES_LOCK_VER,
  NEW_DIGITAL_TTL_DAYS,
  MOVIE_WINDOW,
  EXCLUDED_INDIAN_LANGS,
  EXCLUDED_INDIAN_LANGS_PARAM,
  EXCLUDED_TV_GENRES,
  EXCLUDED_TODAY_TV_GENRES,
  GUARANTEED_OSCAR_IDS
} from "./src/shared/constants.mjs";
import { fetchCinemetaDocument, fetchCinemetaSeriesVideos, isCinemetaVideoListComplete, filterPhantomFutureEpisodes, applyEarlyEpisodeMarks } from "./src/shared/cinemeta-client.mjs";
import { shouldRescueEpisodesWithTvMaze, fetchTvMazeSeriesVideos } from "./src/shared/tvmaze-client.mjs";
import { mergeTvMazeRescueVideos, findActiveSeasonNeedingSupplement } from "./src/shared/episode-resolver.mjs";
import { CINEMETA_SNAPSHOT_KEY, shouldFetchCinemetaForSeriesBadge, buildCinemetaSeriesOverlay } from "./src/shared/cinemeta-series.mjs";

import {
  safeDecode,
  releaseDay,
  episodeLabel,
  formatArabicDayMonth,
  isComingDateDue,
  formatArabicComingDate,
  movieCalendar,
  getTrueOfficialAiredEpisodeFromSeason,
  getBatchInfoFromSeason,
  isPureLatinEnglish,
  findArabicTitle,
  isTodayCatalogLabel,
  getTodayCatalogRank,
  resolveArabicOrEnglishOverview
} from "./src/shared/calendar.mjs";

import {
  validateMovieLock,
  validateSeriesLock,
  validateAwardsDoc,
  isPrebuiltListFresh,
  prebuiltListMsLeft
} from "./src/shared/kv-schema.mjs";

import {
  KART,
  buildCinematicTopBanner,
  serveArt,
  serveLivePoster,
  kRoute,
  kURL,
  kPhoto,
  kCheck,
  posterEngine,
  setPosterHooks
} from "./src/poster-engine.mjs";

const DEFAULT_RATE_LIMIT_PER_MINUTE = 1500;
const logTimes = new Map();
let telemetryStartedAt = Date.now();
const telemetry = {
  svgServed: 0,
  svgFallback: 0,
  catalogDeferredItems: 0,
  jpegServed: 0,
  jpegRescuedW185: 0,
  jpegOriginalFallback: 0,
  jpegRedirectFallback: 0,
  jpegFullRedraw: 0,
  jpegDrawFailed: 0,
  catalogPrebuiltHits: 0,
  catalogLiveHits: 0,
  catalogDegraded: 0,
  awardsKvHits: 0,
  awardsFallback: 0,
  posterRegressionsBlocked: 0,
  snapshotFallbackCount: 0,
  generationMismatchCount: 0,
  lastRollbackReason: null,
  itemCacheHits: 0,
  itemCacheRevalidated: 0,
  itemPosterChecks: 0,
  staleItemCount: 0,
  posterHashMismatchCount: 0,
  recentEvents: []
};
function maybeResetTelemetry() {
  if (Date.now() - telemetryStartedAt > 3600000) {
    telemetryStartedAt = Date.now();
    for (const k of Object.keys(telemetry)) {
      if (Array.isArray(telemetry[k])) telemetry[k] = [];
      else if (k === "lastRollbackReason") telemetry[k] = null;
      else telemetry[k] = 0;
    }
  }
}
// An address without what the user searched for, whether it is a part of the path or a parameter.
// The text may hold "/" and "&", so everything after it goes too.
const hideSearchText = (address) => String(address).replace(/(search(?:=|%(?:25)*3D)).*$/is, "$1[text]");
function recordTelemetry(metric, note = null) {
  maybeResetTelemetry();
  if (typeof telemetry[metric] === "number") telemetry[metric]++;
  if (note) {
    telemetry.recentEvents.push({
      at: new Date().toISOString(),
      metric,
      note: hideSearchText(note).slice(0, 100)
    });
    if (telemetry.recentEvents.length > 15) telemetry.recentEvents.shift();
  }
}
function getTelemetrySnapshot() {
  maybeResetTelemetry();
  return {
    windowStartedAt: new Date(telemetryStartedAt).toISOString(),
    ...telemetry,
    prebuiltCacheHitRatePct: (telemetry.catalogPrebuiltHits + telemetry.catalogLiveHits) > 0 ? Number(((telemetry.catalogPrebuiltHits / (telemetry.catalogPrebuiltHits + telemetry.catalogLiveHits)) * 100).toFixed(1)) : 0,
    recentEvents: [...telemetry.recentEvents]
  };
}
// The runtime's own words, without anything that could carry an address or a key.
function safeErrorText(err) {
  return String(err?.message || "").replace(/\b[a-z]+:\/\/\S+/gi, "[url]").replace(/\b[\w-]*(?:key|token|secret|authorization)\b\s*[=:]\s*\S+/gi, "[redacted]").slice(0, 200);
}
function warnOnce(code, err = null) {
  const now = Date.now();
  if (now - (logTimes.get(code) || 0) < 60000) return;
  logTimes.set(code, now);
  console.warn("[Nuvio] " + code + (err ? ": " + safeErrorText(err) : ""));
}
function fault(health, code, err = null) {
  if (health) health.failed = true;
  warnOnce(code, err);
}
async function safeCacheMatch(cache, key) {
  if (!cache) return null;
  try { return await cache.match(key); } catch (e) { warnOnce("cache-read", e); return null; }
}
function cacheLater(ctx, cache, key, response) {
  if (!cache) return;
  const work = Promise.resolve().then(() => cache.put(key, response)).catch((e) => warnOnce("cache-write", e));
  if (ctx?.waitUntil) ctx?.waitUntil?.(work);
}
// Last-good copies live under a stable key: no generation, day or version in it, otherwise
// every new snapshot (each 30 min) would orphan the copy exactly when an outage needs it.
function buildStaleKey(origin, kind, parts, params = {}) {
  const u = new URL(`${origin}/__last-good-v1/${kind}/${parts.map((p) => encodeURIComponent(String(p))).join("/")}`);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, String(v));
  return new Request(u.toString(), { method: "GET" });
}
// How long an outage may be bridged: what changes within the day is useless a day later,
// while a finished work looks the same next week.
const LAST_GOOD_SHORT_SEC = 6 * 3600;
const LAST_GOOD_DEFAULT_SEC = 86400;
const LAST_GOOD_FINISHED_SEC = 7 * 86400;
const FINISHED_LABELS = new Set(["منتهي", "ملغى", "متوفر", "كلاسيكي", "أوسكار", "جوائز كبرى"]);
const badgeLabelOf = (item) => String(item?.description || "").split(/ • |\n/)[0];
function lastGoodLifetimeSec(items, isShortLived) {
  if (isShortLived) return LAST_GOOD_SHORT_SEC;
  return items.length > 0 && items.every((item) => FINISHED_LABELS.has(badgeLabelOf(item))) ? LAST_GOOD_FINISHED_SEC : LAST_GOOD_DEFAULT_SEC;
}
// Day-month texts that have arrived since the copy was saved: "قادم 28 ديسمبر" is wrong on the 28th.
function datesReachedSince(savedDay, todayStr = releaseDay()) {
  const dates = [];
  const day = new Date(`${savedDay}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return dates;
  while (dates.length < 8) {
    day.setUTCDate(day.getUTCDate() + 1);
    const iso = day.toISOString().slice(0, 10);
    if (iso > todayStr) break;
    dates.push(formatArabicDayMonth(iso));
  }
  return dates;
}
// A copy saved on a previous day must not keep claiming "اليوم" or announce a date that has come.
function dropExpiredTimeBadge(item, savedDay) {
  const reached = datesReachedSince(savedDay);
  const mentionsReached = (text) => reached.some((d) => ` ${text} `.includes(` ${d} `));
  // The badge is on the first line; a story can have more of them.
  const [, line, tail] = /^([^\n]*)([^]*)$/.exec(String(item?.description || ""));
  if (tail) {
    const head = dropExpiredTimeBadge({ ...item, description: line }, savedDay);
    return { ...head, description: (head.description + tail).trim() };
  }
  const [label, ...rest] = line.split(" • ");
  if (label.startsWith("اليوم") || label === "الموسم كامل") return { ...item, poster: kURL(item.poster, "plain", "", {}), description: rest.join(" • ") };
  const isPast = (text) => /قريباً|قادم/.test(text) && mentionsReached(text);
  if (isPast(label)) return { ...item, poster: kURL(item.poster, "plain", "", {}), description: rest.join(" • ") };
  if (label === "مستمر" && rest.length && isPast(rest[0])) return { ...item, poster: kURL(item.poster, "plain", "", {}), description: rest.slice(1).join(" • ") };
  // A film whose digital release has come was still in cinemas: only the date goes.
  if (label === "سينما" && rest.length && isPast(rest[0])) return { ...item, poster: item.poster?.replace(encodeURIComponent(` • ${rest[0]}`), ""), description: [label, ...rest.slice(1)].join(" • ") };
  return item;
}
function storeGood(ctx, cache, key, lastGoodKey, body, headers, ttl, lifetimeSec, lastGoodBody = body) {
  cacheLater(ctx, cache, key, new Response(body, {headers}));
  // Bounded last-good snapshot. Never extend it on a failed refresh.
  const h = new Headers(headers);
  h.set("Cache-Control", `public, max-age=${lifetimeSec}`);
  h.set("X-Nuvio-Snapshot-At", String(Date.now()));
  h.set("X-Nuvio-Lifetime", String(lifetimeSec));
  h.set("X-Nuvio-Day", releaseDay());
  cacheLater(ctx, cache, lastGoodKey, new Response(lastGoodBody, {headers:h}));
}
async function readLastGood(cache, lastGoodKey) {
  const copy = await safeCacheMatch(cache, lastGoodKey);
  if (!copy) return null;
  const ageSec = (Date.now() - Number(copy.headers.get("X-Nuvio-Snapshot-At"))) / 1000;
  return ageSec <= Number(copy.headers.get("X-Nuvio-Lifetime") || LAST_GOOD_DEFAULT_SEC) ? copy : null;
}
function isEarlyPosterUrl(posterUrl) {
  if (typeof posterUrl !== "string") return false;
  if (/\/f43f5e\//i.test(posterUrl)) return true;
  const decoded = safeDecode(posterUrl);
  return decoded.includes("مبكرة") || decoded.includes("مبكراً");
}
async function degradedCatalog(cache, lastGoodKey, headers, partial = [], { isTodayCatalog = false } = {}) {
  recordTelemetry("catalogDegraded", lastGoodKey?.url || "catalog");
  let stale = await readLastGood(cache, lastGoodKey);
  const savedDay = stale?.headers.get("X-Nuvio-Day");
  const isOtherDay = Boolean(stale) && savedDay !== releaseDay();
  // Yesterday's "Today" list is wrong as a whole, not just outdated.
  if (isOtherDay && isTodayCatalog) stale = null;
  let metas = partial;
  let state = "PARTIAL";
  if (stale) {
    try {
      const doc = await stale.json();
      if (Array.isArray(doc.metas) && doc.metas.length >= partial.length) {
        metas = isOtherDay ? doc.metas.map((m) => dropExpiredTimeBadge(m, savedDay)) : doc.metas;
        state = "STALE";
      }
    } catch { warnOnce("stale-json"); }
  }
  // Never present a stale early-release badge as current evidence,
  // while preserving valid non-early badges (متوفر / جديد / سينما / منتهي / etc.).
  metas = metas.map(item => {
    const stripEarly = isEarlyPosterUrl(item?.poster);
    if (!stripEarly) return item;
    return {
      ...item,
      poster: kURL(item.poster, "plain", "", {}),
      description: [UNVERIFIED_NOTE, item.description].filter(Boolean).join(" • ")
    };
  });
  return new Response(JSON.stringify({ metas, cacheMaxAge: 0, staleRevalidate: 60, staleError: 3600 }), {
    status: metas.length || state === "STALE" ? 200 : 503,
    headers: {
      ...headers,
      "Cache-Control": "no-store",
      "X-Nuvio-Cache": state,
      "X-Nuvio-Dynamic": "1",
      "X-Nuvio-Count": String(metas.length),
      ...(state === "STALE" && stale.headers.get(LAST_PAGE_HEADER) ? { [LAST_PAGE_HEADER]: stale.headers.get(LAST_PAGE_HEADER) } : {}),
      "X-Nuvio-Version": ADDON_VERSION,
      ...(metas.length || state === "STALE" ? {} : { "Retry-After": "30" })
    }
  });
}

setPosterHooks({ warnOnce, recordTelemetry });

const DEFAULT_TTL_STABLE = 604800;  // 7 أيام للأعمال المنتهية والمستقرة
const DEFAULT_TTL_RECENT = 86400;   // 24 ساعة للأعمال الحديثة
const DEFAULT_TTL_DYNAMIC = 300;    // 5 دقائق للأعمال المتغيرة لتسريع التزامن بين الأجهزة


const GENRE_OPTIONS = [
  "All", "Action", "Adventure", "Animation", "Anime", "Arabic", "Asian",
  "Comedy", "Crime", "Documentary", "Drama", "Family", "Fantasy",
  "History", "Horror", "Korean", "Mystery", "Romance", "Sci-Fi",
  "Thriller", "War", "Western"
];

const SPECIAL_MOVIE_SORTS = [
  "Popular", "Top Rated", "New Releases", "Coming Soon"
];


const CATALOGS = [
  {
    type: "movie",
    id: "mov-search",
    name: "Search",
    extra: [
      { name: "search", isRequired: true },
      { name: "skip", isRequired: false }
    ]
  },
  {
    type: "series",
    id: "tv-search",
    name: "Search",
    extra: [
      { name: "search", isRequired: true },
      { name: "skip", isRequired: false }
    ]
  },
  // For search only: a required `search` keeps them off Home. Empty rows are hidden by the apps.
  {
    type: "person",
    id: "people-search",
    name: "People",
    extra: [{ name: "search", isRequired: true }]
  },
  {
    type: "movie",
    id: "mov-person-search",
    name: "Person's Works",
    extra: [
      { name: "search", isRequired: true },
      { name: "skip", isRequired: false }
    ]
  },
  {
    type: "series",
    id: "tv-person-search",
    name: "Person's Works",
    extra: [
      { name: "search", isRequired: true },
      { name: "skip", isRequired: false }
    ]
  },
  {
    type: "movie",
    id: "mov-early",
    name: "Early Releases",
    extra: [{ name: "skip", isRequired: false }]
  },
  {
    type: "series",
    id: "tv-early",
    name: "Early Releases",
    extra: [{ name: "skip", isRequired: false }]
  },
  { type: "movie", id: "mov-trending", name: "Trending", filterType: "genres" },
  { type: "movie", id: "mov-popular", name: "Popular", filterType: "genres" },
  { type: "movie", id: "mov-new", name: "New Releases", filterType: "genres" },
  { type: "movie", id: "mov-now", name: "Now Playing", filterType: "genres" },
  { type: "movie", id: "mov-top", name: "Top Rated", filterType: "genres" },
  { type: "movie", id: "mov-soon", name: "Coming Soon", filterType: "genres" },
  { type: "movie", id: "mov-oscar", name: "Oscar Winners", filterType: "specialMovie" },
  { type: "movie", id: "mov-pixar", name: "Pixar", filterType: "specialMovie" },
  { type: "movie", id: "mov-disney-anim", name: "Disney Animation", filterType: "specialMovie" },
  { type: "series", id: "tv-trending", name: "Trending", filterType: "genres" },
  { type: "series", id: "tv-popular", name: "Popular", filterType: "genres" },
  { type: "series", id: "tv-new", name: "New Releases", filterType: "genres" },
  { type: "series", id: "tv-today", name: "Today", filterType: "genres" },
  { type: "series", id: RAMADAN_CATALOG_ID, name: "رمضان", extra: [{ name: "skip", isRequired: false }] },
  { type: "series", id: "tv-now", name: "Airing Now", filterType: "genres" },
  { type: "series", id: "tv-top", name: "Top Rated", filterType: "genres" },
  { type: "series", id: "tv-soon", name: "Coming Soon", filterType: "genres" }
];

const CATALOGS_WITH_EXTRAS = CATALOGS.map((cat) => {
  if (cat.extra) return cat;
  const options = cat.filterType === "specialMovie" ? SPECIAL_MOVIE_SORTS : GENRE_OPTIONS;
  const { filterType, ...cleanCat } = cat;
  return {
    ...cleanCat,
    extra: [
      { name: "skip", isRequired: false },
      { name: "genre", isRequired: false, options }
    ]
  };
});

function getRuntimeConfig(env, fallbackOrigin = "") {
  const parsePosInt = (val, def) => {
    const n = parseInt(val || "", 10);
    return Number.isFinite(n) && n > 0 ? n : def;
  };
  const rawPublicOrigin = (env?.PUBLIC_ORIGIN || "").trim().replace(/\/$/, "");
  const hasExplicitPublicOrigin = Boolean(rawPublicOrigin);
  return {
    workerOrigin: rawPublicOrigin || fallbackOrigin || "https://example.invalid",
    hasExplicitPublicOrigin,
    ttlStable: parsePosInt(env?.CACHE_TTL_STABLE, DEFAULT_TTL_STABLE),
    ttlRecent: parsePosInt(env?.CACHE_TTL_RECENT, DEFAULT_TTL_RECENT),
    ttlDynamic: parsePosInt(env?.CACHE_TTL_DYNAMIC, DEFAULT_TTL_DYNAMIC),
    statusKey: (env?.STATUS_KEY || "").trim(),
    allowQueryStatusKey: String(env?.ALLOW_QUERY_STATUS_KEY || "").toLowerCase() === "true"
  };
}

function timingSafeEqualStr(a, b) {
  const strA = String(a || "");
  const strB = String(b || "");
  const enc = new TextEncoder();
  const bufA = enc.encode(strA);
  const bufB = enc.encode(strB);
  const maxLen = Math.max(bufA.length, bufB.length);
  let diff = bufA.length ^ bufB.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (bufA[i] || 0) ^ (bufB[i] || 0);
  }
  return diff === 0 && bufA.length > 0;
}


function buildDynamicEarlySources(env) {
  const sources = [];
  const rawAioUrl = (env?.AIOSTREAMS_URL || "").trim();
  if (rawAioUrl) {
    const cleanBase = rawAioUrl.replace(/\/manifest\.json$/i, "").replace(/\/+$/, "");
    sources.push({
      name: "AIOStreams Stable",
      url: `${cleanBase}/manifest.json`
    });
  }
  return sources;
}

async function fetchTmdbJsonSafe(url, cacheTtl = 3600, timeoutMs = 4500, retries = 0, health = null) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0 && !canAfford(health)) break;
    try {
      health?.budget?.spend();
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        cf: cacheTtl > 0 ? { cacheEverything: true, cacheTtlByStatus: {"200-299":cacheTtl,"300-599":-1} } : undefined
      });
      if (res.ok) return await res.json();
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        continue;
      }
      fault(health, "tmdb-http-" + res.status);
      return null;
    } catch (e) {
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      fault(health, "tmdb-network-or-json", e);
      return null;
    }
  }
  return null;
}

async function mapWithConcurrencyLimit(items, limit, asyncMapper, health = null) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      try {
        results[current] = await asyncMapper(items[current], current);
      } catch (e) {
        fault(health, "mapper-failure", e);
        results[current] = null;
      }
    }
  }

  const workersCount = Math.min(limit, items.length);
  const workers = [];
  for (let i = 0; i < workersCount; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

function getItemCacheTtlByStatus(status, cfg) {
  if (!status || !status.label) return cfg.ttlDynamic;
  if (status.isDynamicEarly || status.needsMovieCheck || status.unverified) return cfg.ttlDynamic;
  const lbl = status.label;
  if (["أوسكار", "جوائز كبرى", "كلاسيكي", "متوفر", "منتهي", "ملغى"].includes(lbl)) {
    return cfg.ttlStable;
  }
  if (lbl === "جديد" || lbl.startsWith("جديد ") || lbl.startsWith("موسم جديد")) {
    return cfg.ttlRecent;
  }
  return cfg.ttlDynamic;
}

function buildMetaCacheKey({ origin, version = ADDON_VERSION, generationId = "live", todayStr = releaseDay(new Date()), mediaType, contentId }) {
  return new Request(origin + "/__meta-endpoint-v3/" + version + "/" + encodeURIComponent(String(generationId || "live")) + "/" + encodeURIComponent(String(todayStr || releaseDay(new Date()))) + "/" + mediaType + "/" + encodeURIComponent(contentId), { method: "GET" });
}

const toBackground = (backdropPath) => (backdropPath ? `https://image.tmdb.org/t/p/w1280${backdropPath}` : undefined);

function rehydrateCachedStaticItem(cachedItemMeta, { isMovie, tmdbId, catalogSnap, catalogTodayStr, catalogGenTag, workerOrigin, env, isTodayCatalog }) {
  const sm = cachedItemMeta?.staticMeta;
  if (!sm) return null;
  const base = cachedItemMeta.baseStatus || {};
  const isSameGen = cachedItemMeta.cachedGenerationId === catalogGenTag;
  const isSameDay = cachedItemMeta.cachedDay === catalogTodayStr;
  let effLabel = base.label || null, effColor = base.pillColor || null, effSecondary = base.secondaryLabel || null, effHash = base.stateHash || null, revalidated = false;
  if (!isMovie) {
    const centralEntry = catalogSnap?.posterState?.entries?.[String(tmdbId)] || null;
    // The cold response already reconciled live and central data for this snapshot.
    if (centralEntry && isSameGen && isSameDay && cachedItemMeta.hadCentralEntry &&
        (centralEntry.stateHash || null) === (cachedItemMeta.centralHash || null)) {
      revalidated = true;
    } else if (centralEntry) {
      // Recheck the source before accepting an apparent rollback across snapshots.
      const cachedSeason = Number(base.season || 1);
      const centralSeason = Number(centralEntry.season || 1);
      const cachedEp = base.rangeEnd ?? base.lastVerifiedEp ?? extractEpisodeMetaFromLabel(base.label).lastVerifiedEp;
      const centralEp = centralEntry.rangeEnd ?? centralEntry.lastVerifiedEp ?? extractEpisodeMetaFromLabel(centralEntry.label).lastVerifiedEp;
      if (cachedEp && (cachedSeason > centralSeason ||
          (cachedSeason === centralSeason && cachedEp > (centralEp || 0)))) return null;
      if (centralEntry.label) {
        const rolled = deriveTimeAwareEpisodePresentation(centralEntry, catalogTodayStr);
        if (rolled.expired) {
          effLabel = sm.statusText === "Returning Series" ? "مستمر" : null;
          effColor = effLabel === "مستمر" ? "475569" : null; effSecondary = null;
          effHash = effLabel ? computePosterFingerprint({ tmdbId, season: centralEntry.season || 1, label: effLabel, color: effColor, secondaryLabel: null }) : null;
        } else {
          const e = rolled.entry || centralEntry;
          effLabel = e.label || null; effColor = e.color || null; effSecondary = e.secondaryLabel || null; effHash = e.stateHash || centralEntry.stateHash || null;
        }
      } else {
        effLabel = sm.statusText === "Returning Series" ? "مستمر" : null;
        effColor = effLabel === "مستمر" ? "475569" : null; effSecondary = null;
        effHash = effLabel ? computePosterFingerprint({ tmdbId, season: centralEntry.season || 1, label: effLabel, color: effColor, secondaryLabel: null }) : null;
      }
      revalidated = true;
    } else {
      if ((cachedItemMeta.hadCentralEntry || cachedItemMeta.isDynamicEarly) && (!isSameGen || !isSameDay)) return null;
      if (!isSameDay && effLabel) {
        const rolled = deriveTimeAwareEpisodePresentation({ label: effLabel, color: effColor, airDate: base.airDate || cachedItemMeta.cachedDay, rangeStart: base.rangeStart, rangeEnd: base.rangeEnd, lastVerifiedEp: base.lastVerifiedEp, season: base.season, isFullSeason: Boolean(base.isFullSeason) }, catalogTodayStr);
        if (rolled.expired) { effLabel = sm.statusText === "Returning Series" ? "مستمر" : null; effColor = effLabel === "مستمر" ? "475569" : null; effSecondary = null; effHash = null; revalidated = true; }
        else if (rolled.timeShifted && rolled.entry) { effLabel = rolled.entry.label; effColor = rolled.entry.color; effHash = rolled.entry.stateHash || effHash; revalidated = true; }
      }
    }
  } else {
    if ((cachedItemMeta.isDynamicEarly || effLabel === "متوفر مبكراً" || effLabel === "جديد رقمي" || effLabel === "قريباً") && (!isSameGen || !isSameDay)) return null;
  }
  if (isTodayCatalog && !isTodayCatalogLabel(effLabel, effColor)) return { dropFromToday: true, revalidated: true };
  if (isComingDateDue(effSecondary, catalogTodayStr)) effSecondary = null;
  if (isComingDateDue(effLabel, catalogTodayStr)) { effLabel = null; effColor = null; effHash = null; }
  const posterUrl = sm.posterPath ? (effLabel ? buildCinematicTopBanner(workerOrigin, env, "https://image.tmdb.org/t/p/w500" + sm.posterPath, effLabel, effColor, effSecondary, effHash) : ("https://image.tmdb.org/t/p/w500" + sm.posterPath)) : null;
  // Prefer the published central hash, so the check compares two independent values.
  const centralNow = isMovie ? null : catalogSnap?.posterState?.entries?.[String(tmdbId)];
  const expectedHash = !effLabel ? null : (centralNow?.stateHash && centralNow.label === effLabel && (centralNow.secondaryLabel || null) === (effSecondary || null) ? centralNow.stateHash : effHash);
  return { revalidated, expectedHash, expectedLabel: effLabel, todayRank: Number(sm.todayRank || 0), meta: { id: sm.id, type: sm.type, name: sm.name, poster: posterUrl, background: toBackground(sm.backdropPath), imdbRating: sm.imdbRating, releaseInfo: sm.releaseInfo, description: [effLabel, effSecondary, sm.overview].filter(Boolean).join(" • ") } };
}

async function getCachedPosterUrl(cache, workerOrigin, mediaType, cleanId, versionParam = "") {
  if (!cache || !workerOrigin || !cleanId) return null;
  try {
    const vKey = encodeURIComponent(versionParam || "default");
    const req = new Request(`${workerOrigin}/__poster-cache-v5/${ADDON_VERSION}/${mediaType}/${encodeURIComponent(cleanId)}/${vKey}`);
    const match = await cache.match(req);
    if (match) return await match.json();
  } catch (e) { warnOnce("cache-read", e); }
  return null;
}

async function setCachedPosterUrl(cache, workerOrigin, mediaType, cleanId, versionParam, posterUrl, ttlSeconds) {
  if (!cache || !workerOrigin || !cleanId || !posterUrl) return;
  try {
    const vKey = encodeURIComponent(versionParam || "default");
    const req = new Request(`${workerOrigin}/__poster-cache-v5/${ADDON_VERSION}/${mediaType}/${encodeURIComponent(cleanId)}/${vKey}`);
    const resp = new Response(JSON.stringify({ posterUrl, cachedAt: Date.now() }), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttlSeconds}`
      }
    });
    await cache.put(req, resp);
  } catch (e) { warnOnce("cache-write", e); }
}


async function fetchCinemetaEnglishTitle(imdbId, mediaType) {
  if (!imdbId) return { title: "", transientError: false };
  try {
    const res = await fetch(`https://v3-cinemeta.strem.io/meta/${mediaType}/${imdbId}.json`, {
      signal: AbortSignal.timeout(2500),
      cf: { cacheTtl: 86400, cacheEverything: true }
    });
    if (!res.ok) return { title: "", transientError: res.status >= 500 || res.status === 429 };
    const data = await res.json();
    const name = data?.meta?.name || "";
    return { title: isPureLatinEnglish(name) ? name.trim() : "", transientError: false };
  } catch (e) {
    return { title: "", transientError: true };
  }
}

async function fetchCinemetaMetaFallback(mediaType, imdbId) {
  if (!imdbId || !imdbId.startsWith("tt")) return null;
  try {
    const res = await fetch(`https://v3-cinemeta.strem.io/meta/${mediaType}/${encodeURIComponent(imdbId)}.json`, {
      signal: AbortSignal.timeout(4500),
      cf: { cacheTtl: 3600, cacheEverything: true }
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.meta || null;
  } catch (e) {
    return null;
  }
}

const RATING_RETRY_TTL_SEC = 600;
// The rating alone, with a short limit: the page is complete without it.
async function lookUpImdbRating(mediaType, imdbId) {
  if (!imdbId?.startsWith("tt")) return null;
  return (await fetchCinemetaDocument(imdbId, { mediaType, cacheTtl: 3600, timeoutMs: 1500 }))?.imdbRating;
}

async function resolveGlobalEnglishOrArabicTitle(details, fallbackItem = null, isMovie = true, health = null) {
  const candidates = [];
  const arabicTitle = findArabicTitle(details, fallbackItem);
  if (arabicTitle) return { title: arabicTitle, transientError: false };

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
    for (const alt of altTitles) {
      if (alt.title) candidates.push(alt.title);
    }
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
    for (const alt of altResults) {
      if (alt.title) candidates.push(alt.title);
    }
    if (details?.original_name) candidates.push(details.original_name);
    if (fallbackItem?.original_name) candidates.push(fallbackItem.original_name);
  }

  const cleanCandidates = candidates.map((t) => (t || "").trim()).filter(Boolean);
  const pureEnglish = cleanCandidates.find((t) => isPureLatinEnglish(t));
  if (pureEnglish) return { title: pureEnglish, transientError: false };

  let transientError = false;
  const imdbId = details?.external_ids?.imdb_id;
  if (imdbId) {
    if (!canAfford(health)) return { title: null, transientError: true, deferred: true };
    health?.budget?.spend();
    const cinemetaRes = await fetchCinemetaEnglishTitle(imdbId, isMovie ? "movie" : "series");
    if (cinemetaRes.title) return { title: cinemetaRes.title, transientError: false, lookedUp: true };
    transientError = cinemetaRes.transientError;
  }

  return { title: null, transientError };
}



async function getLockedEarlyStatus(env, lockKey, health = null) {
  if (!lockKey || !env || !env.EARLY_KV) { if (lockKey) fault(health,"kv-unbound"); return null; }
  const fullKey = `${LOCK_NAMESPACE}:${lockKey}`;
  try {
    const kvData = await env.EARLY_KV.get(fullKey, { type: "json" });
    if (kvData && kvData.label) return kvData;
  } catch (e) { fault(health,"kv-read"); }
  return null;
}

async function getSeasonEarlyLockDirect(env, tvId, season, health = null) {
  return await getLockedEarlyStatus(env, `tv:${tvId}:s${season}:range`, health);
}

// Returns { videos, imdbRating }; the rating may be a promise. It comes from the Cinemeta document
// that holds the episodes:
// undefined means that Cinemeta did not answer, and null that it has no rating.
async function buildSeriesVideosList(details, baseContentId, apiKey, seasonSnapshot, health = null) {
  const imdbId = baseContentId?.startsWith("tt")
    ? baseContentId
    : (details?.external_ids?.imdb_id || null);
  const tvdbId = details?.external_ids?.tvdb_id || null;
  const isEnded = details?.status === "Ended" || details?.status === "Canceled";
  const cacheTtl = isEnded ? 86400 : 900;
  const todayStr = releaseDay(new Date());
  const edgeCache = typeof caches !== "undefined" ? caches.default : null;
  const edgeCacheKey = buildMergedSeriesCacheKey(details, imdbId || baseContentId, todayStr);
  const cachedMerged = await readMergedVideosEdgeCache(edgeCache, edgeCacheKey);
  if (cachedMerged?.videos?.length) {
    if (cachedMerged.usedCinemeta) seasonSnapshot?.set(CINEMETA_SNAPSHOT_KEY, cachedMerged.videos);
    if (cachedMerged.activeSeasonData?.season_number) {
      seasonSnapshot?.set(cachedMerged.activeSeasonData.season_number, cachedMerged.activeSeasonData);
    }
    return {
      videos: cachedMerged.videos,
      imdbRating: cachedMerged.imdbRating === undefined ? lookUpImdbRating("series", imdbId) : cachedMerged.imdbRating
    };
  }

  let videos = null;
  let supplementedSeasonData = null;
  let usedCinemeta = false;
  let imdbRating = imdbId ? undefined : null;
  if (imdbId) {
    const cinemetaDoc = await fetchCinemetaDocument(imdbId, { cacheTtl });
    const cinemetaVideos = cinemetaDoc?.videos;
    imdbRating = cinemetaDoc?.imdbRating;
    if (isCinemetaVideoListComplete(cinemetaVideos, details)) {
      const sanitized = filterPhantomFutureEpisodes(cinemetaVideos, details, todayStr);
      seasonSnapshot?.set(CINEMETA_SNAPSHOT_KEY, sanitized);
      videos = sanitized;
      usedCinemeta = true;
    }
  }

  if (!videos) {
    videos = await buildTmdbSeriesVideosList(details, baseContentId, apiKey, seasonSnapshot, health);
  }

  // Active-season TMDB supplement (1 lightweight call) when Cinemeta base is missing scheduled/new episodes
  if (usedCinemeta && details?.id && apiKey) {
    const tmdbGap = findActiveSeasonNeedingSupplement(videos, details, todayStr);
    if (tmdbGap?.needsTmdb && Number.isInteger(tmdbGap.seasonNumber) && tmdbGap.seasonNumber > 0) {
      const sData = await fetchTmdbJsonSafe(
        `https://api.themoviedb.org/3/tv/${details.id}/season/${tmdbGap.seasonNumber}?api_key=${apiKey}&language=en-US`,
        cacheTtl, 3000, 1, health
      );
      if (sData && Array.isArray(sData.episodes) && sData.episodes.length > 0) {
        const seasonNum = Number(sData.season_number || tmdbGap.seasonNumber);
        supplementedSeasonData = sData;
        seasonSnapshot?.set(seasonNum, sData);
        const tmdbSeasonVideos = sData.episodes
          .filter((ep) => Number.isInteger(Number(ep?.episode_number)) && Number(ep.episode_number) > 0)
          .map((ep) => {
            const epNum = Number(ep.episode_number);
            return {
              id: `${imdbId || baseContentId}:${seasonNum}:${epNum}`,
              title: (ep.name && ep.name.trim()) ? ep.name.trim() : `Episode ${epNum}`,
              season: seasonNum,
              episode: epNum,
              released: ep.air_date ? `${ep.air_date}T00:00:00.000Z` : undefined,
              overview: ep.overview || "",
              thumbnail: ep.still_path ? `https://image.tmdb.org/t/p/w500${ep.still_path}` : undefined
            };
          });
        const mergedTmdb = mergeTvMazeRescueVideos({
          currentVideos: videos,
          tvMazeVideos: tmdbSeasonVideos,
          details,
          todayStr,
          matchedBy: "imdb"
        });
        if (mergedTmdb.rescued) {
          videos = mergedTmdb.videos;
          if (seasonSnapshot?.has(CINEMETA_SNAPSHOT_KEY)) {
            seasonSnapshot.set(CINEMETA_SNAPSHOT_KEY, videos);
          }
        }
      }
    }
  }

  const activeGap = findActiveSeasonNeedingSupplement(videos, details, todayStr);
  if (
    shouldRescueEpisodesWithTvMaze(videos, details, todayStr, { imdbId, tvdbId }) ||
    Boolean(activeGap?.needsTvMaze)
  ) {
    const tvMazeRes = await fetchTvMazeSeriesVideos({
      imdbId,
      tvdbId,
      baseContentId: imdbId || baseContentId,
      details,
      cacheTtl,
      includeMeta: true
    });
    if (tvMazeRes?.videos?.length) {
      const merged = mergeTvMazeRescueVideos({
        currentVideos: videos,
        tvMazeVideos: tvMazeRes.videos,
        details,
        todayStr,
        tvMazeShow: tvMazeRes.show,
        matchedBy: tvMazeRes.matchedBy
      });
      if (merged.rescued) {
        seasonSnapshot?.set(CINEMETA_SNAPSHOT_KEY, merged.videos);
        return { videos: merged.videos, imdbRating };
      }
    }
  }

  if (Array.isArray(videos) && videos.length > 0 && edgeCache && edgeCacheKey) {
    const mergedTtl = computeMergedEpisodesCacheTtl(videos, details, todayStr);
    await writeMergedVideosEdgeCache(edgeCache, edgeCacheKey, { videos, usedCinemeta, activeSeasonData: supplementedSeasonData, imdbRating }, mergedTtl);
  }
  return { videos, imdbRating };
}

async function buildTmdbSeriesVideosList(details, baseContentId, apiKey, seasonSnapshot, health = null) {
  if (!details?.id || !Array.isArray(details.seasons) || !apiKey) return [];

  const specialsSeason = details.seasons.find(
    (s) => Number(s.season_number) === 0 && Number(s.episode_count) > 0
  );
  const regularSeasons = details.seasons
    .filter((s) => Number(s.season_number) > 0 && Number(s.episode_count) > 0)
    .sort((a, b) => Number(a.season_number) - Number(b.season_number))
    .slice(-25);

  const seasonsToFetch = specialsSeason ? [specialsSeason, ...regularSeasons] : regularSeasons;
  if (seasonsToFetch.length === 0) return [];

  const isEnded = details.status === "Ended" || details.status === "Canceled";
  const seasonCacheTtl = isEnded ? 86400 : 900;

  const seasonsData = await mapWithConcurrencyLimit(seasonsToFetch, 6, (s) =>
    fetchTmdbJsonSafe(
      `https://api.themoviedb.org/3/tv/${details.id}/season/${s.season_number}?api_key=${apiKey}&language=en-US`,
      seasonCacheTtl, 4500, 1, health
    ), health
  );

  const videos = [];
  for (const sData of seasonsData) {
    if (!sData || !Array.isArray(sData.episodes)) { fault(health,"season-data"); continue; }
    const seasonNum = Number(sData.season_number);
    seasonSnapshot?.set(seasonNum, sData);
    for (const ep of sData.episodes) {
      const epNum = Number(ep?.episode_number);
      if (isNaN(seasonNum) || !epNum) continue;
      const releasedIso = ep.air_date ? `${ep.air_date}T00:00:00.000Z` : undefined;
      videos.push({
        id: `${baseContentId}:${seasonNum}:${epNum}`,
        title: (ep.name && ep.name.trim()) ? ep.name.trim() : `Episode ${epNum}`,
        season: seasonNum,
        episode: epNum,
        released: releasedIso,
        overview: ep.overview || "",
        thumbnail: ep.still_path ? `https://image.tmdb.org/t/p/w500${ep.still_path}` : undefined
      });
    }
  }

  return videos;
}

// Nuvio falls back to meta.poster, badge included, for any season without its own poster.
// Every season therefore gets a plain TMDB image: its own, else the unbadged series poster.
function buildSeasonPosters(details, videos) {
  const ownPoster = new Map((details.seasons || []).map((s) => [Number(s.season_number), s.poster_path]));
  const seasons = new Set([...ownPoster.keys(), ...videos.map((v) => Number(v.season))]);
  const posters = {};
  for (const season of seasons) {
    const posterPath = ownPoster.get(season) || details.poster_path;
    if (Number.isInteger(season) && season >= 0 && posterPath) posters[season] = `https://image.tmdb.org/t/p/w342${posterPath}`;
  }
  return posters;
}

function extractBestLogoUrl(details) {
  const logos = details?.images?.logos;
  if (!Array.isArray(logos) || logos.length === 0) return undefined;
  const enLogos = logos.filter((l) => l && l.file_path && (l.iso_639_1 === "en" || !l.iso_639_1));
  const pool = enLogos.length > 0 ? enLogos : logos.filter((l) => l && l.file_path);
  if (pool.length === 0) return undefined;
  const pngPreferred = pool.find((l) => !String(l.file_path).endsWith(".svg")) || pool[0];
  return `https://image.tmdb.org/t/p/w500${pngPreferred.file_path}`;
}

function buildMetaLinks(mediaType, imdbId, imdbRating, genres, cast, director) {
  const links = [];
  const genreCatalogId = mediaType === "movie" ? "mov-popular" : "tv-popular";
  if (imdbId) {
    links.push({ name: imdbRating || "IMDb", category: "imdb", url: `https://imdb.com/title/${imdbId}` });
  }
  for (const g of genres) {
    links.push({ name: g, category: "Genres", url: `stremio:///discover/${encodeURIComponent(mediaType)}/${genreCatalogId}?genre=${encodeURIComponent(g)}` });
  }
  for (const d of director) {
    links.push({ name: d, category: "Directors", url: `stremio:///search?search=${encodeURIComponent(d)}` });
  }
  for (const c of cast) {
    links.push({ name: c, category: "Cast", url: `stremio:///search?search=${encodeURIComponent(c)}` });
  }
  return links.length > 0 ? links : undefined;
}

function seriesTitlesHeader(metas, ledger) {
  const ids = metas.filter((m) => m.type === "series").map((m) => m.id);
  return ids.length ? { [LEDGER_TITLES_HEADER]: describeLedgerTitles(ids, ledger) } : {};
}

function clientResponse(response, isDynamic, hit) {
  const resHeaders = new Headers(response.headers);
  resHeaders.delete(LEDGER_TITLES_HEADER);
  resHeaders.set("X-Nuvio-Version", ADDON_VERSION);
  resHeaders.set("X-Nuvio-Cache", hit ? "HIT" : "MISS");
  if (isDynamic) {
    resHeaders.set("Cache-Control", "no-cache, max-age=0, must-revalidate");
  }
  return new Response(response.body, { status: response.status, headers: resHeaders });
}

// Nuvio asks for the next page with skip = number of items it has received so far. Filtering
// makes pages shorter than TMDB's 20, so skip/20 alone would hand out the same page again.
// Each answer therefore stores "after N items comes TMDB page P"; without that record
// (another data center, evicted cache) rounding up may repeat a page but never skips one.
const TMDB_PAGE_SIZE = 20;
const CATALOG_CURSOR_TTL_SEC = 2 * 3600; // one browsing session
function buildCatalogCursorKey(workerOrigin, mediaType, catalogId, listParams, skip) {
  return buildStaleKey(workerOrigin, "cursor", [mediaType, catalogId, skip], listParams);
}
async function resolveCatalogPage(cache, workerOrigin, mediaType, catalogId, listParams, skip) {
  if (skip <= 0) return 1;
  const hit = await safeCacheMatch(cache, buildCatalogCursorKey(workerOrigin, mediaType, catalogId, listParams, skip));
  if (hit) {
    const saved = Number(await hit.text().catch(() => 0));
    if (Number.isInteger(saved) && saved > 1) return saved;
  }
  return Math.ceil(skip / TMDB_PAGE_SIZE) + 1;
}
function rememberCatalogPage(ctx, cache, workerOrigin, mediaType, catalogId, listParams, skip, count, page) {
  if (!cache || !(count > 0)) return;
  cacheLater(ctx, cache, buildCatalogCursorKey(workerOrigin, mediaType, catalogId, listParams, skip + count),
    new Response(String(page + 1), { headers: { "Content-Type": "text/plain", "Cache-Control": `public, max-age=${CATALOG_CURSOR_TTL_SEC}` } }));
}

// What a catalog still has to do after its last optional lookup: store the page, its last-good copy,
// its titles and the next-page cursor, plus two calls for the episode ledger or the awards list.
const CATALOG_CLOSING_CALLS = 6;
const DEFERRED_PAGE_TTL_SEC = 60;
// How many further pages a search reads when none of the titles on a page can be listed. The last
// page that was read travels with the saved list, so that the next request continues after it.
const MAX_EMPTY_SEARCH_PAGES = 2;
const LAST_PAGE_HEADER = "X-Nuvio-Last-Page";

// The season to request together with a series' details. A wrong guess costs nothing: the season is
// then looked up separately, as it is when TMDB leaves it out.
const FIRST_SEASON_WINDOW_DAYS = 240;
function guessActiveSeason(item, rememberedSeason, centralEntry, nowMs = Date.now()) {
  const known = Number(rememberedSeason || centralEntry?.season || 0);
  if (Number.isInteger(known) && known > 0) return known;
  const ageDays = (nowMs - Date.parse(item?.first_air_date || "")) / 86400000;
  return ageDays > -60 && ageDays < FIRST_SEASON_WINDOW_DAYS ? 1 : null;
}
// Days between today and the episode closest to it: those badges change first.
function daysToNearestEpisode(details, nowMs = Date.now()) {
  const days = [details?.last_episode_to_air?.air_date, details?.next_episode_to_air?.air_date]
    .map((date) => Math.abs(Date.parse(date || "") - nowMs) / 86400000).filter(Number.isFinite);
  return days.length ? Math.min(...days) : Infinity;
}

// Awards requests are deduplicated within a catalog request, not across isolates/requests.

const nuvioOriginal = {
  async fetch(request, env, ctx) {
    env = createRequestScopedEnv(env);
    const url = new URL(request.url);
    const cfg = getRuntimeConfig(env, url.origin);
    const workerOrigin = cfg.workerOrigin;

    // مسار عام يقبل أي تثبيت قديم أو جديد (/v9.3.3/ أو /v9.3.7/ إلخ) دون تعديل يدوي
    url.pathname = url.pathname.replace(/^\/v\d+(?:\.\d+){1,3}(?=\/|$)/i, "") || "/";

    const rawPathSegments = url.pathname.split("/");
    const decodedPathSegments = rawPathSegments.map((seg) => safeDecode(seg));
    const path = decodedPathSegments.join("/");
    const earlySources = buildDynamicEarlySources(env);

    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Status-Key, Save-Data",
      "Access-Control-Expose-Headers": "X-Nuvio-Version, X-Nuvio-Cache, X-Nuvio-Format, X-Nuvio-Dynamic, X-Nuvio-Degraded",
      "Content-Type": "application/json; charset=utf-8"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers });
    }

    if (/^\/art[123]\//.test(url.pathname)) return serveArt(url,env,ctx);
    const debugPosterMatch = path.match(/^\/debug\/poster\/([^/]+)$/);
    if (debugPosterMatch) {
      headers["Cache-Control"] = "private, no-store";
      if (!cfg.statusKey) return new Response(JSON.stringify({ error: "Forbidden: STATUS_KEY is mandatory." }), { status: 403, headers });
      const hdrKey = (request.headers.get("X-Status-Key") || "").trim() || (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      const qryKey = cfg.allowQueryStatusKey ? (url.searchParams.get("key") || "").trim() : "";
      if (!timingSafeEqualStr(hdrKey, cfg.statusKey) && !timingSafeEqualStr(qryKey, cfg.statusKey)) return new Response(JSON.stringify({ error: "Unauthorized: Invalid status key" }), { status: 401, headers });
      if (!env.TMDB_API_KEY) return new Response(JSON.stringify({ error: "Missing TMDB_API_KEY" }), { status: 500, headers });
      const diag = await buildPosterDiagnosticReport({
        rawId: decodeURIComponent(debugPosterMatch[1]), apiKey: env.TMDB_API_KEY, env, workerOrigin,
        fetchTmdbJson: (u, ttl, to, r) => fetchTmdbJsonSafe(u, ttl, to, r),
        determineLiveStatus: (d, snap) => computeRawSeriesStatus(d, env.TMDB_API_KEY, env, snap, null),
        readPosterState: () => readPosterStateBundle(env, typeof caches !== "undefined" ? caches.default : null, ctx),
        readPosterHistory: () => env?.EARLY_KV ? env.EARLY_KV.get(POSTER_HISTORY_KV_KEY, { type: "json" }).catch(() => null) : Promise.resolve(null),
        readPrebuilt: () => readPrebuiltFromActiveSnapshot(env, typeof caches !== "undefined" ? caches.default : null, ctx),
        readSnapshotPointer: () => readActiveSnapshotPointer(env, typeof caches !== "undefined" ? caches.default : null, ctx),
        buildBannerUrl: buildCinematicTopBanner
      });
      return new Response(JSON.stringify(diag.ok ? diag.report : { error: diag.error }, null, 2), { status: diag.status, headers });
    }

    const debugSyncMatch = path.match(/^\/debug\/sync\/([^/]+)$/);
  if (debugSyncMatch) {
    headers["Cache-Control"] = "private, no-store";
    if (!cfg.statusKey) return new Response(JSON.stringify({ error: "Forbidden: STATUS_KEY is mandatory." }), { status: 403, headers });
    const hdrKey = (request.headers.get("X-Status-Key") || "").trim() || (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    const qryKey = cfg.allowQueryStatusKey ? (url.searchParams.get("key") || "").trim() : "";
    if (!timingSafeEqualStr(hdrKey, cfg.statusKey) && !timingSafeEqualStr(qryKey, cfg.statusKey)) return new Response(JSON.stringify({ error: "Unauthorized: Invalid status key" }), { status: 401, headers });
    if (!env.TMDB_API_KEY) return new Response(JSON.stringify({ error: "Missing TMDB_API_KEY" }), { status: 500, headers });
    const syncDiag = await buildSyncDiagnosticReport({ rawId: decodeURIComponent(debugSyncMatch[1]), apiKey: env.TMDB_API_KEY, env, workerOrigin, fetchTmdbJson: (u, ttl, to, r) => fetchTmdbJsonSafe(u, ttl, to, r), determineLiveStatus: (d, snap) => computeRawSeriesStatus(d, env.TMDB_API_KEY, env, snap, null), resolveSnapshot: async () => (await resolveSnapshotWithLedger(env, typeof caches !== "undefined" ? caches.default : null, ctx, workerOrigin)).snap, buildBannerUrl: (wo, ev, img, lbl, col, sec, hash) => buildCinematicTopBanner(wo, ev, img, lbl, col, sec, hash) });
    return new Response(JSON.stringify(syncDiag.ok ? syncDiag.report : { error: syncDiag.error }, null, 2), { status: syncDiag.status, headers });
  }

  const debugSeriesMatch = path.match(/^\/debug\/series\/([^/]+)$/);
    if (debugSeriesMatch) {
      headers["Cache-Control"] = "private, no-store";
      if (!cfg.statusKey) {
        return new Response(JSON.stringify({ error: "Forbidden: STATUS_KEY is mandatory." }), { status: 403, headers });
      }
      const providedHeaderKey =
        (request.headers.get("X-Status-Key") || "").trim() ||
        (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      const providedQueryKey = cfg.allowQueryStatusKey ? (url.searchParams.get("key") || "").trim() : "";
      if (!timingSafeEqualStr(providedHeaderKey, cfg.statusKey) && !timingSafeEqualStr(providedQueryKey, cfg.statusKey)) {
        return new Response(JSON.stringify({ error: "Unauthorized: Invalid status key" }), { status: 401, headers });
      }
      const apiKey = env.TMDB_API_KEY;
      if (!apiKey) return new Response(JSON.stringify({ error: "Missing TMDB_API_KEY" }), { status: 500, headers });
      const diag = await buildSeriesDiagnosticReport({
        rawId: decodeURIComponent(debugSeriesMatch[1]),
        apiKey,
        fetchTmdbJson: (u, ttl, to, r) => fetchTmdbJsonSafe(u, ttl, to, r)
      });
      return new Response(JSON.stringify(diag.ok ? diag.report : { error: diag.error }, null, 2), { status: diag.status, headers });
    }

    if (path === "/status" || path === "/health") {
      headers["Cache-Control"] = "private, no-store";
      if (!cfg.statusKey) {
        return new Response(
          JSON.stringify({
            error: "Forbidden: STATUS_KEY is mandatory. Set STATUS_KEY in Cloudflare Environment Variables."
          }),
          { status: 403, headers }
        );
      }

      const providedHeaderKey =
        (request.headers.get("X-Status-Key") || "").trim() ||
        (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      const providedQueryKey = cfg.allowQueryStatusKey ? (url.searchParams.get("key") || "").trim() : "";

      const isAuthorized =
        timingSafeEqualStr(providedHeaderKey, cfg.statusKey) ||
        timingSafeEqualStr(providedQueryKey, cfg.statusKey);

      if (!isAuthorized) {
        return new Response(JSON.stringify({ error: "Unauthorized: Invalid status key" }), { status: 401, headers });
      }

      const cache = typeof caches !== "undefined" ? caches.default : null;

      const debugId = (url.searchParams.get("id") || "").trim();
      const debugType = (url.searchParams.get("type") || "movie").trim();
      if (debugId) {
        const apiKey = env.TMDB_API_KEY;
        if (!apiKey) {
          return new Response(JSON.stringify({ error: "Missing TMDB_API_KEY" }), { status: 500, headers });
        }
        const diag = await diagnoseItemStatus({
          rawId: debugId,
          mediaType: debugType,
          apiKey,
          env,
          cache,
          workerOrigin,
          ctx
        });
        return new Response(JSON.stringify(diag, null, 2), { headers });
      }

      const readScannerHeartbeat = async () => {
        if (env && env.EARLY_KV) {
          try {
            const hb = await env.EARLY_KV.get(HEARTBEAT_KV_KEY, { type: "json" });
            if (hb) return hb;
          } catch (e) {}
        }
        return null;
      };

      const readKvMeta = async (kvKey) => {
        if (env && env.EARLY_KV) {
          try {
            return await env.EARLY_KV.get(kvKey, { type: "json" });
          } catch (e) {}
        }
        return null;
      };

      const [scannerHeartbeat, snapshotPointerDoc, massDropGuardDoc, publishHealthDoc, legacyPrebuiltDoc, awardsDoc, cronStateDoc, sourceHealth] = await Promise.all([
      readScannerHeartbeat(),
      readKvMeta(SNAPSHOT_POINTER_KV_KEY),
      readKvMeta(MASS_DROP_GUARD_KV_KEY),
      readKvMeta(PUBLISH_HEALTH_KV_KEY),
      readKvMeta(PREBUILT_KV_KEY),
      readKvMeta(AWARDS_KV_KEY),
      readKvMeta(CRON_STATE_KV_KEY),
        Promise.all(
          earlySources.map(async (src) => {
            const t0 = Date.now();
            try {
              const res = await fetch(src.url, {
                signal: AbortSignal.timeout(6000),
                headers: { "User-Agent": `Nuvio-HealthCheck/${ADDON_VERSION}` }
              });
              return { name: src.name, ok: res.ok, status: res.status, latencyMs: Date.now() - t0 };
            } catch (e) {
              return { name: src.name, ok: false, status: "TIMEOUT/ERROR", latencyMs: Date.now() - t0 };
            }
          })
        )
      ]);

      const warnings = [];
      const versionsMatch =
        scannerHeartbeat?.filterVersions?.series === SERIES_LOCK_VER &&
        scannerHeartbeat?.filterVersions?.movie === MOVIE_FILTER_VER;
      if (scannerHeartbeat && !versionsMatch) {
        warnings.push("إصدار فلاتر الفاحص لا يطابق إصدار الخادم (حدّث scanner.mjs وشغّل الفحص).");
      }
      if (scannerHeartbeat?.healthy === false) {
        warnings.push("آخر عملية فحص سجّلت أخطاء اتصال أو تأجيل طلبات.");
      }

      let scannerStale = true;
      let minutesSinceLastPulse = null;
      const rawPulseTime = scannerHeartbeat?.finishedAt || scannerHeartbeat?.ranAt || scannerHeartbeat?.startedAt;
      if (rawPulseTime) {
        const lastTs = new Date(rawPulseTime).getTime();
        if (Number.isFinite(lastTs)) {
          minutesSinceLastPulse = Math.round((Date.now() - lastTs) / 60000);
          if (minutesSinceLastPulse <= 60) {
            scannerStale = false;
          } else {
            warnings.push(`تحذير: مرّت ${minutesSinceLastPulse} دقيقة منذ آخر نبضة للفاحص الخارجي (أكثر من ساعة).`);
          }
        }
      } else {
        warnings.push("تحذير: لم تصل أي نبضة من الفاحص الخارجي إلى KV بعد.");
      }

    const statusSnap = await resolveConsistentSnapshot(env, null, ctx);
    const statusServing = classifyServingHealth(statusSnap);
    const prebuiltDoc = statusSnap?.prebuilt || (validateSnapshotPointer(snapshotPointerDoc) ? ((await readKvMeta(getSnapshotSlotKeys(snapshotPointerDoc.activeSlot).prebuiltKey)) || legacyPrebuiltDoc) : legacyPrebuiltDoc);
    const prebuiltAgeMin = prebuiltDoc?.generatedAt && Number.isFinite(Date.parse(prebuiltDoc.generatedAt))
        ? Math.round((Date.now() - Date.parse(prebuiltDoc.generatedAt)) / 60000)
        : null;
      const prebuiltSummary = prebuiltDoc?.catalogs
        ? {
            available: true,
            day: prebuiltDoc.day,
            ageMinutes: prebuiltAgeMin,
            fresh: Boolean(prebuiltDoc.day === releaseDay() && prebuiltAgeMin !== null && prebuiltAgeMin <= 90),
            catalogs: Object.fromEntries(
              Object.entries(prebuiltDoc.catalogs).map(([k, arr]) => [k, Array.isArray(arr) ? arr.length : 0])
            )
          }
        : { available: false };

      const awardsSummary = awardsDoc
        ? {
            available: true,
            updatedAt: awardsDoc.updatedAt || null,
            oscarCount: Array.isArray(awardsDoc.oscarIds) ? awardsDoc.oscarIds.length : 0,
            otherAwardsCount: Array.isArray(awardsDoc.otherAwardIds) ? awardsDoc.otherAwardIds.length : 0
          }
        : { available: false, fallbackGuaranteedCount: GUARANTEED_OSCAR_IDS.size };

      const episodeLedger = await readEpisodeLedger(env, cache, workerOrigin);
      maybeResetTelemetry();
      const statusReport = {
        addon: "Nuvio Ultimate Cinematic Pro",
        version: ADDON_VERSION,
        architecture: "Pre-Warmed EARLY_KV Catalogs & Awards + Hysteresis 2/3 Locks + Resilient Local SVG/JPEG Posters",
        filterVersions: { movie: MOVIE_FILTER_VER, series: SERIES_LOCK_VER },
        rendererVersion: RENDER_VERSION,
        rateLimitPerMinute: Number(env.RATE_LIMIT_PER_MINUTE ?? DEFAULT_RATE_LIMIT_PER_MINUTE),
        movieWindowDays: MOVIE_WINDOW,
        calendar: "Asia/Riyadh",
        day: releaseDay(),
        workerOrigin,
        warnings,
        bindings: {
          tmdbConfigured: Boolean(env?.TMDB_API_KEY),
          earlyKvBound: Boolean(env?.EARLY_KV),
          aioStreamsConfigured: Boolean(env?.AIOSTREAMS_URL),
          statusProtectionEnabled: true
        },
        snapshot: { activeSlot: snapshotPointerDoc?.activeSlot || null, previousSlot: snapshotPointerDoc?.previousSlot || null, generationId: snapshotPointerDoc?.generationId || prebuiltDoc?.generationId || null, previousGenerationId: snapshotPointerDoc?.previousGenerationId || null, updatedAt: snapshotPointerDoc?.updatedAt || null, massDropGuard: massDropGuardDoc || null },
      prebuiltCatalogs: prebuiltSummary,
        awardsKv: awardsSummary,
        persistentMetrics: { lastSuccessfulPublishAt: publishHealthDoc?.lastSuccessfulPublishAt || snapshotPointerDoc?.updatedAt || null, activeGenerationAgeSec: snapshotPointerDoc?.updatedAt && Number.isFinite(Date.parse(snapshotPointerDoc.updatedAt)) ? Math.max(0, Math.round((Date.now() - Date.parse(snapshotPointerDoc.updatedAt)) / 1000)) : null, servedGenerationId: snapshotPointerDoc?.generationId || prebuiltDoc?.generationId || null, partialWriteFailures: Number(publishHealthDoc?.partialWriteFailures || 0), pointerWriteFailures: Number(publishHealthDoc?.pointerWriteFailures || 0), consecutivePublishFailures: Number(publishHealthDoc?.consecutivePublishFailures || 0), lastRollbackReason: publishHealthDoc?.lastFailureReason || telemetry.lastRollbackReason || null, snapshotConsistency: Boolean(snapshotPointerDoc && prebuiltDoc && (!prebuiltDoc.generationId || prebuiltDoc.generationId === snapshotPointerDoc.generationId)), snapshotConsistent: Boolean(statusSnap?.consistent), responseConsistent: telemetry.itemPosterChecks ? telemetry.posterHashMismatchCount === 0 : null, responseConsistencyScope: "cached_item_poster_url_hash", itemPosterChecks: telemetry.itemPosterChecks, staleItemCount: telemetry.staleItemCount, posterHashMismatchCount: telemetry.posterHashMismatchCount, itemCacheHits: telemetry.itemCacheHits, itemCacheRevalidated: telemetry.itemCacheRevalidated, lastSuccessfulRecoveryAt: publishHealthDoc?.lastSuccessfulRecoveryAt || null, scannerHealthy: typeof scannerHeartbeat?.scannerHealthy === "boolean" ? scannerHeartbeat.scannerHealthy : Boolean(scannerHeartbeat?.healthy), publishHealthy: typeof scannerHeartbeat?.publishHealthy === "boolean" ? scannerHeartbeat.publishHealthy : Boolean(scannerHeartbeat?.prebuiltWritten), servingHealthy: statusServing.servingHealthy, servingState: statusServing.servingState, snapshotSource: statusSnap?.source || "none" },
      thisWorkerInstance: {
        note: "أرقام نسخة الخادم التي ردّت على هذا الطلب وحدها منذ windowStartedAt، وتُصفّر كل ساعة. سجل الحلقات يخص مركز البيانات الحالي.",
        windowStartedAt: new Date(telemetryStartedAt).toISOString(),
        dataCenter: request.cf?.colo || null,
        episodeLedgerSize: Object.keys(episodeLedger).length,
        posterEngine: posterEngine(),
        jpegFullRedraw: telemetry.jpegFullRedraw,
        jpegDrawFailed: telemetry.jpegDrawFailed
      },
      workerMemoryMetrics: getTelemetrySnapshot(),
      diagnostics: getTelemetrySnapshot(),
        externalScanner: {
          healthy: Boolean(scannerHeartbeat?.healthy && !scannerStale && versionsMatch),
          minutesSinceLastPulse,
          lastRun: scannerHeartbeat || "لا توجد بيانات نبضة مسجلة بعد"
        },
        cronStatus: buildCronStatusReport(cronStateDoc, scannerHeartbeat, env),
        sources: sourceHealth
      };

      return new Response(JSON.stringify(statusReport, null, 2), { headers });
    }

    if (path === "/manifest.json" || path === "/") {
      const manifest = {
        id: STATIC_ADDON_ID,
        version: ADDON_VERSION,
        name: "Nuvio Ultimate Cinematic Pro",
        description: `v${ADDON_VERSION} Ultimate Cinematic Catalog & Early Releases (TMDB + Local Posters)`,
        idPrefixes: ["tt", "tmdb:", "person:"],
        resources: [
          "catalog",
          {
            name: "meta",
            types: ["movie", "series", "person"],
            idPrefixes: ["tt", "tmdb:", "person:"]
          }
        ],
        types: ["movie", "series", "person"],
        catalogs: CATALOGS_WITH_EXTRAS
      };
      return new Response(JSON.stringify(manifest), {
        headers: { ...headers, "Cache-Control": "no-cache", "X-Nuvio-Version": ADDON_VERSION }
      });
    }

    if (rawPathSegments[1] === "meta") {
      const apiKey = env?.TMDB_API_KEY;
      if (!apiKey) {
        return new Response(
          JSON.stringify({ error: "Configuration Error: TMDB_API_KEY is missing in Cloudflare Worker." }),
          { status: 500, headers }
        );
      }

      const mediaType = safeDecode(rawPathSegments[2] || "");
      const rawIdSeg = (rawPathSegments[3] || "").replace(/\.json$/i, "");
      const cleanId = safeDecode(rawIdSeg).trim();

      if (mediaType === "person") {
        const personId = cleanId.match(PERSON_ID)?.[1];
        if (!personId) return new Response(JSON.stringify({ meta: null }), { headers });
        return servePersonMeta(personId, { apiKey, cache: typeof caches !== "undefined" ? caches.default : null, ctx, workerOrigin, headers });
      }

      if (!["movie", "series"].includes(mediaType) || ! /^(?:tt\d{1,12}|tmdb:\d{1,12})(?::\d{1,5}:\d{1,5})?$/.test(cleanId)) {
        return new Response(JSON.stringify({ meta: null }), { headers });
      }

      const health = {failed:false};
      const isMovie = mediaType === "movie";
      const endpointType = isMovie ? "movie" : "tv";
      let tmdbId = null;
      let baseContentId = cleanId.split(":")[0];

      if (cleanId.startsWith("tmdb:")) {
        tmdbId = cleanId.replace(/^tmdb:/, "").split(":")[0];
        baseContentId = `tmdb:${tmdbId}`;
      } else if (cleanId.startsWith("tt")) {
        baseContentId = cleanId.split(":")[0];

      }

      const cache = typeof caches !== "undefined" ? caches.default : null;
      const metaTodayStr = releaseDay(new Date());
    const { published: metaPublished, snap: metaSnap, ledger: metaLedger } = await resolveSnapshotWithLedger(env, cache, ctx, workerOrigin, { onRollback: (r) => { telemetry.snapshotFallbackCount += 1; telemetry.lastRollbackReason = r; }, onGenerationMismatch: () => { telemetry.generationMismatchCount += 1; } });
    const metaGenTag = metaSnap?.generationId || "live";
    headers["X-Nuvio-Generation"] = String(metaGenTag);
    headers["X-Nuvio-Slot"] = String(metaSnap?.slot || "live").toUpperCase();
    headers["X-Nuvio-Snapshot-Source"] = String(metaSnap?.source || "none");
    headers["X-Nuvio-Consistency"] = metaSnap?.consistent ? "verified" : "degraded";
    const cleanMetaCacheKey = buildMetaCacheKey({ origin: workerOrigin, version: ADDON_VERSION, generationId: metaGenTag, todayStr: metaTodayStr, mediaType, contentId: baseContentId });
      const metaLastGoodKey = buildStaleKey(workerOrigin, "page", [mediaType, baseContentId]);
      const cachedMetaResp = await safeCacheMatch(cache, cleanMetaCacheKey);
      if (cachedMetaResp && !isBehindLedger(cachedMetaResp, metaLedger)) {
        const isDyn = cachedMetaResp.headers.get("X-Nuvio-Dynamic") === "1";
        return clientResponse(cachedMetaResp, isDyn, true);
      }

      // Asked together with TMDB, so that a movie page rarely waits for it.
      let ratingLookup = isMovie ? lookUpImdbRating(mediaType, baseContentId) : null;

      if (!tmdbId && baseContentId.startsWith("tt")) {
        const findData = await fetchTmdbJsonSafe(
          `https://api.themoviedb.org/3/find/${encodeURIComponent(baseContentId)}?api_key=${apiKey}&external_source=imdb_id`,
          86400, 5000, 1, health);
        const hits = isMovie ? findData?.movie_results : findData?.tv_results;
        if (Array.isArray(hits) && hits.length) tmdbId = String(hits[0].id);
      }
      let details = null;
      if (tmdbId && /^\d+$/.test(tmdbId)) {
        const metaAppend = isMovie
          ? "release_dates,external_ids,credits,images,videos,keywords,translations"
          : "external_ids,credits,images,videos,keywords,translations,content_ratings";
        details = await fetchTmdbJsonSafe(
          `https://api.themoviedb.org/3/${endpointType}/${tmdbId}?api_key=${apiKey}&language=en-US&append_to_response=${metaAppend}&include_image_language=en,null`,
          isMovie ? 3600 : 1800, 6500, 1, health
        );
      }

      if (!details || !details.id) {
        if (health.failed) {
          const stale = await readLastGood(cache, metaLastGoodKey);
          if (stale) try {
            const { page, ...doc } = await stale.json();
            if (doc.meta && page) {
              const savedDay = stale.headers.get("X-Nuvio-Day");
              if (savedDay !== metaTodayStr) {
                const badge = dropExpiredTimeBadge({ poster: doc.meta.poster, description: [page.label, page.secondaryLabel].filter(Boolean).join(" • ") }, savedDay);
                doc.meta.poster = badge.poster;
                [page.label, page.secondaryLabel] = badge.description.split(" • ");
              }
              if (doc.meta.status === UNRELEASED_STATUS && String(doc.meta.released).slice(0, 10) <= metaTodayStr) delete doc.meta.status;
              if (isEarlyPosterUrl(doc.meta.poster)) {
                doc.meta.poster = kURL(doc.meta.poster,"plain","",{});
                page.isUnverified = true;
              }
              doc.meta.description = describePage(page, doc.meta.videos);
              if (Array.isArray(doc.meta.videos)) for (const v of doc.meta.videos) { if(v.earlySource) {delete v.earlySource; v.title=String(v.title||"").replace(/^نسخة مبكرة • /,""); v.overview=String(v.overview||"").replace(/^رُصد مصدر مطابق قبل موعد العرض الرسمي\. /,"");} }
              return new Response(JSON.stringify(doc),{headers:{...headers,"Cache-Control":"no-store","X-Nuvio-Cache":"STALE","X-Nuvio-Version":ADDON_VERSION}});
            }
          } catch { warnOnce("stale-meta-json"); }
        }
        const fallbackMeta = await fetchCinemetaMetaFallback(mediaType, baseContentId);
        if (fallbackMeta) {
          return new Response(JSON.stringify({ meta: fallbackMeta }), {
            headers: {
              ...headers,
              "Cache-Control": "no-store",
              "X-Nuvio-Meta": "fallback"
            }
          });
        }
        return new Response(JSON.stringify({ meta: null }), { status: health.failed ? 503 : 404, headers: {...headers,"Cache-Control":"no-store"} });
      }

      const resolvedImdbId = details.external_ids?.imdb_id;
      const effectiveContentId = baseContentId.startsWith("tt")
        ? baseContentId
        : (resolvedImdbId || baseContentId);

      // Started now, so that a first translation runs while the episodes are fetched.
      const rawTitle = findArabicTitle(details) || (isMovie ? (details.title || details.original_title) : (details.name || details.original_name));
      const storyLookup = findArabicStory(resolveArabicOrEnglishOverview(details), rawTitle, { env, cache, ctx, origin: workerOrigin });

      const seasonSnapshot = new Map();
      const videosHealth = { failed: false };
      const statusHealth = { failed: false };
      if (isMovie && !baseContentId.startsWith("tt")) ratingLookup = lookUpImdbRating(mediaType, resolvedImdbId);
      const [{ videos, imdbRating: seriesRating }, awardsDb] = await Promise.all([
        !isMovie ? buildSeriesVideosList(details, effectiveContentId, apiKey, seasonSnapshot, videosHealth) : Promise.resolve({ videos: [] }),
        isMovie ? getTmdbAwardsDatabase(apiKey, cache, ctx, workerOrigin, env, health) : Promise.resolve(null)
      ]);

      const [status, imdbRating] = await Promise.all([
        isMovie
          ? determineMovieStatusAndAwards(details, awardsDb, env, statusHealth)
          : determineSeriesStatus(details, apiKey, env, seasonSnapshot, statusHealth, metaSnap?.posterState),
        isMovie ? ratingLookup : seriesRating
      ]);

      const statusFailed = Boolean(health.failed || statusHealth.failed);
      const metaDiscoveries = isMovie || statusFailed ? [] : [detectEpisodeDiscovery(status, details, metaPublished)];
      const metaSeenLedger = recordEpisodeDiscoveries({ env, cache, ctx, origin: workerOrigin, ledger: metaLedger, discoveries: metaDiscoveries, colo: request.cf?.colo });
      const partialDegraded = Boolean(videosHealth.failed || health.awardsDegraded || statusHealth.failed);

      if (isMovie && Boolean(status?.needsMovieCheck)) {
        ctx?.waitUntil?.(requestMovieCheck(env, cache, workerOrigin, details));
      }
      const tmdbRegularSeasons = !isMovie && Array.isArray(details?.seasons)
        ? details.seasons.filter((s) => Number(s.season_number) > 0 && Number(s.episode_count) > 0)
        : [];
      const tmdbMergedSingleSeason = tmdbRegularSeasons.length === 1 && Number(tmdbRegularSeasons[0].season_number) === 1;
      if (!statusFailed) markEarlyVideos(videos, status, { tmdbMergedSingleSeason });

      // Keep valid non-early badges even if a secondary check (KV/season) had a transient error.
      const directPosterUrl = details.poster_path
        ? (statusFailed && status?.pillColor === "f43f5e")
          ? `https://image.tmdb.org/t/p/w342${details.poster_path}`
          : buildCinematicTopBanner(workerOrigin, env, 
              `https://image.tmdb.org/t/p/w500${details.poster_path}`,
              status.label,
              status.pillColor || status.textColor,
              status.secondaryLabel,
              status.stateHash || null
            )
        : undefined;

      const finalTitle = (rawTitle && rawTitle.trim()) ? rawTitle.trim() : `TMDB #${tmdbId}`;
      const dateStr = isMovie ? details.release_date : details.first_air_date;
      const year = dateStr ? dateStr.split("-")[0] : "";
      const releasedIso = dateStr ? `${dateStr}T00:00:00.000Z` : undefined;
      const genres = Array.isArray(details.genres) ? details.genres.map((g) => g.name).filter(Boolean) : [];
      const cast = topCast(details).map((c) => c.name);
      const director = topDirectors(details).map((c) => c.name);
      const writer = topWriters(details).map((c) => c.name);
      const calendar = isMovie ? movieCalendar(details, metaTodayStr) : null;
      const story = await storyLookup;
      const page = readPageFacts(details, status, { isMovie, isUnverified: statusFailed, overview: story.text, calendar });
      const runtimeMins = resolveRuntimeMinutes(details, isMovie);

      const metaObj = {
        id: baseContentId,
        imdb_id: resolvedImdbId || undefined,
        type: mediaType,
        name: finalTitle,
        poster: directPosterUrl,
        background: toBackground(details.backdrop_path),
        logo: extractBestLogoUrl(details),
        // With seasons missing, the counts and the next episode could be wrong.
        description: describePage(page, videosHealth.failed ? [] : videos),
        releaseInfo: year || undefined,
        released: releasedIso,
        status: isMovie ? resolveMovieStatus(details, calendar) : details.status || undefined,
        lastAirDate: (!isMovie && details.last_air_date) || undefined,
        runtime: runtimeMins ? `${runtimeMins} min` : undefined,
        imdbRating: imdbRating || undefined,
        genres,
        cast,
        director,
        writer: writer.length ? writer : undefined,
        ...resolveCountryAndLanguage(details),
        trailers: extractTrailers(details),
        links: buildMetaLinks(mediaType, resolvedImdbId, imdbRating, genres, cast, director),
        ...(isMovie
          ? { app_extras: buildAppExtras(details), behaviorHints: { defaultVideoId: effectiveContentId } }
          : { videos, app_extras: { ...buildAppExtras(details), seasonPosters: buildSeasonPosters(details, videos) } })
      };

      const isEndedSeries = !isMovie && (details.status === "Ended" || details.status === "Canceled");
      const isDynamicMeta = Boolean(status?.isDynamicEarly || status?.needsMovieCheck || statusFailed || partialDegraded);
      const settledMetaTtl = isDynamicMeta
        ? Math.min(cfg.ttlDynamic, 300)
        : isEndedSeries
          ? 86400
          : (!isMovie && (details.status === "Returning Series" || details.in_production) ? 900 : 3600);
      // Cinemeta did not answer: the page is good, but ask for the rating again soon.
      const metaTtl = Math.min(settledMetaTtl, story.retryAfterSec ?? Infinity, imdbRating === undefined ? RATING_RETRY_TTL_SEC : Infinity, isMovie ? Infinity : secondsToEpisodeChange(videos));

      const metaJsonCacheMaxAge = isDynamicMeta ? 0 : metaTtl;
      const body = JSON.stringify({ meta: metaObj, cacheMaxAge: metaJsonCacheMaxAge, staleRevalidate: 300, staleError: 86400 });
      const cacheHeaders = {
        ...headers,
        "Cache-Control": `public, max-age=${metaTtl}`,
        ...(isMovie ? {} : { [LEDGER_TITLES_HEADER]: describeLedgerTitles([resolvedImdbId || `tmdb:${details.id}`], metaSeenLedger) }),
        "X-Nuvio-Dynamic": isDynamicMeta ? "1" : "0"
      };
      const resp = new Response(body, { headers: cacheHeaders });
      if (!statusFailed && !partialDegraded) storeGood(ctx, cache, cleanMetaCacheKey, metaLastGoodKey, body, cacheHeaders, metaTtl, lastGoodLifetimeSec([{ description: status.label }], isEarlyPosterUrl(directPosterUrl)), `${body.slice(0, -1)},"page":${JSON.stringify(page)}}`);
      else if (!statusFailed) {
        cacheLater(ctx, cache, cleanMetaCacheKey, new Response(body, { headers: cacheHeaders }));
        if (videosHealth.failed) resp.headers.set("X-Nuvio-Degraded", "partial");
      } else {
        resp.headers.set("X-Nuvio-Degraded", "1");
      }
      return clientResponse(resp, isDynamicMeta, false);
    }

    if (path === "/poster" || rawPathSegments[1] === "poster") {
      const apiKey = env.TMDB_API_KEY;
      const cache = typeof caches !== "undefined" ? caches.default : null;

      let rawId = url.searchParams.get("id") || "";
      let mediaType = url.searchParams.get("type") || "movie";
      const versionParam = (url.searchParams.get("v") || "").trim().slice(0, 40);

      if (!rawId && rawPathSegments[1] === "poster") {
        const cleanRawSegs = rawPathSegments.map((s) => s.replace(/\.(png|jpg)$/i, ""));
        if (cleanRawSegs.length >= 4) {
          mediaType = safeDecode(cleanRawSegs[2]);
          rawId = safeDecode(cleanRawSegs.slice(3).join("/"));
        } else if (cleanRawSegs.length === 3) {
          rawId = safeDecode(cleanRawSegs[2]);
        }
      }

      if (!apiKey || !rawId) {
        return new Response("Missing id", { status: 400 });
      }

      const cleanType = mediaType === "series" ? "series" : "movie";
      const cleanId = rawId.trim().slice(0, 64);
      const personId = cleanId.match(PERSON_ID)?.[1];
      if (personId) {
        const photoUrl = await resolvePersonPhoto(personId, { apiKey, cache, ctx, workerOrigin });
        return photoUrl
          ? new Response(null, { status: 302, headers: { "Location": photoUrl } })
          : new Response("Poster not found", { status: 404, headers: { "Cache-Control": "no-store" } });
      }
      if (!/^(?:tt\d+|tmdb:\d+|\d+)$/.test(cleanId)) {
        return new Response("Invalid id format", { status: 400 });
      }

      const posterTodayStr = releaseDay(new Date());
    const posterSnap = versionParam ? null : (await resolveSnapshotWithLedger(env, cache, ctx, workerOrigin)).snap;
    // A title on Home already has its poster in the snapshot: same badge, and no request to TMDB.
    const publishedRow = findPrebuiltRow(posterSnap?.prebuilt, cleanType, cleanId);
    if (publishedRow?.posterPath) {
      return new Response(null, { status: 302, headers: { "Location": renderPrebuiltMeta(publishedRow, workerOrigin, env, posterSnap.prebuilt.day || null, posterTodayStr).poster } });
    }
    const effectivePosterVersion = versionParam ? String(versionParam) : ("gen:" + String(posterSnap?.generationId || "live") + ":" + posterTodayStr);
    const cachedPoster = await getCachedPosterUrl(cache, workerOrigin, cleanType, cleanId, effectivePosterVersion);
      if (cachedPoster && cachedPoster.posterUrl) {
        return new Response(null, {
          status: 302,
          headers: {
            "Location": cachedPoster.posterUrl,
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": `public, max-age=${cfg.ttlDynamic}`
          }
        });
      }

      const resolved = await resolveStyledPosterUrl({
        rawId: cleanId,
        mediaType: cleanType,
        apiKey,
        env,
        cache,
        workerOrigin,
        ctx,
        cfg
      });

      if (!resolved || !resolved.posterUrl) {
        return new Response("Poster not found", { status: 404 });
      }

      const posterTtl = Math.min(cfg.ttlDynamic, resolved.ttlSeconds);
      if (!resolved.degraded) ctx?.waitUntil?.(
        setCachedPosterUrl(cache, workerOrigin, cleanType, cleanId, effectivePosterVersion, resolved.posterUrl, posterTtl)
      );

      return new Response(null, {
        status: 302,
        headers: {
          "Location": resolved.posterUrl,
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": `public, max-age=${posterTtl}`,
          ...(resolved.degraded ? { "X-Nuvio-Degraded": "poster" } : {})
        }
      });
    }

    if (rawPathSegments[1] === "catalog") {
      const apiKey = env.TMDB_API_KEY;
      if (!apiKey) return new Response(JSON.stringify({ metas: [] }), { status:503, headers:{...headers,"Cache-Control":"no-store"} });

      const mediaType = safeDecode(rawPathSegments[2] || "");
      const rawCatSeg = (rawPathSegments[3] || "").replace(/\.json$/i, "");
      const catalogId = safeDecode(rawCatSeg);
      if (!CATALOGS.some(c => c.id === catalogId && c.type === mediaType)) return new Response(JSON.stringify({metas:[]}), {status:404,headers});
      const budget = createSubrequestBudget(undefined, CATALOG_CLOSING_CALLS);
      const health = { failed: false, budget };
      const rawExtraJoined = rawPathSegments.slice(4).join("/").replace(/\.json$/i, "");

      let rawSkip = url.searchParams.get("skip") || "0";
      let extraFilter = url.searchParams.get("genre") || "";
      let searchQuery = url.searchParams.get("search") || "";

      if (rawExtraJoined) {
        for (const pair of rawExtraJoined.split("&")) {
          const eqIdx = pair.indexOf("=");
          if (eqIdx === -1) continue;
          const k = safeDecode(pair.slice(0, eqIdx));
          const v = safeDecode(pair.slice(eqIdx + 1));
          if (k === "skip") rawSkip = v || "0";
          else if (k === "genre") extraFilter = v || "";
          else if (k === "search") searchQuery = v || "";
        }
      }

      if (searchQuery.length > 200 || extraFilter.length > 80) return new Response(JSON.stringify({metas:[]}), {status:400,headers});
      const parsedSkip = parseInt(rawSkip, 10);
      const skip = Number.isFinite(parsedSkip) && parsedSkip > 0 ? parsedSkip : 0;

      if (catalogId.endsWith("-search") && !searchQuery.trim()) {
        return new Response(JSON.stringify({ metas: [] }), { headers });
      }

      const cache = countCacheCalls(typeof caches !== "undefined" ? caches.default : null, budget);
      if (catalogId === "people-search") {
        const { people } = skip > 0 ? { people: [] } : await loadPersonSearch(searchQuery, { apiKey, cache, ctx, workerOrigin, health });
        const isUnanswered = health.failed && !people.length;
        return new Response(JSON.stringify({ metas: people.map(renderPersonCard), cacheMaxAge: isUnanswered ? 0 : 3600 }), {
          status: isUnanswered ? 503 : 200,
          headers: { ...headers, "Cache-Control": "no-store", "X-Nuvio-Count": String(people.length), "X-Nuvio-Version": ADDON_VERSION }
        });
      }
      const listParams = { genre: extraFilter, search: searchQuery.trim() };
      const page = await resolveCatalogPage(cache, workerOrigin, mediaType, catalogId, listParams, skip);
      if (page > 500) return new Response(JSON.stringify({ metas: [] }), { headers });
      const lastGoodKey = buildStaleKey(workerOrigin, "catalog", [mediaType, catalogId, page], listParams);
      // Every non-empty answer records which TMDB page follows it (see resolveCatalogPage).
      let lastPage = page;
      const rememberNextPage = (count, last = lastPage) => rememberCatalogPage(ctx, cache, workerOrigin, mediaType, catalogId, listParams, skip, count, last);
      const lastPageOf = (saved) => Number(saved.headers.get(LAST_PAGE_HEADER)) || page;
      const degraded = async (partial = []) => {
        const resp = await degradedCatalog(cache, lastGoodKey, headers, partial, { isTodayCatalog: catalogId === "tv-today" });
        rememberNextPage(Number(resp.headers.get("X-Nuvio-Count") || 0), resp.headers.get("X-Nuvio-Cache") === "STALE" ? lastPageOf(resp) : lastPage);
        return resp;
      };
    const catalogTodayStr = releaseDay(new Date());
    const { published: catalogPublished, snap: catalogSnap, ledger: catalogLedger } = await resolveSnapshotWithLedger(env, cache, ctx, workerOrigin, { onRollback: (r) => { telemetry.snapshotFallbackCount += 1; telemetry.lastRollbackReason = r; }, onGenerationMismatch: () => { telemetry.generationMismatchCount += 1; } });
    const catalogGenTag = catalogSnap?.generationId || "live";
    headers["X-Nuvio-Generation"] = String(catalogGenTag);
    headers["X-Nuvio-Slot"] = String(catalogSnap?.slot || "live").toUpperCase();
    headers["X-Nuvio-Snapshot-Source"] = String(catalogSnap?.source || "none");
    headers["X-Nuvio-Consistency"] = catalogSnap?.consistent ? "verified" : "degraded";
    const canonicalCacheUrl = new URL(workerOrigin + "/__catalog-cache-v3/" + ADDON_VERSION + "/" + encodeURIComponent(catalogGenTag) + "/" + encodeURIComponent(catalogTodayStr) + "/" + encodeURIComponent(mediaType) + "/" + encodeURIComponent(catalogId));
      canonicalCacheUrl.searchParams.set("skip", String(skip));
      canonicalCacheUrl.searchParams.set("page", String(page));
      if (extraFilter) canonicalCacheUrl.searchParams.set("genre", extraFilter);
      if (searchQuery) canonicalCacheUrl.searchParams.set("search", searchQuery.trim());
      const cacheKey = new Request(canonicalCacheUrl.toString(), { method: "GET" });

      const isEarlyCatalog = catalogId === "mov-early" || catalogId === "tv-early";
      const isRamadanCatalog = catalogId === RAMADAN_CATALOG_ID;
      const isDefaultFirstPage = skip === 0 && (!extraFilter || extraFilter === "All") && !searchQuery;

      const cachedResponse = await safeCacheMatch(cache, cacheKey);
      if (cachedResponse && !isBehindLedger(cachedResponse, catalogLedger)) {
        const isDyn = cachedResponse.headers.get("X-Nuvio-Dynamic") === "1";
        rememberNextPage(Number(cachedResponse.headers.get("X-Nuvio-Count") || 0), lastPageOf(cachedResponse));
        return clientResponse(cachedResponse, isDyn, true);
      }

      const prebuiltKey = `${mediaType}:${catalogId}`;
      // The published Ramadan list is complete: nothing follows it.
      if (isRamadanCatalog && skip > 0 && catalogSnap?.prebuilt?.catalogs?.[prebuiltKey]?.length && isPrebuiltListFresh(catalogSnap.prebuilt, prebuiltKey)) {
        return new Response(JSON.stringify({ metas: [], cacheMaxAge: 300 }), { headers: { ...headers, "Cache-Control": "no-store", "X-Nuvio-Count": "0", "X-Nuvio-Version": ADDON_VERSION } });
      }

      // 1. Instant Pre-Built Catalog fast-path from EARLY_KV (zero TMDB subrequests)
      if (isDefaultFirstPage) {
        const prebuiltBundle = catalogSnap?.prebuilt || null;
        const prebuiltRows = prebuiltBundle?.catalogs?.[prebuiltKey];
        if (Array.isArray(prebuiltRows) && (prebuiltRows.length > 0 || isEarlyCatalog) && isPrebuiltListFresh(prebuiltBundle, prebuiltKey)) {
          recordTelemetry("catalogPrebuiltHits");
          let metas = prebuiltRows.map((row) => renderPrebuiltMeta(row, workerOrigin, env, prebuiltBundle?.day || null, catalogTodayStr));
        if (catalogId === "tv-today" && prebuiltBundle?.day && prebuiltBundle.day !== catalogTodayStr) {
          metas = metas.filter((m) => isTodayCatalogLabel(m?.description, isEarlyPosterUrl(m?.poster) ? "f43f5e" : null));
        }
          const isDynamicCatalog = isEarlyCatalog || catalogId === "tv-today" || prebuiltRows.some((r) => r.isDynamic);
          // Clients that honor cacheMaxAge must not hold an older episode number for long.
          // Neither may outlive the list itself: /poster stops using it at the same moment.
          const secondsLeft = Math.max(1, Math.floor(prebuiltListMsLeft(prebuiltBundle, prebuiltKey) / 1000));
          const jsonCacheMaxAge = (isEarlyCatalog || catalogId === "tv-today") ? 0 : Math.min(300, secondsLeft);
          const edgeMaxAge = Math.min((isEarlyCatalog || catalogId === "tv-today") ? 120 : 300, secondsLeft);
          const responseJsonBody = JSON.stringify({
            metas,
            cacheMaxAge: jsonCacheMaxAge,
            staleRevalidate: 300,
            staleError: 86400
          });
          const cacheHeaders = {
            ...headers,
            "Cache-Control": `public, max-age=${edgeMaxAge}`,
            "X-Nuvio-Dynamic": isDynamicCatalog ? "1" : "0",
            "X-Nuvio-Source": "prebuilt-kv",
            ...seriesTitlesHeader(metas, catalogLedger),
            "X-Nuvio-Count": String(metas.length),
        "X-Nuvio-Generation": String(catalogSnap?.generationId || prebuiltBundle?.generationId || "legacy"),
        "X-Nuvio-Slot": String(catalogSnap?.slot || prebuiltBundle?.slot || "legacy").toUpperCase(),
        "X-Nuvio-Snapshot-Source": String(catalogSnap?.source || "legacy"),
        "X-Nuvio-Consistency": catalogSnap?.consistent ? "verified" : "degraded"
          };
          const response = new Response(responseJsonBody, { headers: cacheHeaders });
          storeGood(ctx, cache, cacheKey, lastGoodKey, responseJsonBody, cacheHeaders, edgeMaxAge, lastGoodLifetimeSec(metas, isEarlyCatalog || catalogId === "tv-today"));
          rememberNextPage(metas.length);
          return clientResponse(response, isDynamicCatalog, false);
        }
      }

      // 2. Live fallback for Dedicated Early Releases catalog if prebuilt KV is missing/stale
      if (isEarlyCatalog) {
        if (skip > 0) {
          return new Response(JSON.stringify({ metas: [], cacheMaxAge: 0 }), {
            headers: { ...headers, "Cache-Control": "no-store", "X-Nuvio-Version": ADDON_VERSION }
          });
        }
        recordTelemetry("catalogLiveHits");
        const earlyMetas = await buildEarlyCatalogLiveFallback(mediaType, apiKey, env, cache, workerOrigin, ctx, budget);
        const responseJsonBody = JSON.stringify({
          metas: earlyMetas,
          cacheMaxAge: 0,
          staleRevalidate: 120,
          staleError: 3600
        });
        const cacheHeaders = {
          ...headers,
          "Cache-Control": "public, max-age=180",
          "X-Nuvio-Dynamic": "1",
          "X-Nuvio-Source": "live-kv"
        };
        const response = new Response(responseJsonBody, { headers: cacheHeaders });
        storeGood(ctx, cache, cacheKey, lastGoodKey, responseJsonBody, cacheHeaders, 180, lastGoodLifetimeSec(earlyMetas, true));
        return clientResponse(response, true, false);
      }

      recordTelemetry("catalogLiveHits");
      const isComingSoon = catalogId.endsWith("-soon") || extraFilter === "Coming Soon";
      const isTodayCatalog = catalogId === "tv-today";
      let awardsDbPromise = null;
      const getAwardsLazy = () => {
        if (!awardsDbPromise) {
          awardsDbPromise = getTmdbAwardsDatabase(apiKey, cache, ctx, workerOrigin, env, health);
        }
        return awardsDbPromise;
      };

      const tvExcludeSet = isTodayCatalog ? EXCLUDED_TODAY_TV_GENRES : EXCLUDED_TV_GENRES;
      // Whoever types a title wants it: a search by title leaves out nothing that TMDB found.
      const isTitleSearch = catalogId === "mov-search" || catalogId === "tv-search";
      const isListable = (item) => {
        if (isTitleSearch) return Boolean(item?.id);
        if (!item || !item.poster_path) return false;
        const itemIsMovie = item._resolvedType === "movie";
        if (EXCLUDED_INDIAN_LANGS.has(item.original_language)) return false;
        if (Array.isArray(item.origin_country) && item.origin_country.includes("IN")) return false;
        if (extraFilter === "Animation" && item.original_language === "ja") return false;
        if (extraFilter === "Asian" && (item.original_language === "ko" || (Array.isArray(item.genre_ids) && item.genre_ids.includes(16)))) return false;
        if (!itemIsMovie && Array.isArray(item.genre_ids)) {
          if (isRamadanCatalog ? !isRamadanGenre(item.genre_ids) : item.genre_ids.some((gid) => tvExcludeSet.has(gid))) return false;
        }
        if (isComingSoon) {
          if (!item.overview || item.overview.trim().length < 10) return false;
          const itemDate = itemIsMovie ? item.release_date : item.first_air_date;
          if (!itemDate) return false;
        }
        return true;
      };

      let taggedItems = [], isSearchIncomplete = false;

      if (catalogId === "mov-oscar") {
        const oscarRaw = await fetchOscarCatalogItems(apiKey, extraFilter, page, { cache, ctx, workerOrigin, health });
        if (health.failed && oscarRaw.length === 0) return degraded();
        taggedItems = oscarRaw.map((it) => ({ ...it, _resolvedType: "movie" }));
      } else if (catalogId === "mov-person-search" || catalogId === "tv-person-search") {
        const { works } = await loadPersonSearch(searchQuery, { apiKey, cache, ctx, workerOrigin, health });
        const pageWorks = (works?.[mediaType] || []).slice((page - 1) * TMDB_PAGE_SIZE, page * TMDB_PAGE_SIZE);
        if (!pageWorks.length) {
          if (health.failed) return degraded();
          return new Response(JSON.stringify({ metas: [], cacheMaxAge: 3600 }), { headers: { ...headers, "Cache-Control": "no-store", "X-Nuvio-Count": "0", "X-Nuvio-Version": ADDON_VERSION } });
        }
        taggedItems = pageWorks.map((it) => ({ ...it, _resolvedType: mediaType }));
      } else {
        const listCacheTtl = isTodayCatalog ? 300 : 1800;
        const readPage = searchQuery && catalogId.endsWith("-search")
          ? openTitleSearch(searchQuery, { mediaType, catalogId, genre: extraFilter, apiKey, cache, ctx, workerOrigin, health })
          : (n) => fetchTmdbJsonSafe(buildTmdbUrl(mediaType, catalogId, extraFilter, searchQuery, n, apiKey), listCacheTtl, 4500, 1, health);
        // The apps stop at an empty page, so a search reads on past one that has nothing to show.
        // Only a search says that more pages follow.
        for (;; lastPage++) {
          const listData = await readPage(lastPage);
          if (!Array.isArray(listData?.results)) { fault(health,"catalog-data"); return degraded(); }
          isSearchIncomplete ||= Boolean(listData.isIncomplete);
          taggedItems = listData.results.map((it) => ({ ...it, _resolvedType: mediaType }));
          if (!listData.hasMore || lastPage >= page + MAX_EMPTY_SEARCH_PAGES || taggedItems.some(isListable)) break;
        }
      }

      let items = taggedItems.filter(isListable);

      if (isComingSoon) {
        items.sort((a, b) => {
          const dateA = (a._resolvedType === "movie" ? a.release_date : a.first_air_date) || "9999-12-31";
          const dateB = (b._resolvedType === "movie" ? b.release_date : b.first_air_date) || "9999-12-31";
          return dateA.localeCompare(dateB);
        });
      }

      let hasDynamicEarlyCandidate = false;
      let shortestItemTtl = 21600;
      let failedItemsCount = 0;
      let deferredItemsCount = 0;
      const mapperHealth = { failed: false };
      const discoveries = [];

      const listItemsKey = buildListItemsKey(workerOrigin, ADDON_VERSION, mediaType, catalogId, page, listParams);
      const savedItems = await readListItems(items.length ? await safeCacheMatch(cache, listItemsKey) : null);
      const resolvedItems = {}, neededSeasons = {}, foundNames = {};
      const saveItem = (item, payload, ttlSeconds) => { resolvedItems[item.id] = { ...payload, expiresAt: Date.now() + ttlSeconds * 1000 }; };

      // 1. Titles saved with this page, and TMDB details for the others.
      const metaById = new Map(), pending = [];
      await mapWithConcurrencyLimit(items, 6, async (item) => {
        const itemMediaType = item._resolvedType;
        const isMovie = itemMediaType === "movie";

        const cachedItemMeta = savedItems.items[item.id];
        if (cachedItemMeta) {
          // Country/content blocks do not depend on the snapshot: keep them for their full TTL.
          if (cachedItemMeta.skip && cachedItemMeta.reason === "blocked") return;
          if (cachedItemMeta.cachedDay !== catalogTodayStr || cachedItemMeta.cachedGenerationId !== catalogGenTag) {
            recordTelemetry("staleItemCount");
          } else if (cachedItemMeta.skip) { shortestItemTtl=Math.min(shortestItemTtl,Math.max(1,Math.floor((cachedItemMeta.expiresAt-Date.now())/1000)||1)); return; }
          if (cachedItemMeta.staticMeta) {
              recordTelemetry("itemCacheHits");
              const rehydrated = rehydrateCachedStaticItem(cachedItemMeta, { isMovie, tmdbId: item.id, catalogSnap, catalogTodayStr, catalogGenTag, workerOrigin, env, isTodayCatalog });
              if (rehydrated?.dropFromToday) return;
              if (rehydrated?.meta) {
                if (rehydrated.revalidated) recordTelemetry("itemCacheRevalidated");
                if (rehydrated.expectedHash && rehydrated.meta.poster) {
                  recordTelemetry("itemPosterChecks");
                  const servedPoster = new URL(rehydrated.meta.poster);
                  if (servedPoster.searchParams.get("v") !== rehydrated.expectedHash || !safeDecode(servedPoster.pathname).includes("/" + rehydrated.expectedLabel)) {
                    recordTelemetry("posterHashMismatchCount");
                  }
                }
                if (cachedItemMeta.isDynamicEarly) hasDynamicEarlyCandidate = true;
                shortestItemTtl = Math.min(shortestItemTtl, Math.max(1, Math.floor((cachedItemMeta.expiresAt - Date.now()) / 1000) || 1));
                metaById.set(item.id, isTodayCatalog ? { ...rehydrated.meta, _todayRank: rehydrated.todayRank } : rehydrated.meta);
                return;
              }
            }
        }

        const endpointType = isMovie ? "movie" : "tv";
        const append = isMovie
          ? "release_dates,external_ids,keywords,alternative_titles,translations"
          : "external_ids,keywords,alternative_titles,translations";
        const guessedSeason = isMovie ? null : guessActiveSeason(item, savedItems.seasons[item.id], catalogSnap?.posterState?.entries?.[String(item.id)]);

        const detailsUrl = `https://api.themoviedb.org/3/${endpointType}/${item.id}?api_key=${apiKey}&language=en-US&append_to_response=${append}${guessedSeason ? `,season/${guessedSeason}` : ""}`;
        const itemHealth = { failed: false, budget };
        const detailsTtl = isMovie ? 3600 : (isTodayCatalog ? 600 : 1800);
        const details = await fetchTmdbJsonSafe(detailsUrl, detailsTtl, 4000, 0, itemHealth);
        if (!details?.id) { failedItemsCount++; warnOnce("item-data"); return; }
        if (guessedSeason && !readAppendedSeason(details, guessedSeason) && details.seasons?.some((season) => Number(season?.season_number) === guessedSeason)) warnOnce("season-append-missing");

        const isIndianBlocked =
          EXCLUDED_INDIAN_LANGS.has(details.original_language) ||
          (Array.isArray(details.origin_country) && details.origin_country.includes("IN")) ||
          (Array.isArray(details.production_countries) && details.production_countries.some((c) => c.iso_3166_1 === "IN"));

        if (!isTitleSearch && (isIndianBlocked || isUnwantedWork(details, item, isMovie))) {
          saveItem(item, { skip: true, reason: "blocked" }, cfg.ttlStable);
          return;
        }

        if (isTodayCatalog && Array.isArray(details.genres) && details.genres.some((g) => Number(g.id) === 10766)) {
          return;
        }
        if (isRamadanCatalog && !beganInRamadan(details, catalogTodayStr)) {
          saveItem(item, { skip: true, cachedDay: catalogTodayStr, cachedGenerationId: catalogGenTag }, 3600);
          return;
        }
        pending.push({ item, itemMediaType, isMovie, details, itemHealth });
      }, mapperHealth);

      // 2. Names come before badges: a title without one cannot be listed at all.
      await mapWithConcurrencyLimit(pending, 6, async (entry) => {
        const { item, isMovie, details, itemHealth } = entry;
        const savedName = savedItems.names[item.id];
        const titleRes = savedName ? { title: savedName } : await resolveGlobalEnglishOrArabicTitle(details, item, isMovie, itemHealth);
        entry.title = titleRes.title;
        if (titleRes.lookedUp) foundNames[item.id] = titleRes.title;
        if (titleRes.title) return;
        if (isTitleSearch) {
          entry.title = [details.title, details.name, item.title, item.name].find(Boolean);
          entry.isNamePending = Boolean(titleRes.deferred || titleRes.transientError);
          return;
        }
        if (titleRes.deferred) deferredItemsCount++;
        else if (titleRes.transientError) { failedItemsCount++; warnOnce("title-temporary"); }
        else { shortestItemTtl=Math.min(shortestItemTtl,3600); saveItem(item, { skip: true, cachedDay: catalogTodayStr, cachedGenerationId: catalogGenTag }, 3600); }
      }, mapperHealth);

      // 3. Badges. Episode lookups use what is left of the budget, the most recent episodes first.
      const named = pending.filter((entry) => entry.title).sort((a, b) => daysToNearestEpisode(a.details) - daysToNearestEpisode(b.details));
      await mapWithConcurrencyLimit(named, 6, async ({ item, itemMediaType, isMovie, details, itemHealth, title, isNamePending }) => {
        const awardsDb = isMovie ? await getAwardsLazy() : null;
        const status = isMovie
          ? await determineMovieStatusAndAwards(details, awardsDb, env, itemHealth)
          : await determineSeriesStatus(details, apiKey, env, undefined, itemHealth, catalogSnap?.posterState);
        // Without an answer about its name the work is shown, but not saved.
        if (isNamePending) itemHealth.deferred = true;
        if (itemHealth.season) neededSeasons[item.id] = itemHealth.season;
        if (itemHealth.failed) failedItemsCount++;
        else if (itemHealth.deferred) deferredItemsCount++;
        else if (!isMovie) discoveries.push(detectEpisodeDiscovery(status, details, catalogPublished));

        const isItemDynamic = Boolean(status?.isDynamicEarly || status?.needsMovieCheck || itemHealth.failed || itemHealth.deferred);
        if (isItemDynamic) hasDynamicEarlyCandidate = true;

        const contentId = details.external_ids?.imdb_id || `tmdb:${item.id}`;
        const imdbRating = item.vote_average && item.vote_average > 0 ? item.vote_average.toFixed(1) : undefined;
        const dateStr = isMovie ? item.release_date : item.first_air_date;
        const year = dateStr ? dateStr.split("-")[0] : "";

        // Never strip valid non-early badges on transient secondary errors (KV/season).
        let posterUrl = null;
        const posterPath = details.poster_path || item.poster_path;
        if (posterPath) {
          const tmdbImg = `https://image.tmdb.org/t/p/w500${posterPath}`;
          posterUrl = ((itemHealth.failed || itemHealth.deferred) && status?.pillColor === "f43f5e")
            ? `https://image.tmdb.org/t/p/w342${posterPath}`
            : buildCinematicTopBanner(workerOrigin, env, 
                tmdbImg,
                status.label,
                status.pillColor || status.textColor,
                status.secondaryLabel,
                status.stateHash || null
              );
        }

        const finalMeta = {
          id: contentId,
          type: itemMediaType,
          name: title,
          poster: posterUrl,
          background: toBackground(details.backdrop_path),
          imdbRating,
          releaseInfo: year,
          description: [status.label, status.secondaryLabel, resolveArabicOrEnglishOverview(details, item.overview)].filter(Boolean).join(" • ")
        };

        const itemTtl = (itemHealth.failed || awardsDb?.degraded)
          ? Math.min(cfg.ttlDynamic, getItemCacheTtlByStatus(status, cfg))
          : getItemCacheTtlByStatus(status, cfg);
        shortestItemTtl = Math.min(shortestItemTtl, itemTtl);
        if (!itemHealth.failed && !itemHealth.deferred && !awardsDb?.degraded) saveItem(item, {
          staticMeta: { id: contentId, type: itemMediaType, tmdbId: item.id, name: title, posterPath: posterPath || null, backdropPath: details.backdrop_path || null, imdbRating, releaseInfo: year, overview: resolveArabicOrEnglishOverview(details, item.overview), statusText: details.status || null, todayRank: isMovie ? 0 : getTodayCatalogRank(details) },
          baseStatus: { label: status.label || null, pillColor: status.pillColor || status.textColor || null, secondaryLabel: status.secondaryLabel || null, stateHash: status.stateHash || null, airDate: status.airDate || null, season: status.season || null, rangeStart: status.rangeStart ?? null, rangeEnd: status.rangeEnd ?? null, lastVerifiedEp: status.lastVerifiedEp ?? null, isFullSeason: Boolean(status.isFullSeason || status.label === "الموسم كامل") },
          centralHash: isMovie ? null : catalogSnap?.posterState?.entries?.[String(item.id)]?.stateHash || null,
          hadCentralEntry: Boolean(!isMovie && catalogSnap?.posterState?.entries?.[String(item.id)]),
          cachedGenerationId: catalogGenTag, cachedDay: catalogTodayStr, isDynamicEarly: isItemDynamic
        }, itemTtl);

        if (isTodayCatalog) {
          // A failed season lookup says nothing about today: keep what TMDB listed.
          if (!itemHealth.failed && !itemHealth.deferred && !isTodayCatalogLabel(status.label, status.pillColor || status.textColor)) return;
          finalMeta._todayRank = getTodayCatalogRank(details);
        }
        metaById.set(item.id, finalMeta);
      }, mapperHealth);

      const seenLedger = recordEpisodeDiscoveries({ env, cache, ctx, origin: workerOrigin, ledger: catalogLedger, discoveries, colo: request.cf?.colo });
      if ([resolvedItems, neededSeasons, foundNames].some((found) => Object.keys(found).length)) {
        const merge = (saved, found) => Object.fromEntries(items.map(({ id }) => [id, found[id] ?? saved[id]]).filter(([, value]) => value));
        cacheLater(ctx, cache, listItemsKey, buildListItemsResponse({
          items: merge(savedItems.items, resolvedItems), seasons: merge(savedItems.seasons, neededSeasons), names: merge(savedItems.names, foundNames)
        }));
      }
      let metas = items.map((item) => metaById.get(item.id)).filter(Boolean);
      if (isTodayCatalog) {
        metas.sort((a, b) => (a._todayRank || 0) - (b._todayRank || 0));
        metas = metas.map(({ _todayRank, ...clean }) => clean);
      }
      if (isRamadanCatalog) metas = sortRamadanFirst(metas, (meta) => meta.description);
      const majorityFailed = items.length > 0 && (failedItemsCount > Math.floor(items.length / 2) || (metas.length === 0 && failedItemsCount > 0));
      if (health.failed || majorityFailed) return degraded(metas);
      const partialDegraded = Boolean(failedItemsCount > 0 || mapperHealth.failed || health.awardsDegraded);
      if (partialDegraded) shortestItemTtl = Math.min(shortestItemTtl, cfg.ttlDynamic);
      // The next visit finds the finished titles saved, so it can afford the ones left over.
      if (deferredItemsCount > 0) {
        shortestItemTtl = Math.min(shortestItemTtl, DEFERRED_PAGE_TTL_SEC);
        telemetry.catalogDeferredItems += deferredItemsCount;
      }
      if (isSearchIncomplete) shortestItemTtl = Math.min(shortestItemTtl, INCOMPLETE_SEARCH_TTL_SEC);
      const isDynamicCatalog = hasDynamicEarlyCandidate || partialDegraded || deferredItemsCount > 0 || isTodayCatalog;
      const cacheMaxAge = Math.max(1, Math.min(shortestItemTtl, isDynamicCatalog ? cfg.ttlDynamic : 21600));
      const jsonCacheMaxAge = isTodayCatalog ? 0 : (isDynamicCatalog ? Math.min(cacheMaxAge, 300) : Math.min(cacheMaxAge, 3600));
      const responseJsonBody = JSON.stringify({
        metas,
        cacheMaxAge: jsonCacheMaxAge,
        staleRevalidate: 300,
        staleError: 86400
      });

      const cacheHeaders = {
        ...headers,
        "Cache-Control": `public, max-age=${cacheMaxAge}`,
        "X-Nuvio-Dynamic": isDynamicCatalog ? "1" : "0",
        "X-Nuvio-Source": "live-tmdb",
        ...seriesTitlesHeader(metas, seenLedger),
        "X-Nuvio-Count": String(metas.length),
        ...(lastPage > page ? { [LAST_PAGE_HEADER]: String(lastPage) } : {}),
        ...(failedItemsCount > 0 || mapperHealth.failed ? { "X-Nuvio-Degraded": "partial" } : deferredItemsCount > 0 ? { "X-Nuvio-Degraded": "deferred" } : {})
      };
      const response = new Response(responseJsonBody, { headers: cacheHeaders });

      if (partialDegraded || deferredItemsCount > 0 || isSearchIncomplete) cacheLater(ctx, cache, cacheKey, new Response(responseJsonBody, { headers: cacheHeaders }));
      else storeGood(ctx, cache, cacheKey, lastGoodKey, responseJsonBody, cacheHeaders, cacheMaxAge, lastGoodLifetimeSec(metas, isTodayCatalog));
      rememberNextPage(metas.length);
      return clientResponse(response, isDynamicCatalog, false);
    }

    return new Response("Not Found", { status: 404, headers });
  }
};

async function diagnoseItemStatus({ rawId, mediaType, apiKey, env, cache, workerOrigin, ctx }) {
  const health = {failed:false};
  const cleanId = rawId.trim();
  const isMovie = mediaType === "movie";
  const endpointType = isMovie ? "movie" : "tv";
  let tmdbId = null;

  if (cleanId.startsWith("tmdb:")) {
    tmdbId = cleanId.replace("tmdb:", "").split(":")[0];
  } else if (cleanId.startsWith("tt")) {
    const imdbId = cleanId.split(":")[0];
    const findData = await fetchTmdbJsonSafe(
      `https://api.themoviedb.org/3/find/${encodeURIComponent(imdbId)}?api_key=${apiKey}&external_source=imdb_id`,
      3600, 3500, 1
    );
    if (findData) {
      const hits = isMovie ? findData.movie_results : findData.tv_results;
      if (Array.isArray(hits) && hits.length > 0) tmdbId = hits[0].id;
    }
  } else if (/^\d+$/.test(cleanId)) {
    tmdbId = cleanId;
  }

  if (!tmdbId) return { error: "Could not resolve TMDB ID", input: cleanId };

  const append = isMovie ? "release_dates,external_ids,keywords" : "external_ids,keywords";

  const [details, awardsDb] = await Promise.all([
    fetchTmdbJsonSafe(`https://api.themoviedb.org/3/${endpointType}/${tmdbId}?api_key=${apiKey}&language=en-US&append_to_response=${append}`, 600, 4000, 1),
    isMovie ? getTmdbAwardsDatabase(apiKey, cache, ctx, workerOrigin, env) : Promise.resolve(null)
  ]);

  if (!details) return { error: "TMDB details fetch failed", tmdbId };

  const { snap: dbgSnap } = await resolveSnapshotWithLedger(env, cache, ctx, workerOrigin);
  const status = isMovie
    ? await determineMovieStatusAndAwards(details, awardsDb, env, health)
    : await determineSeriesStatus(details, apiKey, env, undefined, health, dbgSnap?.posterState);

  const kvLock = isMovie
    ? await getLockedEarlyStatus(env, `movie:${tmdbId}`)
    : await getSeasonEarlyLockDirect(
        env,
        tmdbId,
        Math.max(1, Number(details.next_episode_to_air?.season_number || details.last_episode_to_air?.season_number || 1))
      );

  const canonicalId = details.external_ids?.imdb_id || `tmdb:${tmdbId}`;
  const cachedMeta = cache ? await cache.match(buildMetaCacheKey({ origin: workerOrigin, version: ADDON_VERSION, generationId: dbgSnap?.generationId || "live", todayStr: releaseDay(new Date()), mediaType, contentId: canonicalId })) : null;
  const snapshot = cachedMeta ? await cachedMeta.json().catch(() => null) : null;
  const expected = details.poster_path
    ? buildCinematicTopBanner(workerOrigin, env, 
        `https://image.tmdb.org/t/p/w500${details.poster_path}`,
        status.label,
        status.pillColor || status.textColor,
        status.secondaryLabel,
        status.stateHash || null
      )
    : null;

  return {
    version: ADDON_VERSION,
    calendar: "Asia/Riyadh",
    day: releaseDay(),
    filterVersions: { movie: MOVIE_FILTER_VER, series: SERIES_LOCK_VER },
    movieWindowDays: MOVIE_WINDOW,
    cacheChecks: {
      metaMatches: snapshot?.meta?.poster ? snapshot.meta.poster === expected : null,
      cachedEarlyEpisodes: snapshot?.meta?.videos?.filter((v) => v.earlySource).map((v) => v.episode) ?? null
    },
    tmdbId,
    imdbId: details.external_ids?.imdb_id || null,
    type: mediaType,
    title: details.title || details.name,
    tmdbStatus: details.status,
    releaseOrFirstAir: details.release_date || details.first_air_date,
    lastEpisode: details.last_episode_to_air || null,
    nextEpisode: details.next_episode_to_air || null,
    computedStatus: status,
    kvEarlyLock: kvLock
  };
}

async function resolveStyledPosterUrl({ rawId, mediaType, apiKey, env, cache, workerOrigin, ctx, cfg }) {
  const health = {failed:false};
  const cleanId = rawId.trim();
  const isMovie = mediaType === "movie";
  const endpointType = isMovie ? "movie" : "tv";
  let tmdbId = null;

  if (cleanId.startsWith("tmdb:")) {
    tmdbId = cleanId.replace("tmdb:", "").split(":")[0];
  } else if (cleanId.startsWith("tt")) {
    const imdbId = cleanId.split(":")[0];
    const findData = await fetchTmdbJsonSafe(
      `https://api.themoviedb.org/3/find/${encodeURIComponent(imdbId)}?api_key=${apiKey}&external_source=imdb_id`,
      86400, 3500, 1, health
    );
    if (findData) {
      const hits = isMovie ? findData.movie_results : findData.tv_results;
      if (Array.isArray(hits) && hits.length > 0) tmdbId = hits[0].id;
    }
  } else if (/^\d+$/.test(cleanId)) {
    tmdbId = cleanId;
  }

  if (!tmdbId) return null;

  const append = isMovie ? "release_dates,external_ids,keywords" : "external_ids,keywords";

  const [details, awardsDb] = await Promise.all([
    fetchTmdbJsonSafe(
      `https://api.themoviedb.org/3/${endpointType}/${tmdbId}?api_key=${apiKey}&language=en-US&append_to_response=${append}`,
      isMovie ? 3600 : 1800, 4000, 1, health
    ),
    isMovie ? getTmdbAwardsDatabase(apiKey, cache, ctx, workerOrigin, env, health) : Promise.resolve(null)
  ]);

  if (!details || !details.poster_path) return null;

  const posterSnap = isMovie ? null : (await resolveSnapshotWithLedger(env, cache, ctx, workerOrigin)).snap;
  const status = isMovie
    ? await determineMovieStatusAndAwards(details, awardsDb, env, health)
    : await determineSeriesStatus(details, apiKey, env, undefined, health, posterSnap?.posterState);

  const tmdbImg = `https://image.tmdb.org/t/p/w500${details.poster_path}`;
  const posterUrl = buildCinematicTopBanner(workerOrigin, env, 
    tmdbImg,
    status.label,
    status.pillColor || status.textColor,
    status.secondaryLabel,
    status.stateHash || null
  );

  return {
    posterUrl: health.failed ? tmdbImg : posterUrl,
    ttlSeconds: health.awardsDegraded ? Math.min(cfg.ttlDynamic,getItemCacheTtlByStatus(status,cfg)) : getItemCacheTtlByStatus(status, cfg),
    degraded: health.failed
  };
}

function getSeasonEpisodeCount(details, seasonNumber) {
  if (!details || !Array.isArray(details.seasons)) return null;
  const target = details.seasons.find((s) => Number(s.season_number) === Number(seasonNumber));
  return target && target.episode_count > 0 ? Number(target.episode_count) : null;
}


const PERSON_ID = /^person:(\d{1,12})$/;
const PERSON_TTL_SEC = 86400;
const PERSON_NOT_FOUND_TTL_SEC = 6 * 3600;
// The people a query means, and the works of the first one. The three lists of a search share this
// document: they arrive together, again after every pause in typing.
async function loadPersonSearch(searchQuery, { apiKey, cache, ctx, workerOrigin, health }) {
  const query = tidyQuery(searchQuery);
  const key = new Request(`${workerOrigin}/__person-search-v1/${encodeURIComponent(query)}`, { method: "GET" });
  const saved = await safeCacheMatch(cache, key);
  if (saved) try { return await saved.json(); } catch { warnOnce("person-search-json"); }

  const fetchTmdb = (path, params = "") => fetchTmdbJsonSafe(`https://api.themoviedb.org/3/${path}?api_key=${apiKey}${params}`, 3600, 4500, 1, health);
  // The answer carries names in the script of the query, so that they can be compared with it.
  const language = isArabicText(query) ? "ar-SA" : "en-US";
  const people = await findPeople(query, {
    search: (text) => fetchTmdb("search/person", `&language=${language}&include_adult=false&query=${encodeURIComponent(text)}`),
    loadNames: (id) => fetchTmdb(`person/${id}`, "&append_to_response=translations")
  });
  const credits = people.length ? await fetchTmdb(`person/${people[0].id}/combined_credits`, "&language=en-US") : null;
  const works = credits ? selectWorks(credits, isExcludedWork) : null;
  const doc = { people, works };
  if (!health.failed) cacheLater(ctx, cache, key, new Response(JSON.stringify(doc), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${people.length ? PERSON_TTL_SEC : PERSON_NOT_FOUND_TTL_SEC}` }
  }));
  return doc;
}

const TITLE_CORRECTION_TTL_SEC = 86400;
const INCOMPLETE_SEARCH_TTL_SEC = 600; // a source did not answer: ask it again soon

// A page of a search by title. The correction of a query is saved once for all of its pages.
// Returns a function that reads one page. Within the request, nothing is asked for twice.
function openTitleSearch(searchQuery, { mediaType, catalogId, genre, apiKey, cache, ctx, workerOrigin, health }) {
  const query = searchQuery.trim(), answers = new Map();
  let correction, isLoaded = false;
  const key = new Request(`${workerOrigin}/__title-correction-v2/${mediaType}/${encodeURIComponent(query.toLowerCase())}`, { method: "GET" });
  // A failed correction leaves the search as TMDB answered it, so it does not count as a fault.
  const askTmdb = (text, tmdbPage, isOptional) => fetchTmdbJsonSafe(
    buildTmdbUrl(mediaType, catalogId, genre, text, tmdbPage, apiKey), 1800,
    isOptional ? 2500 : 4500, isOptional ? 0 : 1, isOptional ? { failed: false, budget: health.budget } : health);
  return (page) => searchTitles(query, page, {
    search: async (text, tmdbPage, { isOptional = false } = {}) => {
      const key = `${tmdbPage} ${text}`;
      if (!answers.get(key)) answers.set(key, await askTmdb(text, tmdbPage, isOptional));
      return answers.get(key);
    },
    suggest: (text) => suggestTitles(text, mediaType, health.budget),
    load: async () => {
      if (!isLoaded) correction = await (await safeCacheMatch(cache, key))?.json().catch(() => null);
      isLoaded = true;
      return correction;
    },
    save: (found) => {
      correction = found;
      isLoaded = true;
      cacheLater(ctx, cache, key, new Response(JSON.stringify(found), {
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${found.isIncomplete ? INCOMPLETE_SEARCH_TTL_SEC : TITLE_CORRECTION_TTL_SEC}` }
      }));
    }
  });
}

// The exclusions that a list item already shows; the others need its details, as in every list.
const isExcludedWork = (work) =>
  EXCLUDED_INDIAN_LANGS.has(work.original_language) || Boolean(work.origin_country?.includes("IN")) ||
  (work.media_type === "tv" && Boolean(work.genre_ids?.some((id) => EXCLUDED_TV_GENRES.has(id))));

const personPhotoUrl = (profilePath) => `https://image.tmdb.org/t/p/w342${profilePath}`;
const renderPersonCard = ({ id, name, profilePath, department, knownFor }) => ({
  id: `person:${id}`,
  type: "person",
  name,
  poster: personPhotoUrl(profilePath),
  description: [describeDepartment(department), knownFor.join("، ")].filter(Boolean).join(" • ")
});

async function servePersonMeta(personId, { apiKey, cache, ctx, workerOrigin, headers }) {
  const key = new Request(`${workerOrigin}/__person-meta-v1/${ADDON_VERSION}/${personId}`, { method: "GET" });
  const saved = await safeCacheMatch(cache, key);
  if (saved) return clientResponse(saved, false, true);
  const lastGoodKey = buildStaleKey(workerOrigin, "meta", ["person", personId]);
  const health = { failed: false };
  const details = await fetchTmdbJsonSafe(`https://api.themoviedb.org/3/person/${personId}?api_key=${apiKey}&language=en-US&append_to_response=translations`, 3600, 4500, 1, health);
  if (!details?.id || !details.name) {
    const stale = await readLastGood(cache, lastGoodKey);
    return new Response(stale ? stale.body : JSON.stringify({ meta: null }), {
      status: stale ? 200 : 503, headers: { ...headers, "Cache-Control": "no-store", "X-Nuvio-Cache": stale ? "STALE" : "MISS", "X-Nuvio-Version": ADDON_VERSION }
    });
  }
  const body = JSON.stringify({ meta: buildPersonMeta(details), cacheMaxAge: 3600, staleRevalidate: 300, staleError: 86400 });
  const cacheHeaders = { ...headers, "Cache-Control": `public, max-age=${PERSON_TTL_SEC}`, "X-Nuvio-Dynamic": "0" };
  storeGood(ctx, cache, key, lastGoodKey, body, cacheHeaders, PERSON_TTL_SEC, LAST_GOOD_FINISHED_SEC);
  return clientResponse(new Response(body, { headers: cacheHeaders }), false, false);
}

async function resolvePersonPhoto(personId, { apiKey, cache, ctx, workerOrigin }) {
  const saved = await getCachedPosterUrl(cache, workerOrigin, "person", personId, "photo");
  if (saved?.posterUrl) return saved.posterUrl;
  const person = await fetchTmdbJsonSafe(`https://api.themoviedb.org/3/person/${personId}?api_key=${apiKey}`, 3600, 4500, 1);
  if (!person?.profile_path) return null;
  const photoUrl = personPhotoUrl(person.profile_path);
  ctx?.waitUntil?.(setCachedPosterUrl(cache, workerOrigin, "person", personId, "photo", photoUrl, PERSON_TTL_SEC));
  return photoUrl;
}

// Best Picture winners and all Oscar winners. Every page needs both lists in full, to drop repeated
// films and to sort the whole catalog, so they are read once a day and kept as one document.
const OSCAR_LIST_IDS = [28, 3679];
const OSCAR_LIST_MAX_PAGES = 6; // at most 5 in December 2026; more would not fit the subrequest limit
const OSCAR_FILMS_TTL_SEC = 86400;
async function loadOscarFilms(apiKey, cache, ctx, workerOrigin, health) {
  const filmsKey = new Request(`${workerOrigin}/__oscar-films-v1`, { method: "GET" });
  const saved = await safeCacheMatch(cache, filmsKey);
  if (saved) try { return await saved.json(); } catch { warnOnce("oscar-films-json"); }

  const fetchPage = ({ listId, page }) =>
    fetchTmdbJsonSafe(`https://api.themoviedb.org/3/list/${listId}?api_key=${apiKey}&language=en-US&page=${page}`, 3600, 4500, 1, health);
  const firstPages = await Promise.all(OSCAR_LIST_IDS.map((listId) => fetchPage({ listId, page: 1 })));
  const otherPages = OSCAR_LIST_IDS.flatMap((listId, i) => {
    const pageCount = Number(firstPages[i]?.total_pages) || 1;
    if (pageCount > OSCAR_LIST_MAX_PAGES) warnOnce("oscar-list-cut");
    return Array.from({ length: Math.min(pageCount, OSCAR_LIST_MAX_PAGES) - 1 }, (_, k) => ({ listId, page: k + 2 }));
  });
  const pages = [...firstPages, ...(await mapWithConcurrencyLimit(otherPages, 6, fetchPage, health))];

  const films = new Map();
  for (const film of pages.flatMap((page) => (Array.isArray(page?.items) ? page.items : []))) {
    if (!film?.id || !film.poster_path || films.has(film.id) || EXCLUDED_INDIAN_LANGS.has(film.original_language)) continue;
    const { id, title, original_title, original_language, poster_path, release_date, vote_average, vote_count, popularity, overview } = film;
    films.set(id, { id, title, original_title, original_language, poster_path, release_date, vote_average, vote_count, popularity, overview });
  }
  const list = [...films.values()];
  if (!pages.every((page) => Array.isArray(page?.items))) fault(health, "oscar-list-data");
  else if (list.length) cacheLater(ctx, cache, filmsKey, new Response(JSON.stringify(list), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${OSCAR_FILMS_TTL_SEC}` }
  }));
  return list;
}

const OSCAR_SORTS = {
  "Popular": (a, b) => (b.popularity || 0) - (a.popularity || 0),
  "Top Rated": (a, b) => (b.vote_average || 0) - (a.vote_average || 0),
  "New Releases": (a, b) => (b.release_date || "").localeCompare(a.release_date || ""),
  "Coming Soon": (a, b) => (a.release_date || "9999-12-31").localeCompare(b.release_date || "9999-12-31")
};
async function fetchOscarCatalogItems(apiKey, sortMode, page, { cache, ctx, workerOrigin, health }) {
  const films = await loadOscarFilms(apiKey, cache, ctx, workerOrigin, health);
  const compare = OSCAR_SORTS[sortMode] || OSCAR_SORTS["Popular"];
  // The id settles ties, so that no film moves to another page between two requests.
  return films.sort((a, b) => compare(a, b) || a.id - b.id).slice((page - 1) * TMDB_PAGE_SIZE, page * TMDB_PAGE_SIZE);
}

async function getTmdbAwardsDatabase(apiKey, cache, ctx, workerOrigin, env = null, health = null) {
  const awardsCacheReq = new Request(`${workerOrigin}/__awards-cache/tmdb-awards-v1`);
  const cached = await safeCacheMatch(cache, awardsCacheReq);
  if (cached) {
    try {
      const data = await cached.json();
      return {
        oscarSet: new Set([...GUARANTEED_OSCAR_IDS, ...(data.oscarIds || [])]),
        otherAwardsSet: new Set(data.otherAwardIds || []),
        degraded: false
      };
    } catch { warnOnce("awards-cache-json"); }
  }

  // Primary source: pre-warmed awards database stored daily in EARLY_KV by scanner.mjs (1 fast KV read, 0 TMDB calls)
  if (env?.EARLY_KV) {
    try {
      const kvData = await env.EARLY_KV.get(AWARDS_KV_KEY, { type: "json" });
      if (validateAwardsDoc(kvData)) {
        recordTelemetry("awardsKvHits");
        const oscarIds = [...new Set([...GUARANTEED_OSCAR_IDS, ...kvData.oscarIds])];
        const otherAwardIds = Array.isArray(kvData.otherAwardIds) ? kvData.otherAwardIds : [];
        const cacheResp = new Response(JSON.stringify({ oscarIds, otherAwardIds }), {
          headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" }
        });
        if (ctx) cacheLater(ctx, cache, awardsCacheReq, cacheResp);
        else try { await cache.put(awardsCacheReq, cacheResp); } catch { warnOnce("cache-write"); }
        return { oscarSet: new Set(oscarIds), otherAwardsSet: new Set(otherAwardIds), degraded: false };
      }
    } catch {
      warnOnce("awards-kv-read");
    }
  }

  // Zero-subrequest fallback until scanner populates KV (prevents Cloudflare 50-subrequest limit failures)
  recordTelemetry("awardsFallback", "kv-empty-using-guaranteed");
  if (health) health.awardsDegraded = true;
  return {
    oscarSet: new Set(GUARANTEED_OSCAR_IDS),
    otherAwardsSet: new Set(),
    degraded: true
  };
}

// The published snapshot plus any newer episode that search or details already verified.
async function resolveSnapshotWithLedger(env, cache, ctx, workerOrigin, callbacks = {}) {
  const [published, ledger] = await Promise.all([
    resolveConsistentSnapshot(env, cache, ctx, callbacks),
    readEpisodeLedger(env, cache, workerOrigin)
  ]);
  return { published, ...applyEpisodeLedger(published, ledger, releaseDay()) };
}

function readPosterStateBundle(env, cache, ctx = null) {
  return readPosterStateFromSnapshot(env, cache, ctx, () => { telemetry.snapshotFallbackCount += 1; });
}

// Only from a list that Home would still show, so that the poster and Home have the same badge.
function findPrebuiltRow(prebuilt, mediaType, contentId) {
  for (const [key, rows] of Object.entries(prebuilt?.catalogs || {})) {
    const row = Array.isArray(rows) && isPrebuiltListFresh(prebuilt, key) ? rows.find((r) => r?.type === mediaType && r.id === contentId) : null;
    if (row) return row;
  }
  return null;
}

function renderPrebuiltMeta(row, workerOrigin, env, bundleDay = null, todayStr = null) {
  let effLabel = row.label, effColor = row.color, effHash = row.stateHash || { id: row.id };
  const secondaryLabel = isComingDateDue(row.secondaryLabel, todayStr) ? null : row.secondaryLabel;
  if (isComingDateDue(row.label, todayStr)) { effLabel = null; effColor = null; effHash = { id: row.id }; }
  if (bundleDay && todayStr && bundleDay !== todayStr && effLabel) {
    const rolled = deriveTimeAwareEpisodePresentation({ label: row.label, color: row.color, airDate: row.airDate || bundleDay, rangeStart: row.rangeStart, rangeEnd: row.rangeEnd, lastVerifiedEp: row.lastVerifiedEp, season: row.season, isFullSeason: row.label === "الموسم كامل" }, todayStr);
    if (rolled.expired) { effLabel = null; effColor = null; effHash = { id: row.id }; }
    else if (rolled.timeShifted && rolled.entry) { effLabel = rolled.entry.label; effColor = rolled.entry.color; effHash = rolled.entry.stateHash || effHash; }
  }
  const posterUrl = row.posterPath
    ? buildCinematicTopBanner(
        workerOrigin,
        env,
        `https://image.tmdb.org/t/p/w500${row.posterPath}`,
        effLabel,
      effColor,
      secondaryLabel,
      effHash
      )
    : null;
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    poster: posterUrl,
    background: toBackground(row.backdropPath),
    imdbRating: row.imdbRating || undefined,
    releaseInfo: row.releaseInfo || "",
    description: [effLabel, secondaryLabel, row.overview].filter(Boolean).join(" • ")
  };
}

async function buildEarlyCatalogLiveFallback(mediaType, apiKey, env, cache, workerOrigin, ctx, budget = null) {
  if (!env?.EARLY_KV?.list) return [];
  const isMovie = mediaType === "movie";
  const prefix = `${LOCK_NAMESPACE}:${isMovie ? "movie:" : "tv:"}`;
  let listRes;
  try {
    listRes = await env.EARLY_KV.list({ prefix, limit: 40 });
  } catch {
    warnOnce("early-kv-list");
    return [];
  }
  const keys = (listRes?.keys || []).map((k) => k.name).slice(0, 20);
  if (keys.length === 0) return [];

  const locks = await mapWithConcurrencyLimit(keys, 6, async (fullKey) => {
    try {
      const val = await env.EARLY_KV.get(fullKey, { type: "json" });
      if (!val || val.status !== "active") return null;
      if (isMovie && val.filterVer !== MOVIE_FILTER_VER) return null;
      if (!isMovie && val.seriesLockVer !== SERIES_LOCK_VER) return null;
      const m = isMovie
        ? fullKey.match(/:movie:(\d+)$/)
        : fullKey.match(/:tv:(\d+):s(\d+):range$/);
      if (!m) return null;
      return { tmdbId: m[1], season: m[2] || null, lock: val };
    } catch {
      return null;
    }
  });

  const validLocks = locks
    .filter(Boolean)
    .sort((a, b) => Date.parse(b.lock.updatedAt || 0) - Date.parse(a.lock.updatedAt || 0))
    .slice(0, 15);

  const awardsDb = isMovie ? await getTmdbAwardsDatabase(apiKey, cache, ctx, workerOrigin, env) : null;
  const endpointType = isMovie ? "movie" : "tv";
  const append = isMovie
    ? "release_dates,external_ids,keywords,alternative_titles,translations"
    : "external_ids,keywords,alternative_titles,translations";

  const metas = await mapWithConcurrencyLimit(validLocks, 5, async ({ tmdbId, season }) => {
    const itemHealth = { failed: false, budget };
    const details = await fetchTmdbJsonSafe(
      `https://api.themoviedb.org/3/${endpointType}/${tmdbId}?api_key=${apiKey}&language=en-US&append_to_response=${append}${season ? `,season/${season}` : ""}`,
      900, 4000, 0, itemHealth
    );
    if (!details?.id || !details.poster_path || isUnwantedWork(details, null, isMovie)) return null;
    const status = isMovie
      ? await determineMovieStatusAndAwards(details, awardsDb, env)
      : await determineSeriesStatus(details, apiKey, env, undefined, itemHealth);
    if (!status || status.pillColor !== "f43f5e") return null;
    const titleRes = await resolveGlobalEnglishOrArabicTitle(details, null, isMovie, itemHealth);
    const title = titleRes.title || (isMovie ? details.title : details.name);
    if (!title) return null;
    const contentId = details.external_ids?.imdb_id || `tmdb:${details.id}`;
    const imdbRating = details.vote_average > 0 ? details.vote_average.toFixed(1) : undefined;
    const dateStr = isMovie ? details.release_date : details.first_air_date;
    const year = dateStr ? dateStr.split("-")[0] : "";
    const posterUrl = buildCinematicTopBanner(
      workerOrigin,
      env,
      `https://image.tmdb.org/t/p/w500${details.poster_path}`,
      status.label,
      status.pillColor || status.textColor,
      status.secondaryLabel,
      status.stateHash || null
    );
    return {
      id: contentId,
      type: mediaType,
      name: title,
      poster: posterUrl,
      background: toBackground(details.backdrop_path),
      imdbRating,
      releaseInfo: year,
      description: [status.label, status.secondaryLabel, resolveArabicOrEnglishOverview(details)].filter(Boolean).join(" • ")
    };
  });

  return metas.filter(Boolean);
}


// طلب فحص لمرة واحدة عبر كاش الحافة + سقف ساعي لحماية حصة كتابة KV المجانية
const MAX_MOVIE_HINTS_PER_HOUR = 40;
let movieHintHourBucket = { hour: -1, count: 0 };

async function requestMovieCheck(env, cache, workerOrigin, details) {
  const kv = env?.EARLY_KV;
  if (!kv?.put || !Number.isSafeInteger(details.id) || !details.external_ids?.imdb_id) return;

  const currentHour = Math.floor(Date.now() / 3600000);
  if (movieHintHourBucket.hour !== currentHour) {
    movieHintHourBucket = { hour: currentHour, count: 0 };
  }
  if (movieHintHourBucket.count >= MAX_MOVIE_HINTS_PER_HOUR) return;

  const cooldownReq = cache && workerOrigin
    ? new Request(`${workerOrigin}/__movie-req-cooldown/${ADDON_VERSION}/${details.id}`)
    : null;

  try {
    if (cooldownReq && (await cache.match(cooldownReq))) return;

    const key = `${LOCK_NAMESPACE}:movie-request:${details.id}`;
    if (!(await kv.get(key))) {
      movieHintHourBucket.count++;
      await kv.put(key, "1", { expirationTtl: 6 * 3600 });
    }

    if (cooldownReq) {
      await cache.put(
        cooldownReq,
        new Response("1", { headers: { "Cache-Control": "public, max-age=21600" } })
      );
    }
  } catch {
    console.warn("[MOVIE] Check request unavailable");
  }
}

async function determineMovieStatusAndAwards(details, awardsDb, env, health = null) {
  const todayStr = releaseDay();
  const releaseYear = Number(details.release_date?.slice(0, 4)) || 2020;
  const rel = movieCalendar(details, todayStr);
  const { hasHomeRelease } = rel;

  const withinFutureLimit = !rel.isUnreleased || rel.daysSinceRelease >= -120;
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
    const lock = await getLockedEarlyStatus(env, `movie:${details.id}`, health);
    const valid = validateMovieLock(lock, details.external_ids?.imdb_id, Date.now(), rel.isUnreleased);

    if (valid) {
      return {
        label: "نسخة مبكرة",
        pillColor: "f43f5e",
        textColor: "f43f5e",
        isDynamicEarly: true,
        reason: "DIGITAL_SOURCE_MATCH",
        checkedAt: lock.updatedAt
      };
    }
  }

  if (rel.isUnreleased) {
    return {
      label: formatArabicComingDate(details.release_date),
      pillColor: "4f46e5",
      textColor: "4f46e5",
      isDynamicEarly: true,
      needsMovieCheck: isEarlyCandidate,
      reason: "FUTURE_RELEASE"
    };
  }

  if (isEarlyCandidate) {
    if (rel.hasTheatrical) {
      const next = formatArabicDayMonth(rel.upcomingHome);
      return {
        label: "سينما",
        pillColor: "ea580c",
        textColor: "ea580c",
        isDynamicEarly: true,
        needsMovieCheck: true,
        reason: "NO_CONFIRMED_SOURCE",
        ...(next ? { secondaryLabel: `قادم ${next}` } : {})
      };
    }
    return {
      label: formatArabicComingDate(rel.upcomingHome),
      pillColor: "4f46e5",
      textColor: "4f46e5",
      isDynamicEarly: true,
      needsMovieCheck: true,
      reason: "NO_CONFIRMED_SOURCE"
    };
  }

  if (isNewDigitalWindow) {
    return {
      label: "جديد",
      pillColor: "0284c7",
      textColor: "0284c7",
      reason: "NEW_HOME_RELEASE"
    };
  }

  const keywordsList = (details.keywords?.keywords || []).map((k) => k.name.toLowerCase());
  const isOscarWinner =
    (awardsDb && awardsDb.oscarSet.has(details.id)) ||
    GUARANTEED_OSCAR_IDS.has(details.id) ||
    keywordsList.some(
      (k) => k.includes("oscar winner") || k.includes("academy award winner") || k.includes("won an oscar")
    );

  if (isOscarWinner) return { label: "أوسكار", pillColor: "d97706", textColor: "d97706" };

  const isMajorAwardWinner =
    (awardsDb && awardsDb.otherAwardsSet.has(details.id)) ||
    keywordsList.some(
      (k) =>
        k.includes("palme d'or") || k.includes("cannes") || k.includes("golden globe") ||
        k.includes("bafta") || k.includes("golden lion") || k.includes("golden bear") ||
        k.includes("award winner")
    );

  if (isMajorAwardWinner) return { label: "جوائز كبرى", pillColor: "b45309", textColor: "b45309" };
  if (releaseYear < 2000) return { label: "كلاسيكي", pillColor: "7c3aed", textColor: "7c3aed" };
  if (hasHomeRelease || (details.release_date && details.release_date <= todayStr)) {
    return { label: "متوفر", pillColor: "059669", textColor: "059669" };
  }

  return {
    label: formatArabicComingDate(rel.upcomingHome || details.release_date),
    pillColor: "4f46e5",
    textColor: "4f46e5"
  };
}

function buildLiveLockedSeriesStatus(lock, details, season, seasonData, today, now) {
  if (
    !validateSeriesLock(lock, details.external_ids?.imdb_id, season, Number(now)) ||
    Number(seasonData?.season_number) !== season ||
    !Array.isArray(seasonData.episodes)
  ) {
    return null;
  }

  const maxFuture = releaseDay(Number(now) + 30 * 86400000);
  const dates = new Map(seasonData.episodes.map((e) => [Number(e.episode_number), e.air_date]));
  const numbers = [
    ...new Set(
      lock.confirmed
        .filter(
          (e) =>
            e &&
            Number.isInteger(e.episode) &&
            e.episode > 0 &&
            e.airDate === dates.get(e.episode) &&
            e.airDate > today &&
            e.airDate <= maxFuture
        )
        .map((e) => e.episode)
    )
  ].sort((a, b) => a - b);

  if (!numbers.length) return null;

  const total = getSeasonEpisodeCount(details, season);
  return {
    label: episodeLabel(numbers, total === dates.size ? total : 0),
    pillColor: "f43f5e",
    textColor: "f43f5e",
    isDynamicEarly: true,
    season,
    earlyEpisodes: numbers,
    checkedAt: lock.updatedAt
  };
}

function markEarlyVideos(videos, status, options = {}) {
  return applyEarlyEpisodeMarks(videos, status, options);
}

// A season that TMDB returned inside the details document (append_to_response=season/N).
function readAppendedSeason(details, seasonNumber) {
  const season = details?.[`season/${seasonNumber}`];
  return Array.isArray(season?.episodes) ? season : null;
}
// Cinemeta numbers some series differently from TMDB. Until it is asked, show no number at all.
function withoutEpisodeNumber(status) {
  const kind = String(status?.label || "").match(/^(?:اليوم|جديد)(?= )|^موسم جديد/)?.[0];
  if (!kind) return status;
  const { label, pillColor, textColor, isDynamicEarly } = status;
  return { label: kind === "اليوم" ? kind : "جديد", pillColor, textColor, isDynamicEarly };
}
async function determineSeriesStatus(...args) {
  const [details, , env] = args;
  let liveStatus = await computeRawSeriesStatus(...args);
  const isPartial = Boolean(args[4]?.failed || args[4]?.deferred);
  if (!details?.id || !env?.EARLY_KV) return args[4]?.numberingUnknown ? withoutEpisodeNumber(liveStatus) : liveStatus;
  const posterStateDoc = args[5] ?? await readPosterStateBundle(env, typeof caches !== "undefined" ? caches.default : null, null);
  const seasonData = args[3]?.get?.(liveStatus?.season) || null;
  const central = posterStateDoc?.entries?.[String(details.id)] || null;
  const options = { todayStr: releaseDay(new Date()), sourceFailed: isPartial, dataCompleteness: isPartial ? "partial_no_season" : "complete", seasonData };
  if (args[4]?.numberingUnknown) {
    const published = applyUnifiedPosterStateToLive(null, central, details, options);
    if (published?.label) return published;
    liveStatus = withoutEpisodeNumber(liveStatus);
  }
  const resolved = applyUnifiedPosterStateToLive(liveStatus, central, details, options);
  if (resolved?.unifiedDecision?.startsWith("preserved_")) telemetry.posterRegressionsBlocked += 1;
  return resolved;
}

async function computeRawSeriesStatus(details, apiKey, env, seasonSnapshot, health = null) {
  const now = new Date();
  const todayStr = releaseDay(now);
  let cinemetaVideos = seasonSnapshot?.get?.(CINEMETA_SNAPSHOT_KEY) || null;
  if (!cinemetaVideos && shouldFetchCinemetaForSeriesBadge(details)) {
    if (canAfford(health)) {
      health?.budget?.spend();
      cinemetaVideos = await fetchCinemetaSeriesVideos(details.external_ids.imdb_id, 900);
    } else health.deferred = health.numberingUnknown = true;
  }
  if (cinemetaVideos) {
    const overlay = buildCinemetaSeriesOverlay(details, cinemetaVideos, todayStr);
    if (overlay) {
      details = overlay.details;
      seasonSnapshot = overlay.seasonSnapshot;
    }
  }
  const maxLeakCheckDate = releaseDay(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const firstAirStr = details.first_air_date || "";
  const lastAirStr = details.last_air_date || "";
  const lastAir = lastAirStr ? new Date(lastAirStr + "T00:00:00Z") : null;
  const lastEp = details.last_episode_to_air;
  const nextEp = details.next_episode_to_air;

  const activeSeason = Math.max(1, Number(nextEp?.season_number || lastEp?.season_number || 1));

  if (details.status === "Ended" && (!lastAir || (now - lastAir) / 86400000 > 14)) {
    return { label: "منتهي", pillColor: "059669", textColor: "059669" };
  }
  if (details.status === "Canceled" && (!lastAir || (now - lastAir) / 86400000 > 14)) {
    return { label: "ملغى", pillColor: "dc2626", textColor: "dc2626" };
  }

  const isUnscheduledOrDistantPremiere =
    details.status === "Planned" ||
    details.status === "Pilot" ||
    (!lastEp && (!nextEp || !nextEp.air_date)) ||
    !firstAirStr ||
    firstAirStr > maxLeakCheckDate ||
    (nextEp && (!nextEp.air_date || nextEp.air_date > maxLeakCheckDate) && !lastEp);

  const lockedSeasonEarly = !isUnscheduledOrDistantPremiere
    ? await getSeasonEarlyLockDirect(env, details.id, activeSeason, health)
    : null;

  const validLockedSeasonEarly =
    lockedSeasonEarly?.status === "active" && lockedSeasonEarly?.seriesLockVer === SERIES_LOCK_VER
      ? lockedSeasonEarly
      : null;

  const needsSeasonData =
    Boolean(validLockedSeasonEarly) ||
    Boolean(nextEp) ||
    (lastAir && (now - lastAir) / (1000 * 60 * 60 * 24) <= 14);

  let activeSeasonData = seasonSnapshot?.get(activeSeason) || readAppendedSeason(details, activeSeason);
  if (needsSeasonData && health) health.season = activeSeason;
  if (!activeSeasonData && needsSeasonData && !canAfford(health)) health.deferred = true;
  else if (!activeSeasonData && needsSeasonData && details?.id && apiKey) {
    activeSeasonData = await fetchTmdbJsonSafe(
      `https://api.themoviedb.org/3/tv/${details.id}/season/${activeSeason}?api_key=${apiKey}&language=en-US`,
      900, 3000, 1, health
    );
  }

  if (needsSeasonData && !health?.deferred && !Array.isArray(activeSeasonData?.episodes)) fault(health,"active-season-data");
  const trueOfficialAiredEp = getTrueOfficialAiredEpisodeFromSeason(details, activeSeason, todayStr, activeSeasonData);

  if (validLockedSeasonEarly && details.status !== "Ended" && details.status !== "Canceled") {
    const live = buildLiveLockedSeriesStatus(validLockedSeasonEarly, details, activeSeason, activeSeasonData, todayStr, now);
    if (live) return live;
  }

  if (isUnscheduledOrDistantPremiere || !firstAirStr || firstAirStr > todayStr) {
    return { label: formatArabicComingDate(firstAirStr), pillColor: "4f46e5", textColor: "4f46e5", isDynamicEarly: true };
  }

  const todayBatch = getBatchInfoFromSeason(activeSeasonData, todayStr, getExpectedSeasonEpisodeCount(details, activeSeason));
  if (
    (nextEp && nextEp.air_date === todayStr) ||
    (lastEp && lastEp.air_date === todayStr) ||
    (todayBatch && todayBatch.sameDayEps.length > 0)
  ) {
    const { todayAnchorEp, minFloorEp } = resolveTodayAnchorAndFloor(details, activeSeasonData, activeSeason, todayStr);
    const bToday = buildValidatedSeriesBadge({ prefix: "اليوم", batchInfo: todayBatch, anchorEpNum: todayAnchorEp, minFloorEp, allowExceedAnchor: true, conflictFallbackLabel: "اليوم", color: "0284c7", isDynamic: true, fullSeasonLabel: "الموسم كامل", season: activeSeason, airDate: todayStr });
    return { label: bToday.label, pillColor: bToday.color, textColor: bToday.color, isDynamicEarly: true, season: activeSeason, airDate: todayStr, lastVerifiedEp: bToday.lastVerifiedEp, rangeStart: bToday.rangeStart, rangeEnd: bToday.rangeEnd, batchDecision: bToday.batchDecision };
  }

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
      activeSeasonData?.episodes
    ) {
      const latestEpObj = activeSeasonData.episodes.find((e) => Number(e?.episode_number) === effectiveLastEpNum);
      if (latestEpObj?.air_date) effectiveAirStr = latestEpObj.air_date;
    }

    const effectiveLastAir = effectiveAirStr ? new Date(effectiveAirStr + "T00:00:00Z") : lastAir;
    const daysSinceLastAir = effectiveLastAir ? (now - effectiveLastAir) / (1000 * 60 * 60 * 24) : 999;

    if (daysSinceLastAir <= 14 && effectiveAirStr) {
      const batchInfo = getBatchInfoFromSeason(activeSeasonData, effectiveAirStr, getExpectedSeasonEpisodeCount(details, epSeason));
      const isSeasonCompletedNow =
        details.status === "Ended" ||
        details.status === "Canceled" ||
        Boolean(batchInfo?.isFullSeasonSingleDrop) ||
        Boolean(batchInfo?.reachesSeasonEnd && !nextEp);

      const newBadgeWindowDays = isSeasonCompletedNow ? 4 : 7;

      if (batchInfo && batchInfo.isFullSeasonSingleDrop) {
        if (daysSinceLastAir <= 4) {
          return {
            label: epSeason > 1 ? `موسم جديد ${epSeason}` : "موسم جديد 1",
            pillColor: "7c3aed",
            textColor: "7c3aed",
            isDynamicEarly: true
          };
        }
      } else {
        const isNewSeasonPremiere = epSeason > 1 && effectiveLastEpNum === 1;
        if (isNewSeasonPremiere && daysSinceLastAir <= 14) {
          return { label: `موسم جديد ${epSeason}`, pillColor: "7c3aed", textColor: "7c3aed", isDynamicEarly: true };
        }
        if (daysSinceLastAir <= newBadgeWindowDays) {
        const bNew = buildValidatedSeriesBadge({ prefix: "جديد", batchInfo, anchorEpNum: effectiveLastEpNum, allowExceedAnchor: false, color: "ea580c", isDynamic: true, season: epSeason, airDate: effectiveAirStr });
        return { label: bNew.label, pillColor: bNew.color, textColor: bNew.color, isDynamicEarly: true, season: epSeason, airDate: effectiveAirStr, lastVerifiedEp: bNew.lastVerifiedEp, rangeStart: bNew.rangeStart, rangeEnd: bNew.rangeEnd, batchDecision: bNew.batchDecision };
        }
      }
    }
  }

  if (nextEp && nextEp.air_date && nextEp.air_date > todayStr) {
    const nextDayMonth = formatArabicDayMonth(nextEp.air_date);
    if (nextEp.episode_number === 1 && nextEp.season_number > 1 && nextDayMonth) {
      return { label: `موسم ${nextEp.season_number} قريباً ${nextDayMonth}`, pillColor: "4f46e5", textColor: "4f46e5", isDynamicEarly: true };
    }
    if (nextDayMonth) {
      return {
        label: "مستمر",
        pillColor: "ad1681",
        textColor: "ad1681",
        secondaryLabel: `قادم ${nextDayMonth}`,
        isDynamicEarly: true
      };
    }
  }

  if (details.status === "Ended") return { label: "منتهي", pillColor: "059669", textColor: "059669" };
  if (details.status === "Canceled") return { label: "ملغى", pillColor: "dc2626", textColor: "dc2626" };

  return { label: "مستمر", pillColor: "ad1681", textColor: "ad1681" };
}

function getDynamicGenreAndLangParams(mediaType, genreName, excludeSoap = false) {
  const isMovie = mediaType === "movie";
  const g = (genreName || "All").trim();

  let genreParam = "";
  let langParam = `&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}`;
  const tvBaseExcludes = excludeSoap ? "10763,10764,10766,10767" : "10763,10764,10767";
  const tvExcludeParam = isMovie ? "" : `&without_genres=${tvBaseExcludes}`;

  if (g === "All" || !g) return `${genreParam}${langParam}${tvExcludeParam}`;
  if (g === "Anime") return `&with_genres=16&with_original_language=ja${tvExcludeParam}`;
  if (g === "Animation") return `&with_genres=16&without_original_language=ja|${EXCLUDED_INDIAN_LANGS_PARAM}${tvExcludeParam}`;
  if (g === "Korean") return `&with_original_language=ko${tvExcludeParam}`;
  if (g === "Arabic") return `&with_original_language=ar${tvExcludeParam}`;
  if (g === "Asian") {
    const asianWithoutGenres = isMovie ? "&without_genres=16" : `&without_genres=16,${tvBaseExcludes}`;
    return `&with_original_language=ja|zh|cn|th|tl|vi|id${asianWithoutGenres}`;
  }

  const movieGenreIds = {
    Action: "28", Adventure: "12", Comedy: "35", Crime: "80", Documentary: "99",
    Drama: "18", Family: "10751", Fantasy: "14", History: "36", Horror: "27",
    Mystery: "9648", Romance: "10749", "Sci-Fi": "878", Thriller: "53", War: "10752", Western: "37"
  };

  const tvGenreIds = {
    Action: "10759", Adventure: "10759", Comedy: "35", Crime: "80", Documentary: "99",
    Drama: "18", Family: "10751", Fantasy: "10765", History: "36", Horror: "9648|10765",
    Mystery: "9648", Romance: "10749", "Sci-Fi": "10765", Thriller: "80|9648", War: "10768", Western: "37"
  };

  const map = isMovie ? movieGenreIds : tvGenreIds;
  if (map[g]) genreParam = `&with_genres=${map[g]}`;

  return `${genreParam}${langParam}${tvExcludeParam}`;
}

function getSortAndDateParams(isMovie, mode, today, tomorrow, nextYear, past45Days, next14Days) {
  let sortBy = "popularity.desc";
  let dateAndVoteFilters = "";

  if (mode === "New Releases") {
    sortBy = isMovie ? "primary_release_date.desc" : "first_air_date.desc";
    dateAndVoteFilters = isMovie
      ? `&primary_release_date.lte=${today}&vote_count.gte=6`
      : `&first_air_date.lte=${today}&vote_count.gte=2`;
  } else if (mode === "Today") {
    sortBy = "popularity.desc";
    dateAndVoteFilters = `&air_date.gte=${today}&air_date.lte=${today}`;
  } else if (mode === "Now Playing" || mode === "Airing Now") {
    sortBy = "popularity.desc";
    dateAndVoteFilters = isMovie
      ? `&with_release_type=2|3&release_date.gte=${past45Days}&release_date.lte=${today}`
      : `&air_date.gte=${today}&air_date.lte=${next14Days}`;
  } else if (mode === "Top Rated") {
    sortBy = "vote_average.desc";
    dateAndVoteFilters = isMovie
      ? `&primary_release_date.lte=${today}&vote_count.gte=250`
      : `&first_air_date.lte=${today}&vote_count.gte=150`;
  } else if (mode === "Coming Soon") {
    sortBy = isMovie ? "primary_release_date.asc" : "first_air_date.asc";
    dateAndVoteFilters = isMovie
      ? `&primary_release_date.gte=${tomorrow}&primary_release_date.lte=${nextYear}&popularity.gte=5`
      : `&first_air_date.gte=${tomorrow}&first_air_date.lte=${nextYear}&popularity.gte=3`;
  } else {
    sortBy = "popularity.desc";
    dateAndVoteFilters = isMovie ? `&primary_release_date.lte=${today}` : `&first_air_date.lte=${today}`;
  }

  return { sortBy, dateAndVoteFilters };
}

function buildTmdbUrl(mediaType, catalogId, extraFilter, searchQuery, page, apiKey) {
  const isMovie = mediaType === "movie";
  const endpoint = isMovie ? "movie" : "tv";
  const p = `&page=${page}&language=en-US`;

  if (catalogId.endsWith("-search") && searchQuery) {
    return `https://api.themoviedb.org/3/search/${endpoint}?api_key=${apiKey}&query=${encodeURIComponent(searchQuery.trim())}${p}`;
  }

  const now = new Date();
  const today = releaseDay(now);
  if (catalogId === RAMADAN_CATALOG_ID) return ramadanListUrl(today, apiKey, page);
  const tomorrow = releaseDay(now.getTime() + 24 * 60 * 60 * 1000);
  const nextYear = releaseDay(now.getTime() + 365 * 24 * 60 * 60 * 1000);
  const past45Days = releaseDay(now.getTime() - 45 * 24 * 60 * 60 * 1000);
  const next14Days = releaseDay(now.getTime() + 14 * 24 * 60 * 60 * 1000);

  if (catalogId === "mov-pixar" || catalogId === "mov-disney-anim") {
    const companyFilter = catalogId === "mov-pixar"
      ? "with_companies=3"
      : "with_companies=6125|171656|3166|5391|3475|13021|2&with_genres=16&without_genres=878";
    const sortMode = extraFilter || "Popular";
    const { sortBy, dateAndVoteFilters } = getSortAndDateParams(
      true, sortMode, today, tomorrow, nextYear, past45Days, next14Days
    );
    return `https://api.themoviedb.org/3/discover/movie?api_key=${apiKey}&${companyFilter}&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&sort_by=${sortBy}${dateAndVoteFilters}${p}`;
  }

  if (catalogId.endsWith("-trending")) {
    const selectedGenre = extraFilter || "All";
    if (selectedGenre === "All") {
      return `https://api.themoviedb.org/3/trending/${endpoint}/week?api_key=${apiKey}${p}`;
    }
    const dynamicParams = getDynamicGenreAndLangParams(mediaType, selectedGenre);
    const recentWindow = releaseDay(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    const trendDateFilter = isMovie
      ? `&primary_release_date.gte=${recentWindow}&primary_release_date.lte=${today}`
      : `&air_date.gte=${recentWindow}&air_date.lte=${today}`;
    return `https://api.themoviedb.org/3/discover/${endpoint}?api_key=${apiKey}&sort_by=popularity.desc${trendDateFilter}${dynamicParams}${p}`;
  }

  let sectionMode = "Popular";
  if (catalogId.endsWith("-new")) sectionMode = "New Releases";
  else if (catalogId.endsWith("-today")) sectionMode = "Today";
  else if (catalogId.endsWith("-now")) sectionMode = isMovie ? "Now Playing" : "Airing Now";
  else if (catalogId.endsWith("-top")) sectionMode = "Top Rated";
  else if (catalogId.endsWith("-soon")) sectionMode = "Coming Soon";

  const { sortBy, dateAndVoteFilters } = getSortAndDateParams(
    isMovie, sectionMode, today, tomorrow, nextYear, past45Days, next14Days
  );
  const dynamicParams = getDynamicGenreAndLangParams(mediaType, extraFilter || "All", sectionMode === "Today");

  return `https://api.themoviedb.org/3/discover/${endpoint}?api_key=${apiKey}&sort_by=${sortBy}${dateAndVoteFilters}${dynamicParams}${p}`;
}

// Best-effort per-isolate rate limiter; for global enforcement use Cloudflare WAF/rate limits.
const rateBuckets = new Map();
function rateLimited(request, path, env) {
  if (!/^\/(?:catalog|meta|poster|art[123]|p11|photo4)(?:\/|$)/.test(path)) return false;
  const ip = request.headers.get("CF-Connecting-IP");
  const limit = Number(env.RATE_LIMIT_PER_MINUTE ?? DEFAULT_RATE_LIMIT_PER_MINUTE);
  if (!ip || !Number.isFinite(limit) || limit <= 0) return false;
  const minute = Math.floor(Date.now()/60000);
  const key = ip.slice(0,64);
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.minute !== minute) {
    if (rateBuckets.size >= 2048) {
      for (const [k,v] of rateBuckets) if (v.minute !== minute) rateBuckets.delete(k);
      if (rateBuckets.size >= 2048 && !rateBuckets.has(key)) rateBuckets.delete(rateBuckets.keys().next().value);
    }
    bucket = {minute,count:0}; rateBuckets.set(key,bucket);
  }
  return ++bucket.count > Math.min(10000,Math.max(1,Math.floor(limit)));
}
function makeRequestId() {
  try {
    if (typeof crypto?.randomUUID === "function") return crypto.randomUUID().slice(0, 8);
  } catch {}
  return Math.random().toString(36).slice(2, 10);
}

export default {
  async scheduled(event, env, ctx) {
    const job = Promise.all([
      handleScheduledCron(event, env),
      translateQueuedStories(env)
        .then(({ translated, unusable }) => { if (translated || unusable) console.log(`[STORIES] translated=${translated}, unusable=${unusable}`); })
        .catch((error) => console.warn(`[STORIES] stopped: ${safeErrorText(error)}`))
    ]);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(job);
    else await job;
  },
  async fetch(request, env, ctx) {
    const requestId = makeRequestId();
    try {
      const resp = await handleRequest(request, env, ctx);
      const outHeaders = new Headers(resp.headers);
      outHeaders.set("X-Request-Id", requestId);
      return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: outHeaders });
    } catch (err) {
      let safePath = "/";
      try { safePath = hideSearchText(new URL(request.url).pathname).slice(0, 120); } catch {}
      console.error(JSON.stringify({
        level: "error",
        event: "request-failed",
        requestId,
        method: request?.method || "UNKNOWN",
        path: safePath,
        error: err?.name || "UNKNOWN",
        message: safeErrorText(err)
      }));
      return new Response(
        JSON.stringify({ error: "Temporary service error", requestId }),
        {
          status: 503,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
            "Retry-After": "30",
            "X-Request-Id": requestId
          }
        }
      );
    }
  }
};

export async function handleRequest(request, env, ctx) {
    if (request.method === "OPTIONS") return nuvioOriginal.fetch(request, env, ctx);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD, OPTIONS", "Access-Control-Allow-Origin": "*" }
      });
    }
    const u = new URL(request.url);
    const version = /^\/v\d+(?:\.\d+){1,3}(?=\/|$)/i;
    u.pathname = u.pathname.replace(version, "") || "/";
    const { forced, mode } = kRoute(u, request, env);
    if (forced) u.pathname = u.pathname.slice(5).replace(version, "") || "/";
    const path = u.pathname;
    if (rateLimited(request, path, env)) {
      return new Response("Too many requests", {
        status: 429,
        headers: { "Retry-After": "60", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }
      });
    }
    // Early HEAD handling: avoid triggering expensive TMDB or JPEG compositing pipelines
    if (request.method === "HEAD") {
      if (/^\/(?:catalog|meta|poster)(?:\/|$)/.test(path)) {
        return new Response(null, {
          status: 405,
          headers: { Allow: "GET, OPTIONS", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }
        });
      }
      if (path === "/" || path === "/manifest.json") {
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-cache",
            "Access-Control-Allow-Origin": "*",
            "X-Nuvio-Version": ADDON_VERSION
          }
        });
      }
      if (path.startsWith("/p11/") || path.startsWith("/photo4/") || KART.test(path)) {
        const ctype = (KART.test(path) && mode === "svg") ? "image/svg+xml; charset=utf-8" : "image/jpeg";
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": ctype,
            "Cache-Control": "public, max-age=604800",
            "Access-Control-Allow-Origin": "*",
            "X-Nuvio-Version": ADDON_VERSION,
            "X-Nuvio-Format": mode
          }
        });
      }
    }
    // Honor Save-Data only when no explicit fixed size is configured.
    const posterEnv = env.IPAD_SIZE == null && request.headers.get("Save-Data") === "on" ? {...env,IPAD_SIZE:"185"} : env;
    if(path==="/poster-check")return kCheck(u,mode,posterEnv);
    if(path.startsWith("/p11/")||path.startsWith("/photo4/"))return kPhoto(u,posterEnv,ctx);
    if(KART.test(path)&&mode!=="svg"){
      // An old catalog can still point at .svg. Serve image bytes in one
      // request so a client need not follow a redirect from an SVG URL.
      const target=new URL(kURL(u.href,mode,u.origin,posterEnv));
      if(target.pathname.startsWith("/p11/")){
        const photo=await kPhoto(target,posterEnv,ctx);
        const headers=new Headers(photo.headers);
        headers.set("Cache-Control","private, no-store");
        headers.set("Vary","User-Agent, Save-Data");
        return new Response(photo.body,{status:photo.status,headers});
      }
      if(target.hostname==="image.tmdb.org")return new Response(null,{status:302,headers:{
        Location:target.href,"Cache-Control":"private, no-store","Vary":"User-Agent, Save-Data","Access-Control-Allow-Origin":"*"
      }});
    }
    const input=forced?new Request(u.href,{method:request.method,headers:request.headers}):request;
    const result=await nuvioOriginal.fetch(input,env,ctx);
    if (/^\/poster(?:\/|$)/.test(path) && result.status === 302) {
      return serveLivePoster(request, result.headers.get("Location"), {
        mode, env: posterEnv, ctx, origin: getRuntimeConfig(env, u.origin).workerOrigin, isDegraded: result.headers.has("X-Nuvio-Degraded")
      });
    }
    const media=/^\/(?:catalog|meta|poster)(?:\/|$)/.test(path);
    if(!media&&!KART.test(path))return result;
    const headers=new Headers(result.headers);
    headers.append("Vary","User-Agent, Save-Data");
    headers.set("X-Nuvio-Format",mode);
    let body=result.body;
    if(media)headers.set("Cache-Control","private, no-store");
    if(media&&mode!=="svg"){
      if(headers.has("Location"))headers.set("Location",kURL(headers.get("Location"),mode,getRuntimeConfig(env,u.origin).workerOrigin,posterEnv));
      else if(result.ok&&headers.get("Content-Type")?.includes("application/json")){
        const doc=await result.json();
        const convert=item=>{if(item&&item.poster)item.poster=kURL(item.poster,mode,getRuntimeConfig(env,u.origin).workerOrigin,posterEnv);};
        if(Array.isArray(doc.metas))doc.metas.forEach(convert);
        convert(doc.meta);if(doc.meta&&mode==="jpeg")adaptMetaForMobile(doc.meta);body=JSON.stringify(doc);
      }
    }
    if(KART.test(path) && result.ok && headers.get("Content-Type")?.startsWith("image/svg+xml")) headers.set("Cache-Control","private, max-age=86400");
    if(typeof body==="string"){headers.delete("Content-Length");headers.delete("ETag");}
    return new Response(body,{status:result.status,statusText:result.statusText,headers});
}

