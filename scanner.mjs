import { pathToFileURL } from "node:url";

/**
 * Nuvio Ultimate Cinematic Pro — External Scanner v9.4.2
 * Double-Confirmation Hysteresis (2 hits to activate / 3 misses to purge)
 * Early-Only Movies (Strict 2-Stream + Year) + Smart Cooldown Schedule + Rotating Discovery (strict-v12 / seq-v13)
 */

const SCANNER_VERSION = "9.4.2";
const LOCK_NAMESPACE = "v-lock-kv-v1";
const MOVIE_FILTER_VER = "strict-v12";
const SERIES_LOCK_VER = "seq-v13";
// Worker 9.4.2 uses official home-release dates; no digital-release locks needed.

const CONFIRM_HITS_REQUIRED = 2;
const MISS_STREAK_TO_PURGE = 3;
const PENDING_LOCK_TTL_SEC = 3 * 3600;

const MOVIE_WINDOW = 180;
const MOVIE_EARLY_TTL_SEC = 72 * 3600;
const MOVIE_EARLY_REFRESH_MS = 24 * 3600 * 1000;


const SERIES_LOCK_TTL_SEC = 12 * 3600;
const SERIES_LOCK_REFRESH_MS = 6 * 3600 * 1000;

const CONCURRENCY = 2;
const AIO_MIN_GAP_MS = 500;
const MAX_AIO_RETRIES = 2;
const STREAM_TIMEOUT_MS = 25000;
const TMDB_TIMEOUT_MS = 10000;
const MAX_FUTURE_DAYS_MOVIE = 120;
const MAX_FUTURE_DAYS_SERIES = 30;
const MAX_EP_PROBES_PER_SERIES = 10;
const MAX_PRIORITY_HINTS_PER_RUN = 20;
const SCHEDULE_KEY = `${LOCK_NAMESPACE}:scanner:schedule-v1`;
const SCHEDULE_MAX_ITEMS = 2000;
const SCHEDULE_RETENTION_MS = 7 * 86400000;
const MAX_BACKLOG_PER_TYPE = 20;
const HALF_HOUR_MS = 30 * 60000;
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

const EXCLUDED_INDIAN_LANGS = new Set(["hi", "ta", "ml", "te", "kn", "mr", "bn", "pa", "gu", "or", "as"]);
const EXCLUDED_TV_GENRES = new Set([10763, 10764, 10767]);

// توحيد التقويم اليومي على توقيت الرياض (UTC+3) بين الفاحص والـ Worker
function releaseDay(time = Date.now()) {
  return new Date(Number(time) + 3 * 3600000).toISOString().slice(0, 10);
}

