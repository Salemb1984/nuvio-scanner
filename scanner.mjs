/**
 * Nuvio Ultimate Cinematic Pro — External Scanner v9.3.2
 * Pure AIOStreams Stable Source of Truth (Playable URL Parity + Strict Short-Title Match)
 * Safe Active-Lock Audit Log + Filter Upgrade (strict-v7 / seq-v10)
 */

const SCANNER_VERSION = "9.3.2";
const LOCK_NAMESPACE = "v-lock-kv-v1";
const MOVIE_FILTER_VER = "strict-v7";
const SERIES_LOCK_VER = "seq-v10";
const NEW_DIGITAL_TTL_DAYS = 21;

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
  purgedOrphanKeys: 0,
  purgedStaleLocks: 0,
  moviesScanned: 0,
  moviesLockedEarly: 0,
  moviesLockedNewDigital: 0,
  moviesUnchanged: 0,
  seriesScanned: 0,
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
        console.warn(`[WORKER ERR] item #${current}:`, err?.message || "UNKNOWN");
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
        const streams = Array.isArray(data?.streams) ? data.streams : [];
        return { fetchOk: true, streams };
      }

      if (res.status === 404) {
        return { fetchOk: true, streams: [] };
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
  const u = stream.url.trim();
  if (!/^https?:\/\//i.test(u)) return false;
  if (/\b(donate|ko-fi|patreon|discord\.gg)\b/i.test(u)) return false;
  return true;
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
  // اشتراط وجود رابط بث مباشر صالح للتشغيل في Nuvio (استبعاد P2P والإشعارات)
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

    // للعناوين المكونة من كلمة واحدة (مثل Gift / From / Us): نمنع المطابقة الجزئية داخل عناوين أطول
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

function evaluateMovieStreams(streams, details, isUnreleased) {
  const candidateTitles = collectCandidateTitles(details, true);
  const releaseYear = details.release_date ? parseInt(details.release_date.slice(0, 4), 10) : null;
  const origLang = details.original_language || "en";

  const distinctValidSigs = new Set();
  let strongUnreleasedCount = 0;
  let validTotal = 0;
  let sampleName = "";

  for (const stream of streams) {
    const rawText = extractStreamText(stream);
    if (!rawText) continue;

    if (isBlockedStream(stream, rawText, origLang)) continue;
    if (!QUALITY_SIGNAL_REGEX.test(rawText)) continue;
    if (/\bS\d{1,2}E\d{1,2}\b/i.test(rawText)) continue;

    const sizeGb = parseSizeGb(rawText);
    const minGb = isUnreleased ? 0.9 : 0.7;
    if (sizeGb !== null && (sizeGb < minGb || sizeGb > 120)) continue;

    if (!doesStreamMatchTitle(rawText, candidateTitles, stream?.behaviorHints?.filename || "")) {
      continue;
    }

    const streamYears = extractYearsFromText(rawText);
    if (releaseYear && streamYears.length > 0) {
      const yearAllowed = isUnreleased
        ? streamYears.includes(releaseYear)
        : streamYears.some((y) => Math.abs(y - releaseYear) <= 1);
      if (!yearAllowed) continue;
    } else if (isUnreleased && releaseYear) {
      continue;
    }

    if (isUnreleased && YTS_REGEX.test(rawText)) continue;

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

function matchesSeasonEpisode(rawText, season, episode) {
  const s2 = String(season).padStart(2, "0");
  const e2 = String(episode).padStart(2, "0");

  const directRe = new RegExp(`\\bS0?${season}[\\s._-]*E0?${episode}(?!\\d)`, "i");
  if (directRe.test(rawText)) return true;

  const xRe = new RegExp(`\\b0?${season}x0?${episode}(?!\\d)`, "i");
  if (xRe.test(rawText)) return true;

  const rangeRe = new RegExp(`\\bS0?${season}E(\\d{1,3})\\s*(?:-|to|E)\\s*E?(\\d{1,3})\\b`, "gi");
  for (const m of rawText.matchAll(rangeRe)) {
    const start = parseInt(m[1], 10);
    const end = parseInt(m[2], 10);
    if (episode >= start && episode <= end) return true;
  }

  const hasSpecificEp = /\bS\d{1,2}E\d{1,3}\b|\b\d{1,2}x\d{1,3}\b/i.test(rawText);
  if (!hasSpecificEp && /\b(complete|full[\s._-]?season|batch|all[\s._-]?episodes)\b/i.test(rawText)) {
    const packRe = new RegExp(`\\b(?:S0?${season}|Season[\\s._-]*0?${season})\\b`, "i");
    if (packRe.test(rawText)) return true;
  }

  if (season === 1) {
    const animeEpRe = new RegExp(`(?:\\s-\\s|\\bEp\\.?\\s*|\\bEpisode\\s+)0?${episode}(?!\\d)`, "i");
    if (animeEpRe.test(rawText) && !new RegExp(`\\bS0?[2-9]\\b`, "i").test(rawText)) {
      return true;
    }
  }

  if (rawText.toUpperCase().includes(`S${s2}E${e2}`)) return true;

  return false;
}

function evaluateSeriesEpisodeStreams(streams, details, season, episode) {
  const candidateTitles = collectCandidateTitles(details, false);
  const origLang = details.original_language || "en";
  const firstAirYear = details.first_air_date ? parseInt(details.first_air_date.slice(0, 4), 10) : null;
  const isAnimation =
    Array.isArray(details.genres) && details.genres.some((g) => Number(g.id) === 16);
  const minGb = isAnimation ? 0.08 : 0.12;

  for (const stream of streams) {
    const rawText = extractStreamText(stream);
    if (!rawText) continue;

    if (isBlockedStream(stream, rawText, origLang)) continue;
    if (!QUALITY_SIGNAL_REGEX.test(rawText)) continue;

    const sizeGb = parseSizeGb(rawText);
    if (sizeGb !== null && sizeGb < minGb) continue;

    if (!matchesSeasonEpisode(rawText, season, episode)) continue;

    if (!doesStreamMatchTitle(rawText, candidateTitles, stream?.behaviorHints?.filename || "")) {
      continue;
    }

    // رفض الملفات التي تحمل سنة أقدم من بداية المسلسل بأكثر من سنة
    if (firstAirYear) {
      const streamYears = extractYearsFromText(rawText);
      if (streamYears.length > 0 && streamYears.every((y) => y < firstAirYear - 1)) {
        continue;
      }
    }

    return { matched: true, sampleName: extractStreamSampleName(stream, rawText) };
  }

  return { matched: false, sampleName: "" };
}

// -------------------- TMDB Discovery & Candidate Builders --------------------

async function fetchTmdbCandidates(todayStr) {
  const movieIds = new Set();
  const seriesIds = new Set();

  const futureMovieLimit = new Date(Date.now() + MAX_FUTURE_DAYS_MOVIE * 86400000)
    .toISOString()
    .slice(0, 10);
  const past150Days = new Date(Date.now() - 150 * 86400000).toISOString().slice(0, 10);
  const futureSeriesLimit = new Date(Date.now() + MAX_FUTURE_DAYS_SERIES * 86400000)
    .toISOString()
    .slice(0, 10);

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
      await kvDelete(fullKey);
      stats.purgedStaleLocks++;
    }
    return;
  }

  const imdbId = details.external_ids?.imdb_id;
  if (!imdbId) return;

  const rel = inspectMovieReleaseInfo(details, now, todayStr);
  const releaseYear = details.release_date ? parseInt(details.release_date.slice(0, 4), 10) : 2020;

  if (rel.isUnreleased && rel.daysSinceRelease < -MAX_FUTURE_DAYS_MOVIE) {
    if (existingLock) {
      await kvDelete(fullKey);
      stats.purgedStaleLocks++;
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
      await kvDelete(fullKey);
      stats.purgedStaleLocks++;
    }
    return;
  }

  stats.moviesScanned++;

  const { fetchOk, streams } = await fetchAioStreams("movie", imdbId);
  if (!fetchOk) return;

  const evalRes = evaluateMovieStreams(streams, details, rel.isUnreleased);

  if (!evalRes.passed) {
    if (existingLock) {
      await kvDelete(fullKey);
      stats.purgedStaleLocks++;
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

async function processSeries(tvId, existingLockMap, now, todayStr) {
  const details = await fetchJsonSafe(
    `https://api.themoviedb.org/3/tv/${tvId}?api_key=${ENV.TMDB_API_KEY}&language=en-US&append_to_response=external_ids,alternative_titles,translations`
  );
  if (!details || !details.id) return;

  const lastEp = details.last_episode_to_air;
  const nextEp = details.next_episode_to_air;
  const activeSeason = Math.max(1, Number(nextEp?.season_number || lastEp?.season_number || 1));
  const fullKey = `${LOCK_NAMESPACE}:tv:${tvId}:s${activeSeason}:range`;
  const existingLock = existingLockMap.get(fullKey) || null;

  if (
    EXCLUDED_INDIAN_LANGS.has(details.original_language) ||
    details.status === "Ended" ||
    details.status === "Canceled" ||
    details.status === "Planned" ||
    details.status === "Pilot"
  ) {
    if (existingLock) {
      await kvDelete(fullKey);
      stats.purgedStaleLocks++;
    }
    return;
  }

  const imdbId = details.external_ids?.imdb_id;
  if (!imdbId) return;

  const seasonData = await fetchJsonSafe(
    `https://api.themoviedb.org/3/tv/${tvId}/season/${activeSeason}?api_key=${ENV.TMDB_API_KEY}&language=en-US`
  );
  if (!seasonData || !Array.isArray(seasonData.episodes) || seasonData.episodes.length === 0) {
    return;
  }

  const maxFutureStr = new Date(now.getTime() + MAX_FUTURE_DAYS_SERIES * 86400000)
    .toISOString()
    .slice(0, 10);

  let highestAired = 0;
  const futureEpisodes = [];

  for (const ep of seasonData.episodes) {
    const epNum = Number(ep?.episode_number || 0);
    if (!epNum || !ep?.air_date) continue;
    if (ep.air_date <= todayStr) {
      if (epNum > highestAired) highestAired = epNum;
    } else if (ep.air_date <= maxFutureStr) {
      futureEpisodes.push(epNum);
    }
  }

  futureEpisodes.sort((a, b) => a - b);

  if (futureEpisodes.length === 0) {
    if (existingLock) {
      await kvDelete(fullKey);
      stats.purgedStaleLocks++;
    }
    return;
  }

  stats.seriesScanned++;

  const foundEarlyEps = [];
  let firstSampleName = "";
  let hadNetworkFailure = false;
  let consecutiveMisses = 0;

  for (const epNum of futureEpisodes.slice(0, MAX_EP_PROBES_PER_SERIES)) {
    const { fetchOk, streams } = await fetchAioStreams("series", `${imdbId}:${activeSeason}:${epNum}`);
    if (!fetchOk) {
      hadNetworkFailure = true;
      break;
    }
    const evalEp = evaluateSeriesEpisodeStreams(streams, details, activeSeason, epNum);
    if (evalEp.matched) {
      foundEarlyEps.push(epNum);
      if (!firstSampleName) firstSampleName = evalEp.sampleName;
      consecutiveMisses = 0;
    } else {
      consecutiveMisses++;
      if (consecutiveMisses >= 2) break;
    }
  }

  if (foundEarlyEps.length === 0) {
    if (!hadNetworkFailure && existingLock) {
      await kvDelete(fullKey);
      stats.purgedStaleLocks++;
      console.log(`[PURGED SERIES] ${details.name} S${activeSeason} (${imdbId}) — no playable early episodes`);
    }
    return;
  }

  const startEp = Math.max(foundEarlyEps[0], highestAired + 1);
  const maxEp = foundEarlyEps[foundEarlyEps.length - 1];
  const totalSeasonEps = seasonData.episodes.length;
  const isFullSeason = startEp === 1 && maxEp >= totalSeasonEps && totalSeasonEps >= 2;

  const label = isFullSeason
    ? "الموسم كامل مبكراً"
    : startEp >= maxEp
      ? `حلقة ${maxEp} مبكرة`
      : `حلقات ${startEp}-${maxEp} مبكرة`;

  activeSeriesReport.push({
    title: details.name,
    season: activeSeason,
    imdbId,
    label,
    sample: firstSampleName
  });

  if (
    existingLock &&
    existingLock.seriesLockVer === SERIES_LOCK_VER &&
    existingLock.label === label &&
    Number(existingLock.startEp) === startEp &&
    Number(existingLock.maxEp) === maxEp &&
    Boolean(existingLock.isFullSeason) === isFullSeason
  ) {
    stats.seriesUnchanged++;
    return;
  }

  const payload = {
    label,
    pillColor: "f43f5e",
    textColor: "f43f5e",
    startEp,
    maxEp,
    isFullSeason,
    seriesLockVer: SERIES_LOCK_VER,
    source: "AIOStreams Stable",
    imdbId,
    title: details.name,
    detectedAt: existingLock?.detectedAt || now.toISOString(),
    updatedAt: now.toISOString()
  };

  const saved = await kvPutJson(fullKey, payload, 30 * 86400);
  if (saved) {
    stats.seriesLockedEarly++;
    console.log(`[LOCKED SERIES] ${details.name} S${activeSeason} (${imdbId}) => ${label} | ${firstSampleName}`);
  }
}

// -------------------- Entry Point --------------------

async function main() {
  assertEnv();
  const startMs = Date.now();
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);

  console.log(`=== Nuvio Scanner v${SCANNER_VERSION} (Playable Parity | Strict Short-Title) ===`);

  const manifestCheck = await fetchJsonSafe(`${AIO_BASE_URL}/manifest.json`, 15000, 1);
  if (!manifestCheck?.id) {
    console.error("[FATAL] AIOStreams Stable manifest unreachable. Aborting to protect existing KV locks.");
    stats.finishedAt = new Date().toISOString();
    stats.durationSec = Math.round((Date.now() - startMs) / 1000);
    await kvPutJson(`${LOCK_NAMESPACE}:scanner:heartbeat`, { ...stats, healthy: false, error: "AIO_MANIFEST_UNREACHABLE" });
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
  const movieKeyRe = new RegExp(`^${LOCK_NAMESPACE}:movie:(\\d+)$`);
  const tvKeyRe = new RegExp(`^${LOCK_NAMESPACE}:tv:(\\d+):s(\\d+):range$`);

  await mapWithConcurrency(lockKeys, 8, async (fullKey) => {
    const movieMatch = fullKey.match(movieKeyRe);
    if (movieMatch) {
      const val = await kvGetJson(fullKey);
      if (!val || val.filterVer !== MOVIE_FILTER_VER) {
        await kvDelete(fullKey);
        stats.purgedLegacyLocks++;
      } else {
        existingLockMap.set(fullKey, val);
        lockedMovieIds.add(movieMatch[1]);
      }
      return;
    }

    const tvMatch = fullKey.match(tvKeyRe);
    if (tvMatch) {
      const val = await kvGetJson(fullKey);
      if (!val || val.seriesLockVer !== SERIES_LOCK_VER) {
        await kvDelete(fullKey);
        stats.purgedLegacyLocks++;
      } else {
        existingLockMap.set(fullKey, val);
        lockedSeriesIds.add(tvMatch[1]);
      }
      return;
    }

    await kvDelete(fullKey);
    stats.purgedOrphanKeys++;
  });

  if (stats.purgedLegacyLocks > 0 || stats.purgedOrphanKeys > 0) {
    console.log(
      `[CLEANUP] Legacy locks purged: ${stats.purgedLegacyLocks} | Orphan keys purged: ${stats.purgedOrphanKeys}`
    );
  }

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
    processSeries(id, existingLockMap, now, todayStr)
  );

  console.log(`--- ACTIVE LOCKED SERIES (${activeSeriesReport.length}) ---`);
  for (const s of activeSeriesReport) {
    console.log(`* ${s.title} S${s.season} (${s.imdbId}) => ${s.label} | ${s.sample}`);
  }

  console.log(`--- ACTIVE LOCKED MOVIES (${activeMoviesReport.length}) ---`);
  for (const m of activeMoviesReport) {
    console.log(`* ${m.title} (${m.imdbId}) => ${m.label} | ${m.sample}`);
  }

  stats.finishedAt = new Date().toISOString();
  stats.durationSec = Math.round((Date.now() - startMs) / 1000);

  await kvPutJson(`${LOCK_NAMESPACE}:scanner:heartbeat`, { ...stats, healthy: true });

  console.log("=== SCAN COMPLETE ===");
  console.log(JSON.stringify(stats, null, 2));
}

main().catch(async (err) => {
  console.error("[FATAL ERROR]", err?.message || "UNKNOWN");
  try {
    stats.finishedAt = new Date().toISOString();
    await kvPutJson(`${LOCK_NAMESPACE}:scanner:heartbeat`, {
      ...stats,
      healthy: false,
      error: err?.message || String(err)
    });
  } catch {}
  process.exit(1);
});
