import { pathToFileURL } from "node:url";

/**
 * Nuvio Ultimate Cinematic Pro — External Scanner v9.3.3
 * Pure AIOStreams Stable Source of Truth (Playable URL + Episode Evidence)
 * Balanced Strictness (K-Drama / Anime / Double-Ep) + Low KV Writes (strict-v8 / seq-v11)
 */

const SCANNER_VERSION = "9.3.3";
const LOCK_NAMESPACE = "v-lock-kv-v1";
const MOVIE_FILTER_VER = "strict-v8";
const SERIES_LOCK_VER = "seq-v11";
const NEW_DIGITAL_TTL_DAYS = 21;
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
  moviesScanned: 0,
  moviesLockedEarly: 0,
  moviesLockedNewDigital: 0,
  moviesUnchanged: 0,
  seriesScanned: 0,
  seriesSkippedMetadata: 0,
  seriesDeferred: 0,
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

async function kvGetJson(fullKey) {
  try {
    const res = await fetch(`${kvBaseUrl()}/values/${encodeURIComponent(fullKey)}`, {
      headers: { Authorization: `Bearer ${ENV.CF_API_TOKEN}` },
      signal: AbortSignal.timeout(10000)
    });
    if (res.status === 404 || !res.ok) return null;
    return await res.json();
  } catch {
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
  /still[ ._-]*searching|timed? ?out|invalid[ ._-]*api|unauthorized|rate[ ._-]*limit|service unavailable|failed to fetch/i;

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

  // إذا وُجدت روابط صالحة للتشغيل فلا نسقط الاستجابة بسبب بطاقة تنبيه أو تبرّع من إضافة فرعية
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

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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
  /\b(uncached|not[\s._-]?cached|download[\s._-]?to[\s._-]?debrid|no[\s._-]?results|still[\s._-]?searching|support[\s._-]?the[\s._-]?project|donate|ko-fi|patreon|invalid[\s._-]?api|unauthorized|configure[\s._-]?addon|p2p)\b|⏳/i;

const GENERIC_FAKE_FILENAME_REGEX =
  /(?:^|[\\/])(video|movie|film|sample|trailer|teaser)\.(mkv|mp4|avi|mov|ts)$/i;

const NON_ORIGINAL_DUB_REGEX =
  /\b(ukr(?:ainian)?\s*dub|rus(?:sian)?\s*dub|hin(?:di)?\s*dub|tam(?:il)?\s*dub|tel(?:ugu)?\s*dub|fre(?:nch)?\s*dub|spa(?:nish)?\s*dub|ita(?:lian)?\s*dub|ger(?:man)?\s*dub|pol(?:ish)?\s*dub|tur(?:kish)?\s*dub)\b/i;

const QUALITY_SIGNAL_REGEX =
  /\b(web[\s._-]?dl|webdl|web[\s._-]?rip|webrip|blu[\s._-]?ray|bluray|bdrip|brrip|remux|hdrip|amzn|nf|netflix|dsnp|atvp|hmax|itunes|uhd|2160p|1080p|720p|4k|h\.?264|h\.?265|x264|x265|hevc|avc)\b/i;

const STRONG_UNRELEASED_SOURCE_REGEX =
  /\b(web[\s._-]?dl|webdl|blu[\s._-]?ray|bluray|remux|amzn|atvp|dsnp|nf|hmax|itunes|ma)\b/i;

const YTS_REGEX = /\b(yts|yify)\b/i;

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

const ALLOWED_POST_SHORT_TITLE_TOKENS =
  "(?:19\\d{2}|20\\d{2}|\\d{1,2}|s\\d{1,2}(?:e\\d{1,3})?|\\d{1,2}x\\d{1,3}|season|ep|episode|e\\d{1,3}|part|us|uk|kr|jp|au|ca|2160p|1080p|720p|480p|4k|uhd|fhd|hd|web|webdl|webrip|bluray|bdrip|brrip|remux|hdrip|amzn|nf|netflix|dsnp|atvp|hmax|itunes|h264|h265|x264|x265|hevc|avc|mkv|mp4|avi|complete|full|batch|multi|dual|eng|kor)";

function doesStreamMatchTitle(rawText, candidateTitles, filename = "") {
  if (!rawText || candidateTitles.length === 0) return false;
  const normStreamText = normalizeTitleForCompare(rawText);
  const paddedStream = ` ${normStreamText} `;

  const rawLines = [
    ...(filename ? [filename] : []),
    ...rawText.split(/\r?\n/)
  ]
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.replace(/^(?:\s*\[[^\]]*\]\s*)+/, ""))
    .map((l) => normalizeTitleForCompare(l))
    .filter(Boolean);

  for (const cand of candidateTitles) {
    const words = cand.split(" ").filter(Boolean);

    if (words.length === 1) {
      const strictSingleRe = new RegExp(
        `^${escapeRegex(cand)}(?:$|\\s+${ALLOWED_POST_SHORT_TITLE_TOKENS}\\b)`,
        "i"
      );
      if (rawLines.some((line) => strictSingleRe.test(line))) {
        return true;
      }
      continue;
    }

    if (paddedStream.includes(` ${cand} `)) {
      return true;
    }

    const tokens = words.filter((t) => t.length >= 2 || /^\d+$/.test(t));
    if (tokens.length >= 3) {
      let searchPos = 0;
      let allFoundInOrder = true;
      for (const tok of tokens) {
        const foundAt = paddedStream.indexOf(` ${tok} `, searchPos);
        if (foundAt === -1) {
          allFoundInOrder = false;
          break;
        }
        searchPos = foundAt + tok.length + 1;
      }
      if (allFoundInOrder) return true;
    }
  }

  return false;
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

function evaluateMovieStreams(streams, details, isUnreleased, reject = () => {}) {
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
    if (!QUALITY_SIGNAL_REGEX.test(rawText)) { reject("QUALITY"); continue; }
    if (/\bS\d{1,2}E\d{1,2}\b/i.test(rawText)) { reject("EPISODE_IN_MOVIE"); continue; }

    const sizeGb = extractStreamSizeGb(stream, rawText);
    const minGb = isUnreleased ? 0.9 : 0.7;
    if (sizeGb !== null && (sizeGb < minGb || sizeGb > 120)) { reject("SIZE"); continue; }

    if (!doesStreamMatchTitle(rawText, candidateTitles, stream?.behaviorHints?.filename || "")) {
      reject("TITLE");
      continue;
    }

    const streamYears = extractYearsFromText(rawText);
    if (releaseYear && streamYears.length > 0) {
      const yearAllowed = isUnreleased
        ? streamYears.includes(releaseYear)
        : streamYears.some((y) => Math.abs(y - releaseYear) <= 1);
      if (!yearAllowed) { reject("YEAR"); continue; }
    } else if (isUnreleased && releaseYear) {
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
    return { passed, distinctCount: distinctValidSigs.size, validTotal, sampleName };
  }

  return {
    passed: distinctValidSigs.size >= 1,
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

// فحص صارم ومتوازن يعتمد على اسم الملف الفعلي ويدعم المسلسلات الغربية والكورية والأنمي والحلقات المزدوجة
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
    lines.find((l) => /s\d+[ ._-]*e\d+|\d+x\d+|\bep?\.?\s*\d{2,3}\b|\s-\s\d{2,3}(?:v\d)?\b/i.test(l)) ||
    ""
  ).split(/[\\/]/).at(-1).trim();

  if (!file) return "MISSING_FILE";
  if (/\.(?:srt|ass|vtt|nfo|jpg|jpeg|png|zip|rar|torrent|html?)$/i.test(file)) return "NOT_VIDEO";

  // استخراج رقم الموسم والحلقة من اسم الملف
  let epMatchIndex = -1;
  let epMatchEnd = -1;

  const stdTokens = [...file.matchAll(/(?:^|[^a-z0-9])(?:s(\d{1,3})[ ._-]*e(\d{1,4})|(\d{1,3})x(\d{1,4}))(?!\d)/gi)];
  if (stdTokens.length > 1) return "AMBIGUOUS_EPISODE";

  if (stdTokens.length === 1) {
    const m = stdTokens[0];
    const sNum = Number(m[1] || m[3]);
    const eStart = Number(m[2] || m[4]);
    const afterStart = file.slice(m.index + m[0].length);

    // دعم الحلقات المزدوجة/الثلاثية الصريحة فقط مثل S01E01E02 أو S01E01-E02 (بحد أقصى 3 حلقات)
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
    // صيغة الدراما الكورية والآسيوية للموسم الأول: Show.E03.1080p.NF.WEB-DL.mkv
    const epOnlyMatches = [...file.matchAll(/(?:^|[^a-z0-9])ep?\.?\s*0?(\d{1,3})(?!\d)/gi)];
    if (epOnlyMatches.length === 1 && Number(epOnlyMatches[0][1]) === episode) {
      epMatchIndex = epOnlyMatches[0].index;
      epMatchEnd = epMatchIndex + epOnlyMatches[0][0].length;
    } else if (animation || anime) {
      // صيغة فرق الأنمي للموسم الأول: [SubsPlease] Title - 05 (1080p).mkv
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

  // مطابقة صارمة لعنوان المسلسل قبل رمز الحلقة (مع دعم رمز بلد الإنتاج المطابق فقط)
  const prefix = file
    .slice(0, epMatchIndex)
    .replace(/^(?:\s*\[[^\]]*\]\s*)+/, "")
    .replace(/^[^\p{L}\p{N}]+/u, "");
  const base = normalizeTitleForCompare(prefix);
  const baseNoYear = base.replace(/ (?:19|20)\d{2}$/, "");
  const allowedCountryTags = getAllowedCountryTags(details);

  let baseNoCountry = baseNoYear;
  const countrySuffixMatch = baseNoYear.match(/^(.+)\s+(us|uk|gb|kr|jp|au|ca)$/);
  if (countrySuffixMatch && allowedCountryTags.has(countrySuffixMatch[2])) {
    baseNoCountry = countrySuffixMatch[1].trim();
  }

  const cleanTitles = titles.map((t) => t.replace(/ (?:19|20)\d{2}$/, ""));
  const titleMatched = Boolean(
    base &&
    cleanTitles.some((t) => t && (base === t || baseNoYear === t || baseNoCountry === t))
  );
  if (!titleMatched) return "TITLE";

  // التحقق من السنة إن وُجدت في العنوان
  const years = extractYearsFromText(prefix);
  const seasonInfo = details.seasons?.find((s) => Number(s.season_number) === season);
  const seasonYear = Number(
    (seasonInfo?.air_date || seasonData?.air_date || seasonData?.episodes?.find((e) => e.episode_number === 1)?.air_date || "").slice(0, 4)
  );
  const firstYear = Number(details.first_air_date?.slice(0, 4));
  const airYear = Number(seasonData?.episodes?.find((e) => e.episode_number === episode)?.air_date?.slice(0, 4));
  const allowedYears = [firstYear, seasonYear, airYear].filter((y) => Number.isFinite(y) && y > 1950);
  if (allowedYears.length > 0 && years.some((y) => !allowedYears.includes(y))) return "YEAR";

  // حماية إضافية للأنمي: منع الحزم والأرشيف (Blu-Ray) والتحقق من الترقيم المطلق عند وجوده
  if (anime) {
    const tail = file.slice(epMatchEnd);
    const absolute = tail.match(/^\s*(?:[([]\s*(\d{1,4})\s*[)\]]|[-._ ]+\s*(?:ep\.?\s*)?(\d{1,4})(?![a-z0-9]))/i);
    let expected = episode;
    for (let n = 1; n < season; n++) {
      const count = Number(details.seasons?.find((s) => Number(s.season_number) === n)?.episode_count);
      if (!Number.isInteger(count) || count <= 0) { expected = null; break; }
      expected += count;
    }
    const explicit = [...tail.matchAll(/[([]\s*(\d{1,3})\s*[)\]]/g)];
    if (
      expected !== null &&
      ((absolute && Number(absolute[1] || absolute[2]) !== expected) ||
        explicit.some((em) => Number(em[1]) !== expected))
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
  const past150Days = releaseDay(Date.now() - 150 * 86400000);
  const futureSeriesLimit = releaseDay(Date.now() + MAX_FUTURE_DAYS_SERIES * 86400000);

  const movieUrls = [
    `https://api.themoviedb.org/3/trending/movie/week?api_key=${ENV.TMDB_API_KEY}&page=1`,
    `https://api.themoviedb.org/3/trending/movie/week?api_key=${ENV.TMDB_API_KEY}&page=2`,
    `https://api.themoviedb.org/3/movie/now_playing?api_key=${ENV.TMDB_API_KEY}&language=en-US&page=1`,
    `https://api.themoviedb.org/3/movie/now_playing?api_key=${ENV.TMDB_API_KEY}&language=en-US&page=2`,
    `https://api.themoviedb.org/3/movie/upcoming?api_key=${ENV.TMDB_API_KEY}&language=en-US&page=1`,
    `https://api.themoviedb.org/3/discover/movie?api_key=${ENV.TMDB_API_KEY}&language=en-US&sort_by=popularity.desc&primary_release_date.gte=${past150Days}&primary_release_date.lte=${futureMovieLimit}&page=1`,
    `https://api.themoviedb.org/3/discover/movie?api_key=${ENV.TMDB_API_KEY}&language=en-US&sort_by=popularity.desc&primary_release_date.gte=${past150Days}&primary_release_date.lte=${futureMovieLimit}&page=2`
  ];

  const seriesUrls = [
    `https://api.themoviedb.org/3/trending/tv/week?api_key=${ENV.TMDB_API_KEY}&page=1`,
    `https://api.themoviedb.org/3/trending/tv/week?api_key=${ENV.TMDB_API_KEY}&page=2`,
    `https://api.themoviedb.org/3/tv/on_the_air?api_key=${ENV.TMDB_API_KEY}&language=en-US&page=1`,
    `https://api.themoviedb.org/3/tv/on_the_air?api_key=${ENV.TMDB_API_KEY}&language=en-US&page=2`,
    `https://api.themoviedb.org/3/discover/tv?api_key=${ENV.TMDB_API_KEY}&language=en-US&sort_by=popularity.desc&air_date.gte=${todayStr}&air_date.lte=${futureSeriesLimit}&without_genres=10763,10764,10767&page=1`,
    `https://api.themoviedb.org/3/discover/tv?api_key=${ENV.TMDB_API_KEY}&language=en-US&sort_by=popularity.desc&air_date.gte=${todayStr}&air_date.lte=${futureSeriesLimit}&without_genres=10763,10764,10767&page=2`
  ];

  const [moviePages, seriesPages] = await Promise.all([
    mapWithConcurrency(movieUrls, 5, (u) => fetchJsonSafe(u)),
    mapWithConcurrency(seriesUrls, 5, (u) => fetchJsonSafe(u))
  ]);

  for (const page of moviePages) {
    for (const item of page?.results || []) {
      if (!item?.id || EXCLUDED_INDIAN_LANGS.has(item.original_language)) continue;
      movieIds.add(String(item.id));
    }
  }

  for (const page of seriesPages) {
    for (const item of page?.results || []) {
      if (!item?.id || EXCLUDED_INDIAN_LANGS.has(item.original_language)) continue;
      if (Array.isArray(item.genre_ids) && item.genre_ids.some((g) => EXCLUDED_TV_GENRES.has(g))) continue;
      seriesIds.add(String(item.id));
    }
  }

  return { movieIds, seriesIds };
}

function inspectMovieReleaseInfo(details, now, todayStr) {
  let hasHomeRelease = false;
  let hasTheatrical = false;
  let earliestHomeDate = null;

  for (const country of details.release_dates?.results || []) {
    for (const rel of country.release_dates || []) {
      if (!rel?.release_date) continue;
      const relDateStr = rel.release_date.slice(0, 10);
      const relDate = new Date(rel.release_date);
      if (relDate <= now) {
        if (rel.type === 4 || rel.type === 5 || rel.type === 6) {
          hasHomeRelease = true;
          if (!earliestHomeDate || relDateStr < earliestHomeDate) {
            earliestHomeDate = relDateStr;
          }
        }
        if (rel.type === 2 || rel.type === 3) {
          hasTheatrical = true;
        }
      }
    }
  }

  const releaseDate = details.release_date || "";
  const isUnreleased = Boolean(releaseDate && releaseDate > todayStr);
  const daysSinceRelease = releaseDate
    ? (now.getTime() - new Date(releaseDate).getTime()) / 86400000
    : 999;
  const daysSinceHome = earliestHomeDate
    ? (now.getTime() - new Date(earliestHomeDate).getTime()) / 86400000
    : null;

  return {
    hasHomeRelease,
    hasTheatrical,
    earliestHomeDate,
    isUnreleased,
    daysSinceRelease,
    daysSinceHome
  };
}

// -------------------- Main Scan Routines --------------------

async function processMovie(tmdbId, existingLockMap, now, todayStr) {
  const fullKey = `${LOCK_NAMESPACE}:movie:${tmdbId}`;
  const existingLock = existingLockMap.get(fullKey) || null;

  const details = await fetchJsonSafe(
    `https://api.themoviedb.org/3/movie/${tmdbId}?api_key=${ENV.TMDB_API_KEY}&language=en-US&append_to_response=release_dates,external_ids,alternative_titles,translations`
  );
  if (!details || !details.id) return;

  if (EXCLUDED_INDIAN_LANGS.has(details.original_language)) {
    if (existingLock) {
      if (await kvDelete(fullKey)) stats.purgedStaleLocks++;
      else stats.processingErrors++;
    }
    return;
  }

  const imdbId = details.external_ids?.imdb_id;
  if (!imdbId) {
    if (existingLock && existingLock.filterVer !== MOVIE_FILTER_VER) {
      if (await kvDelete(fullKey)) stats.purgedLegacyLocks++;
    }
    return;
  }

  const rel = inspectMovieReleaseInfo(details, now, todayStr);
  const releaseYear = details.release_date ? parseInt(details.release_date.slice(0, 4), 10) : 2020;

  if (rel.isUnreleased && rel.daysSinceRelease < -MAX_FUTURE_DAYS_MOVIE) {
    if (existingLock) {
      if (await kvDelete(fullKey)) stats.purgedStaleLocks++;
    }
    return;
  }

  const isEarlyCandidate = !rel.hasHomeRelease && releaseYear >= 2024 && (rel.isUnreleased || rel.daysSinceRelease <= 180);
  const isNewDigitalWindow =
    rel.hasHomeRelease &&
    rel.daysSinceHome !== null &&
    rel.daysSinceHome >= 0 &&
    rel.daysSinceHome <= NEW_DIGITAL_TTL_DAYS;

  if (!isEarlyCandidate && !isNewDigitalWindow) {
    if (existingLock) {
      if (await kvDelete(fullKey)) stats.purgedStaleLocks++;
    }
    return;
  }

  stats.moviesScanned++;

  const { fetchOk, streams } = await fetchAioStreams("movie", imdbId);
  if (!fetchOk) return;

  const evalRes = evaluateMovieStreams(streams, details, rel.isUnreleased);

  if (!evalRes.passed) {
    if (existingLock) {
      if (await kvDelete(fullKey)) {
        if (existingLock.filterVer !== MOVIE_FILTER_VER) stats.purgedLegacyLocks++;
        else stats.purgedStaleLocks++;
      }
      console.log(`[PURGED MOVIE] ${details.title} (${imdbId}) — no playable streams in AIOStreams Stable`);
    }
    return;
  }

  const isNewDigital = isNewDigitalWindow;
  const label = isNewDigital ? "جديد رقمي" : "نسخة مبكرة";
  const color = isNewDigital ? "10b981" : "f43f5e";
  const detectedAt =
    existingLock && existingLock.isNewDigital === isNewDigital && existingLock.detectedAt
      ? existingLock.detectedAt
      : now.toISOString();

  activeMoviesReport.push({
    title: details.title,
    imdbId,
    label,
    sample: evalRes.sampleName
  });

  if (
    existingLock &&
    existingLock.filterVer === MOVIE_FILTER_VER &&
    existingLock.label === label &&
    Boolean(existingLock.isNewDigital) === isNewDigital
  ) {
    stats.moviesUnchanged++;
    return;
  }

  const payload = {
    label,
    pillColor: color,
    textColor: color,
    isNewDigital,
    filterVer: MOVIE_FILTER_VER,
    source: "AIOStreams Stable",
    imdbId,
    title: details.title,
    distinctMatches: evalRes.distinctCount,
    detectedAt,
    updatedAt: now.toISOString()
  };

  const ttlSec = isNewDigital ? NEW_DIGITAL_TTL_DAYS * 86400 : 30 * 86400;
  const saved = await kvPutJson(fullKey, payload, ttlSec);
  if (saved) {
    if (isNewDigital) stats.moviesLockedNewDigital++;
    else stats.moviesLockedEarly++;
    console.log(`[LOCKED MOVIE] ${details.title} (${imdbId}) => ${label} | ${evalRes.sampleName}`);
  }
}

async function processSeries(tvId, existingLockMap, lockedSeriesKeysByTvId, now, todayStr) {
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

  // حذف أي أقفال قديمة لمواسم سابقة منتهية لهذا المسلسل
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
    if (existingLock) {
      if (await kvDelete(fullKey)) stats.purgedStaleLocks++;
      else stats.processingErrors++;
    }
    return;
  }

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
      if (reasons.INVALID_ROW) {
        stats.seriesDeferred++;
        return;
      }
      consecutiveMisses++;
      if (consecutiveMisses >= 2 && n >= maxPrevConfirmed) break;
    }
  }

  if (!confirmed.length) {
    if (existingLock) {
      if (await kvDelete(fullKey)) {
        if (existingLock.seriesLockVer !== SERIES_LOCK_VER) stats.purgedLegacyLocks++;
        else stats.purgedStaleLocks++;
      } else {
        stats.processingErrors++;
      }
      console.log(`[PURGED SERIES] ${details.name} S${activeSeason} (${imdbId}) — no playable early episodes`);
    }
    return;
  }

  const totalIfComplete = declared > 0 && seasonData.episodes.length >= declared ? declared : 0;
  const label = episodeLabel(confirmed.map((e) => e.episode), totalIfComplete);
  const previous = existingLock?.seriesLockVer === SERIES_LOCK_VER && existingLock.imdbId === imdbId;

  activeSeriesReport.push({
    title: details.name,
    season: activeSeason,
    imdbId,
    label,
    episodes: confirmed.map((e) => e.episode).join(","),
    sample: firstSample
  });

  const updatedTs = Date.parse(existingLock?.updatedAt || "");
  if (
    previous &&
    JSON.stringify(existingLock.confirmed) === JSON.stringify(confirmed) &&
    existingLock.label === label &&
    Number.isFinite(updatedTs) &&
    now.getTime() >= updatedTs &&
    now.getTime() - updatedTs < SERIES_LOCK_REFRESH_MS
  ) {
    stats.seriesUnchanged++;
    return;
  }

  const payload = {
    label,
    pillColor: "f43f5e",
    textColor: "f43f5e",
    season: activeSeason,
    confirmed,
    seriesLockVer: SERIES_LOCK_VER,
    source: "AIOStreams Stable",
    imdbId,
    title: details.name,
    detectedAt: (previous && existingLock.detectedAt) || now.toISOString(),
    updatedAt: now.toISOString()
  };

  if (await kvPutJson(fullKey, payload, SERIES_LOCK_TTL_SEC)) {
    stats.seriesLockedEarly++;
    console.log(`[LOCKED SERIES] ${details.name} S${activeSeason} (${imdbId}) => ${label} | ${firstSample}`);
  }
}

// -------------------- Entry Point --------------------

async function main() {
  assertEnv();
  const startMs = Date.now();
  const now = new Date();
  const todayStr = releaseDay(now);

  console.log(`=== Nuvio Scanner v${SCANNER_VERSION} (Balanced Strictness | strict-v8 / seq-v11) ===`);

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
    (k) => k !== `${LOCK_NAMESPACE}:scanner:heartbeat` && k !== `${LOCK_NAMESPACE}:scanner:lastRun`
  );
  stats.existingKeysFound = lockKeys.length;

  const existingLockMap = new Map();
  const lockedMovieIds = new Set();
  const lockedSeriesIds = new Set();
  const lockedSeriesKeysByTvId = new Map();
  const movieKeyRe = new RegExp(`^${LOCK_NAMESPACE}:movie:(\\d+)$`);
  const tvKeyRe = new RegExp(`^${LOCK_NAMESPACE}:tv:(\\d+):s(\\d+):range$`);

  await mapWithConcurrency(lockKeys, 8, async (fullKey) => {
    const movieMatch = fullKey.match(movieKeyRe);
    if (movieMatch) {
      const val = await kvGetJson(fullKey);
      if (val) {
        existingLockMap.set(fullKey, val);
        lockedMovieIds.add(movieMatch[1]);
      }
      return;
    }

    const tvMatch = fullKey.match(tvKeyRe);
    if (tvMatch) {
      const val = await kvGetJson(fullKey);
      if (val) {
        existingLockMap.set(fullKey, val);
        lockedSeriesIds.add(tvMatch[1]);
        const list = lockedSeriesKeysByTvId.get(tvMatch[1]) || [];
        list.push(fullKey);
        lockedSeriesKeysByTvId.set(tvMatch[1], list);
      }
    }
  });

  const { movieIds, seriesIds } = await fetchTmdbCandidates(todayStr);
  for (const id of lockedMovieIds) movieIds.add(id);
  for (const id of lockedSeriesIds) seriesIds.add(id);

  console.log(
    `[QUEUE] Movies: ${movieIds.size} | Series: ${seriesIds.size} | Concurrency: ${CONCURRENCY}x | Gap: ${AIO_MIN_GAP_MS}ms`
  );

  await mapWithConcurrency([...movieIds], CONCURRENCY, (id) =>
    processMovie(id, existingLockMap, now, todayStr)
  );

  await mapWithConcurrency([...seriesIds], CONCURRENCY, (id) =>
    processSeries(id, existingLockMap, lockedSeriesKeysByTvId, now, todayStr)
  );

  console.log(`--- ACTIVE LOCKED SERIES (${activeSeriesReport.length}) ---`);
  for (const s of activeSeriesReport) {
    console.log(`* ${s.title} S${s.season} (${s.imdbId}) => ${s.label} [eps:${s.episodes}] | ${s.sample}`);
  }

  console.log(`--- ACTIVE LOCKED MOVIES (${activeMoviesReport.length}) ---`);
  for (const m of activeMoviesReport) {
    console.log(`* ${m.title} (${m.imdbId}) => ${m.label} | ${m.sample}`);
  }

  stats.finishedAt = new Date().toISOString();
  stats.durationSec = Math.round((Date.now() - startMs) / 1000);

  const healthy = !stats.processingErrors && !stats.seriesDeferred && !stats.aioErrors;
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
  hasPlayableStreamUrl,
  inspectMovieReleaseInfo,
  releaseDay,
  episodeLabel,
  processSeries,
  fetchAioStreams,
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