function episodeLabel(numbers, total) {
  const eps = [...new Set(numbers)].sort((a, b) => a - b);
  if (!eps.length) return "";
  if (eps.length === total && total > 1 && eps.every((n, i) => n === i + 1)) {
    return "الموسم كامل مبكراً";
  }
  if (eps.every((n, i) => n === eps[0] + i)) {
    return eps.length === 1 ? `حلقة ${eps[0]} مبكرة` : `حلقات ${eps[0]}-${eps.at(-1)} مبكرة`;
  }
  return eps.length === 2 ? `ح${eps[0]} و ح${eps[1]} مبكرة` : `${eps.length} حلقات مبكرة`;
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

function waitForAioSlot() {
  const task = aioPacerChain.then(async () => {
    const now = Date.now();
    const cooldownWait = Math.max(0, aioCooldownUntilMs - now);
    if (cooldownWait > 0) {
      await new Promise((r) => setTimeout(r, cooldownWait));
    }
    await new Promise((r) => setTimeout(r, AIO_MIN_GAP_MS));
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

async function kvGetJson(fullKey, strict = false) {
  try {
    const res = await fetch(`${kvBaseUrl()}/values/${encodeURIComponent(fullKey)}`, {
      headers: { Authorization: `Bearer ${ENV.CF_API_TOKEN}` },
      signal: AbortSignal.timeout(10000)
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`KV GET ${res.status}`);
    return await res.json();
  } catch (err) {
    if (strict) throw err;
    return null;
  }
}

async function kvPutJson(fullKey, valueObj, expirationTtlSec = null) {
  const url = new URL(`${kvBaseUrl()}/values/${encodeURIComponent(fullKey)}`);
  if (expirationTtlSec && Number.isFinite(expirationTtlSec) && expirationTtlSec >= 60) {
    url.searchParams.set("expiration_ttl", String(Math.round(expirationTtlSec)));
  }
  const res = await fetch(url.toString(), {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${ENV.CF_API_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(valueObj),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) {
    stats.processingErrors++;
    console.warn(`[KV PUT WARN] ${fullKey}: ${res.status}`);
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

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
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
    if (attempt > 0) stats.aioRetries++;
    await waitForAioSlot();
    stats.aioRequests++;

    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(STREAM_TIMEOUT_MS),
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

// تقويم الأفلام — مطابق تماماً لملف worker.js
function movieCalendar(details, today) {
  const age = (day) => (day ? (Date.parse(today) - Date.parse(day)) / 86400000 : Infinity);
  let earliestHomeDate = null;
  let upcomingHome = null;
  let hasTheatrical = false;

  for (const country of details.release_dates?.results || []) {
    for (const rel of country.release_dates || []) {
      const day = rel?.release_date?.slice(0, 10);
      if (!day || !Number.isFinite(Date.parse(day))) continue;
      if (day <= today && [2, 3].includes(rel.type)) hasTheatrical = true;
      if (![4, 5, 6].includes(rel.type)) continue;
      if (day <= today) {
        if (!earliestHomeDate || day < earliestHomeDate) earliestHomeDate = day;
      } else if (!upcomingHome || day < upcomingHome) {
        upcomingHome = day;
      }
    }
  }

  const daysSinceRelease = age(details.release_date);
  const daysSinceHome = earliestHomeDate ? age(earliestHomeDate) : null;
  const isUnreleased = daysSinceRelease < 0 && !earliestHomeDate && !hasTheatrical;

  return {
    hasHomeRelease: Boolean(earliestHomeDate),
    hasTheatrical,
    earliestHomeDate,
    upcomingHome,
    daysSinceRelease,
    daysSinceHome,
    isUnreleased
  };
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
    stats.moviesDeferred++;
    return;
  }

  if (EXCLUDED_INDIAN_LANGS.has(details.original_language)) {
    forgetSchedule("movie",idStr);
    if (existing) {
      if (await kvDelete(fullKey)) stats.purgedStaleLocks++;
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
    stats.moviesDeferred++;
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
      stats.moviesDeferred++;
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
          if (await kvDelete(fullKey)) stats.purgedStaleLocks++;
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
      console.log(`[PENDING MOVIE (${nextHits}/${CONFIRM_HITS_REQUIRED})] ${details.title} (${imdbId}) => ${label} | ${result.sampleName}`);
    } else {
      stats.moviesLockedEarly++;
      console.log(`[LOCKED MOVIE] ${details.title} (${imdbId}) => ${label} | ${result.sampleName}`);
    }
  }
}

async function processSeries(tvId, existingLockMap, lockedSeriesKeysByTvId, now, todayStr, discovered = true) {
  const details = await fetchJsonSafe(
    `https://api.themoviedb.org/3/tv/${tvId}?api_key=${ENV.TMDB_API_KEY}&language=en-US&append_to_response=external_ids,alternative_titles,translations`
  );
  if (!details || !details.id || String(details.id) !== String(tvId)) {
    stats.seriesDeferred++;
    return;
  }

  const lastEp = details.last_episode_to_air;
  const nextEp = details.next_episode_to_air;
  const activeSeason = Math.max(1, Number(nextEp?.season_number || lastEp?.season_number || 1));
  const fullKey = `${LOCK_NAMESPACE}:tv:${tvId}:s${activeSeason}:range`;
  const existingLock = existingLockMap.get(fullKey) || null;

  const priorSeasonKeys = (lockedSeriesKeysByTvId.get(String(tvId)) || []).filter((k) => k !== fullKey);
  for (const staleKey of priorSeasonKeys) {
    if (await kvDelete(staleKey)) stats.purgedLegacyLocks++;
  }

  if (
    EXCLUDED_INDIAN_LANGS.has(details.original_language) ||
    details.status === "Ended" ||
    details.status === "Canceled" ||
    details.status === "Planned" ||
    details.status === "Pilot"
  ) {
    forgetSchedule("series",tvId);
    if (existingLock) {
      if (await kvDelete(fullKey)) stats.purgedStaleLocks++;
      else stats.processingErrors++;
    }
    return;
  }

  const imdbId = details.external_ids?.imdb_id;
  if (!imdbId) {
    stats.seriesSkippedMetadata++;
    if (existingLock && existingLock.seriesLockVer !== SERIES_LOCK_VER) {
      if (await kvDelete(fullKey)) stats.purgedLegacyLocks++;
    }
    return;
  }

  const seasonData = await fetchJsonSafe(
    `https://api.themoviedb.org/3/tv/${tvId}/season/${activeSeason}?api_key=${ENV.TMDB_API_KEY}&language=en-US`
  );
  if (!seasonData || !Array.isArray(seasonData.episodes) || seasonData.episodes.length === 0) {
    stats.seriesSkippedMetadata++;
    return;
  }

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
      if (await kvDelete(fullKey)) stats.purgedStaleLocks++;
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
      stats.seriesDeferred++;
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
      console.log(`[CHECK] ${imdbId} S${activeSeason}E${n} MATCH | ${sampleName}`);
    } else {
      if (reasons.INVALID_ROW || response.streams.some(row => TRANSIENT_STREAM_ERROR_REGEX.test(extractStreamText(row)))) {
        stats.seriesDeferred++;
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
          if (await kvDelete(fullKey)) stats.purgedStaleLocks++;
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
      console.log(`[PENDING SERIES (${nextHits}/${CONFIRM_HITS_REQUIRED})] ${details.name} S${activeSeason} (${imdbId}) => ${label} | ${firstSample}`);
    } else {
      stats.seriesLockedEarly++;
      console.log(`[LOCKED SERIES] ${details.name} S${activeSeason} (${imdbId}) => ${label} | ${firstSample}`);
    }
  }
}

// -------------------- Entry Point --------------------

async function main() {
  assertEnv();
  const startMs = Date.now();
  const now = new Date();
  const todayStr = releaseDay(now);

  console.log(`=== Nuvio Scanner v${SCANNER_VERSION} (Hysteresis 2/3 | strict-v12 / seq-v13) ===`);

  const manifestCheck = await fetchJsonSafe(`${AIO_BASE_URL}/manifest.json`, 15000, 1);
  if (!manifestCheck?.id) {
    console.error("[FATAL] AIOStreams Stable manifest unreachable. Aborting to protect existing KV locks.");
    stats.finishedAt = new Date().toISOString();
    stats.durationSec = Math.round((Date.now() - startMs) / 1000);
    await kvPutJson(`${LOCK_NAMESPACE}:scanner:heartbeat`, {
      ...stats,
      healthy: false,
      error: "AIO_MANIFEST_UNREACHABLE"
    });
    process.exit(1);
  }

  const allKeys = await kvListKeys(`${LOCK_NAMESPACE}:`);
  const lockKeys = allKeys.filter(
    (k) =>
      k !== `${LOCK_NAMESPACE}:scanner:heartbeat` &&
      k !== `${LOCK_NAMESPACE}:scanner:lastRun` &&
      k !== SCHEDULE_KEY &&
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

  await mapWithConcurrency(lockKeys, 8, async (fullKey) => {
    const movieMatch = fullKey.match(movieKeyRe);
    if (movieMatch) {
      const val = await kvGetJson(fullKey,true);
      if (val) {
        existingLockMap.set(fullKey, val);
        lockedMovieIds.add(movieMatch[1]);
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
      }
    }
  });

  if (stats.processingErrors) throw new Error("Existing lock read failed; aborting to preserve locks");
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

  await mapWithConcurrency(scanMovieIds, CONCURRENCY, (id) =>
    processMovie(id, existingLockMap, priorityHintSet, now, todayStr, discoveredMovies.has(id) || priorityHintSet.has(id))
  );

  await mapWithConcurrency(scanSeriesIds, CONCURRENCY, (id) =>
    processSeries(id, existingLockMap, lockedSeriesKeysByTvId, now, todayStr, discoveredSeries.has(id))
  );

  console.log(`--- ACTIVE LOCKED SERIES (${activeSeriesReport.length}) ---`);
  for (const s of activeSeriesReport) {
    console.log(`* ${s.title} S${s.season} (${s.imdbId}) => ${s.label} [eps:${s.episodes}] | ${s.sample}`);
  }

  console.log(`--- ACTIVE LOCKED MOVIES (${activeMoviesReport.length}) ---`);
  for (const m of activeMoviesReport) {
    console.log(`* ${m.title} (${m.imdbId}) => ${m.label} | ${m.sample}`);
  }

  const state = schedulePayload(now.getTime());
  stats.scheduleEntries = state.entries.length;
  if (scheduleWritable) {
    try {
      if (await kvPutJson(SCHEDULE_KEY,state,8*86400)) stats.scheduleWrites++;
      else stats.scheduleWriteErrors++;
    } catch { stats.scheduleWriteErrors++; console.warn("[SCHEDULE] write failed"); }
  }
  console.log(`[EFFICIENCY] home-release skipped=${stats.moviesSkippedHomeRelease} | negative cooldown skipped=${stats.moviesSkippedNegative+stats.seriesSkippedNegative} | retired digital locks=${stats.digitalLocksRetired} | schedule entries=${stats.scheduleEntries} | discovery failures=${stats.discoveryFailures}`);
  stats.finishedAt = new Date().toISOString();
  stats.durationSec = Math.round((Date.now() - startMs) / 1000);

  const healthy =
    !stats.processingErrors &&
    !stats.moviesDeferred &&
    !stats.seriesDeferred &&
    !stats.aioErrors && !stats.discoveryFailures && !stats.scheduleReadErrors && !stats.scheduleWriteErrors;

  if (!(await kvPutJson(`${LOCK_NAMESPACE}:scanner:heartbeat`, { ...stats, healthy })) || stats.processingErrors) {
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
  rotationPage, negativeDelayMs, loadSchedule, schedulePayload, shouldSkipNegative, dueBacklog,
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
