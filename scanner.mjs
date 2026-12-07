// Nuvio Ultimate Cinematic Pro - Independent Cloud Leak & New Digital Release Scanner (GitHub Actions)
// v9.2.0: Protect Series Locks + 1-File Verified Series Leaks + Same-Day Premiere Full-Season Scan + 2024-2026 Korean/Asian Movie Coverage + Anti-429 Throttling

const LOCK_NAMESPACE = "v-lock-kv-v1";
const MOVIE_FILTER_VER = "strict-v5";
const SERIES_LOCK_VER = "seq-v8";
const MIN_MOVIE_MATCHES = 1;
const MIN_SERIES_MATCHES = 1; // ملف واحد موثّق يكفي بعد تشديد حظر Blu-Ray وحزم Batch
const KV_LOCK_TTL_SECONDS = 7776000; // 90 يوماً
const SCANNER_HEARTBEAT_TTL_SECONDS = 604800; // 7 أيام
const EXCLUDED_INDIAN_LANGS = new Set(["hi", "ta", "ml", "te", "kn", "mr", "bn", "pa", "gu", "or", "as"]);
const EXCLUDED_INDIAN_LANGS_PARAM = "hi|ta|ml|te|kn|mr|bn|pa|gu|or|as";
const ASIAN_LANGS = new Set(["ko", "ja", "zh", "cn", "th"]);

const COUNTRY_TOKEN_TO_ISO = {
  us: "US", usa: "US", uk: "GB", gb: "GB", au: "AU", ca: "CA", nz: "NZ"
};

const {
  TMDB_API_KEY,
  TORBOX_API_KEY,
  AIOSTREAMS_URL,
  ANIMESUB_KEY,
  CF_ACCOUNT_ID,
  CF_KV_NAMESPACE_ID,
  CF_API_TOKEN
} = process.env;

if (!TMDB_API_KEY || !CF_ACCOUNT_ID || !CF_KV_NAMESPACE_ID || !CF_API_TOKEN) {
  console.error("❌ Missing required secrets (TMDB_API_KEY or Cloudflare KV credentials).");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toBase64Url(str) {
  return Buffer.from(str, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function buildEarlySources() {
  const sources = [];

  if (TORBOX_API_KEY && TORBOX_API_KEY.trim()) {
    const meteorConfig = {
      services: [{ name: "torbox", apiKey: TORBOX_API_KEY.trim() }],
      cachedOnly: true,
      skipReleaseFilter: true,
      removeTrash: false,
      removeSamples: false,
      allowAdult: false,
      exclude3D: false,
      enableSeaDex: false,
      showYourMedia: false,
      yourMediaLegacyMode: false,
      minSeeders: 0,
      maxResults: 0,
      maxPerResolution: 0,
      resolutions: [],
      preferredLangs: ["ar"],
      languages: [],
      excludedLangs: [],
      resultFormat: ["title", "quality", "size", "audio", "sublang", "audiolang"],
      languageFormat: "flags",
      sortOrder: ["yourmedia", "language", "resolution", "quality", "score", "size", "cached", "seadex", "seeders", "pack", "hdr", "codec"],
      allowP2P: false,
      excludedSources: []
    };
    const encodedMeteor = toBase64Url(JSON.stringify(meteorConfig));
    sources.push({
      name: "Meteor",
      base: `https://meteorfortheweebs.midnightignite.me/${encodedMeteor}`,
      timeoutMs: 14000
    });
  }

  if (AIOSTREAMS_URL && AIOSTREAMS_URL.trim()) {
    const cleanAioBase = AIOSTREAMS_URL.trim()
      .replace(/\/manifest\.json$/i, "")
      .replace(/\/+$/, "");
    sources.push({
      name: "AIOStreams",
      base: cleanAioBase,
      timeoutMs: 25000
    });
  }

  if (ANIMESUB_KEY && ANIMESUB_KEY.trim()) {
    sources.push({
      name: "AnimeSub",
      base: `https://animesub.duckdns.org/${encodeURIComponent(ANIMESUB_KEY.trim())}`,
      timeoutMs: 14000
    });
  }

  return sources;
}

const EARLY_SOURCES = buildEarlySources();

const sourceStats = Object.fromEntries(
  EARLY_SOURCES.map((s) => [s.name, { ok: 0, errors: 0, rateLimited: 0, timeouts: 0 }])
);

const KV_BASE_URL = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_KV_NAMESPACE_ID}/values`;
let kvWritesCount = 0;

async function kvGetState(key) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${KV_BASE_URL}/${encodeURIComponent(key)}`, {
        headers: { Authorization: `Bearer ${CF_API_TOKEN}` },
        signal: AbortSignal.timeout(6000)
      });
      if (res.status === 404) return { status: "missing", data: null };
      if (!res.ok) {
        if (attempt === 0) {
          await sleep(800);
          continue;
        }
        return { status: "error", data: null };
      }
      const text = await res.text();
      try {
        return { status: "ok", data: JSON.parse(text) };
      } catch {
        return { status: "ok", data: text };
      }
    } catch {
      if (attempt === 0) {
        await sleep(800);
        continue;
      }
      return { status: "error", data: null };
    }
  }
  return { status: "error", data: null };
}

async function kvPutJson(key, valueObj, ttlSeconds = KV_LOCK_TTL_SECONDS) {
  try {
    const res = await fetch(`${KV_BASE_URL}/${encodeURIComponent(key)}?expiration_ttl=${ttlSeconds}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${CF_API_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(valueObj),
      signal: AbortSignal.timeout(6000)
    });
    if (res.ok) {
      kvWritesCount++;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function fetchTmdb(url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(6500) });
      if (res.status === 429 && attempt === 0) {
        await sleep(1200);
        continue;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      if (attempt === 0) {
        await sleep(800);
        continue;
      }
      return null;
    }
  }
  return null;
}

function getAllCandidateTitles(details, isMovie) {
  const titles = new Set();
  if (isMovie) {
    if (details.title) titles.add(details.title);
    if (details.original_title) titles.add(details.original_title);
    for (const alt of details.alternative_titles?.titles || []) {
      if (alt.title) titles.add(alt.title);
    }
  } else {
    if (details.name) titles.add(details.name);
    if (details.original_name) titles.add(details.original_name);
    for (const alt of details.alternative_titles?.results || []) {
      if (alt.title) titles.add(alt.title);
    }
  }
  return [...titles].filter((t) => t && t.trim().length >= 2);
}

function buildWorkMatchContext(details, isMovie) {
  const dateStr = isMovie ? details?.release_date : details?.first_air_date;
  const year = dateStr && /^\d{4}/.test(dateStr) ? parseInt(dateStr.slice(0, 4), 10) : null;
  const countries = new Set();

  if (Array.isArray(details?.origin_country)) {
    for (const c of details.origin_country) {
      if (c) countries.add(String(c).toUpperCase());
    }
  }
  if (Array.isArray(details?.production_countries)) {
    for (const c of details.production_countries) {
      if (c?.iso_3166_1) countries.add(String(c.iso_3166_1).toUpperCase());
    }
  }

  let endYear = year;
  if (!isMovie && Number.isFinite(year)) {
    const candidateDates = [
      details?.last_air_date,
      details?.last_episode_to_air?.air_date,
      details?.next_episode_to_air?.air_date
    ];
    for (const d of candidateDates) {
      if (d && /^\d{4}/.test(d)) {
        const y = parseInt(d.slice(0, 4), 10);
        if (Number.isFinite(y) && y > endYear) endYear = y;
      }
    }
    if (details?.status === "Returning Series" || details?.in_production) {
      const currentYear = new Date().getUTCFullYear();
      if (currentYear > endYear) endYear = currentYear;
    }
  }

  return {
    isSeries: !isMovie,
    year: Number.isFinite(year) ? year : null,
    endYear: Number.isFinite(endYear) ? endYear : (Number.isFinite(year) ? year : null),
    originCountries: [...countries]
  };
}

function isFakeNoticeStream(stream, text) {
  if (!stream || !text) return true;
  if (!stream.url && !stream.infoHash) return true;

  const fakePatterns = [
    /not\s+released\s+yet/i,
    /no\s+digital\s+release/i,
    /nothing\s+to\s+stream/i,
    /once\s+releases\s+appear/i,
    /will\s+pick\s+it\s+up\s+automatically/i,
    /donate\s+to\s+meteor/i,
    /issues\s+affecting\s+addon/i,
    /no\s+streams\s+found/i
  ];
  return fakePatterns.some((rx) => rx.test(text));
}

function extractFullStreamText(stream) {
  if (!stream) return "";
  let decodedUrl = "";
  if (stream.url) {
    try {
      decodedUrl = decodeURIComponent(stream.url);
    } catch {
      decodedUrl = stream.url;
    }
  }
  const filename = stream.behaviorHints?.filename || "";
  return [stream.name, stream.title, stream.description, filename, decodedUrl]
    .filter((v) => v && String(v).trim())
    .join("\n");
}

function extractStreamSizeBytes(stream, text) {
  if (stream?.behaviorHints?.videoSize && Number(stream.behaviorHints.videoSize) > 0) {
    return Number(stream.behaviorHints.videoSize);
  }
  const sizeMatch = text.match(/([\d.]+)\s*(GB|GiB|MB|MiB)/i);
  if (sizeMatch) {
    const val = parseFloat(sizeMatch[1]);
    const unit = sizeMatch[2].toUpperCase();
    return unit.startsWith("G") ? val * 1024 * 1024 * 1024 : val * 1024 * 1024;
  }
  return 0;
}

function extractBasenameOnly(rawPathOrTitle) {
  if (!rawPathOrTitle) return "";
  const cleanStr = String(rawPathOrTitle).trim();
  const base = cleanStr.split(/[/\\]/).pop() || cleanStr;
  return base.trim();
}

function buildStreamSignature(stream, sizeBytes) {
  const roundedMb = sizeBytes > 0 ? Math.round(sizeBytes / (20 * 1024 * 1024)) * 20 : 0;

  let rawCandidate = extractBasenameOnly(stream?.behaviorHints?.filename || "");
  if (!rawCandidate) {
    const textLines = `${stream?.title || ""}\n${stream?.description || ""}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const videoLine = textLines.find((l) => /\.(?:mkv|mp4|avi|mov|ts|m2ts)(?:\s|$)/i.test(l));
    if (videoLine) {
      rawCandidate = extractBasenameOnly(videoLine);
    }
  }

  if (rawCandidate) {
    const normFile = rawCandidate
      .replace(/\.(?:mkv|mp4|avi|mov|ts|m2ts)$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .slice(0, 72);
    if (normFile.length >= 8) {
      return `file:${normFile}|mb:${roundedMb}`;
    }
  }

  if (stream?.infoHash) {
    return `hash:${String(stream.infoHash).toLowerCase().trim()}`;
  }

  const fallbackName = extractBasenameOnly(
    (stream?.title || stream?.description || stream?.name || "").split(/\r?\n/)[0]
  )
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 64);
  return `meta:${fallbackName}|mb:${roundedMb}`;
}

function cleanRawTitleBase(str) {
  if (!str) return "";
  let clean = String(str)
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06FF\u0400-\u04FF\u3040-\u30FF\u4E00-\u9FAF\uAC00-\uD7AF]+/g, " ")
    .trim();

  if (!clean) return "";
  if (/^the\s+/.test(clean)) {
    const withoutThe = clean.replace(/^the\s+/g, "").trim();
    if (withoutThe.length >= 2) clean = withoutThe;
  }
  return clean;
}

function normalizeTitleForCompare(str, context = null, returnMeta = false) {
  const buildResult = (text, contextMismatch = false) =>
    returnMeta ? { text, contextMismatch } : text;

  let clean = cleanRawTitleBase(str);
  if (!clean) return buildResult("", false);

  let contextMismatch = false;
  let prev;
  do {
    prev = clean;
    const suffixMatch = clean.match(/^(.*\S)\s+(19\d{2}|20\d{2}|us|usa|uk|gb|au|ca|nz)$/);
    if (!suffixMatch) break;

    const basePart = suffixMatch[1].trim();
    const token = suffixMatch[2];
    if (basePart.length < 2) break;

    const isYearToken = /^(?:19|20)\d{2}$/.test(token);
    if (isYearToken) {
      const tokenYear = parseInt(token, 10);
      if (context && Number.isFinite(context.year)) {
        const minValidYear = context.year - 1;
        const maxValidYear = (Number.isFinite(context.endYear) ? context.endYear : context.year) + 1;
        if (tokenYear >= minValidYear && tokenYear <= maxValidYear) {
          clean = basePart;
        } else {
          contextMismatch = true;
          break;
        }
      } else {
        clean = basePart;
      }
    } else {
      const isoCountry = COUNTRY_TOKEN_TO_ISO[token];
      if (context && Array.isArray(context.originCountries) && context.originCountries.length > 0) {
        if (isoCountry && context.originCountries.includes(isoCountry)) {
          clean = basePart;
        } else {
          contextMismatch = true;
          break;
        }
      } else {
        clean = basePart;
      }
    }
  } while (clean !== prev && clean.length >= 2);

  return buildResult(clean, contextMismatch);
}

function matchesTitleInStream(text, candidateTitles = [], isSeries = false, context = null) {
  const validTitles = candidateTitles.filter((t) => t && t.trim().length >= 2);
  if (validTitles.length === 0) return false;

  const normalizedCandidates = validTitles
    .map((title) => ({
      exactBase: cleanRawTitleBase(title),
      norm: normalizeTitleForCompare(title, context, false),
      subExactBase: title.includes(":") ? cleanRawTitleBase(title.split(":").slice(1).join(" ")) : "",
      subPart: title.includes(":") ? normalizeTitleForCompare(title.split(":").slice(1).join(" "), context, false) : ""
    }))
    .filter((c) => c.exactBase && c.exactBase.length >= 2);

  if (normalizedCandidates.length === 0) return false;

  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const segmentsToTest = lines.length > 0 ? lines : [String(text)];

  if (isSeries) {
    return segmentsToTest.some((seg) => {
      const epSplit = seg.split(/(?<![a-z0-9])(?:s0?\d{1,2}[\s._-]*e0?\d{1,4}(?:[\s._-]*-?[\s._-]*e0?\d{1,4})*|season\s*\d{1,2}|\d{1,2}x\d{1,4}|ep?\.?\s*0?\d{1,4})(?![a-z0-9])/i);
      const rawPrefix = (epSplit[0] || seg).replace(/^\[[^\]]+\]\s*/g, "");
      const exactPrefix = cleanRawTitleBase(rawPrefix);

      if (exactPrefix.length >= 2 && normalizedCandidates.some((cand) =>
        exactPrefix === cand.exactBase || exactPrefix.endsWith(` ${cand.exactBase}`) ||
        (cand.subExactBase.length >= 4 && (exactPrefix === cand.subExactBase || exactPrefix.endsWith(` ${cand.subExactBase}`)))
      )) {
        return true;
      }

      const prefixEval = normalizeTitleForCompare(rawPrefix, context, true);
      if (prefixEval.contextMismatch) return false;

      const normPrefix = prefixEval.text;
      if (!normPrefix || normPrefix.length < 2) return false;

      return normalizedCandidates.some((cand) => {
        if (normPrefix === cand.norm || normPrefix.endsWith(` ${cand.norm}`)) return true;
        if (cand.subPart.length >= 4 && (normPrefix === cand.subPart || normPrefix.endsWith(` ${cand.subPart}`))) {
          return true;
        }
        return false;
      });
    });
  }

  const releaseYear = context?.year;
  const splitRegex = Number.isFinite(releaseYear)
    ? new RegExp(`(?<![a-z0-9])(?:${releaseYear}|${releaseYear - 1}|${releaseYear - 2}|2160p|1080p|720p|480p|4k|uhd|web[\\s._-]*dl|webdl|web[\\s._-]*rip|webrip|blu[\\s._-]*ray|bdrip|brrip|remux|hdtv|x264|x265|hevc)(?![a-z0-9])`, "i")
    : /(?<![a-z0-9])(?:(?:19|20)\d{2}|2160p|1080p|720p|480p|4k|uhd|web[\s._-]*dl|webdl|web[\s._-]*rip|webrip|blu[\s._-]*ray|bdrip|brrip|remux|hdtv|x264|x265|hevc)(?![a-z0-9])/i;

  return segmentsToTest.some((seg) => {
    const movieSplit = seg.split(splitRegex);
    const rawMoviePrefix = (movieSplit[0] || "").replace(/^\[[^\]]+\]\s*/g, "");
    const exactMoviePrefix = cleanRawTitleBase(rawMoviePrefix);
    if (!exactMoviePrefix || exactMoviePrefix.length < 2) return false;

    if (normalizedCandidates.some((cand) =>
      exactMoviePrefix === cand.exactBase || exactMoviePrefix.endsWith(` ${cand.exactBase}`) ||
      (cand.subExactBase.length >= 4 && (exactMoviePrefix === cand.subExactBase || exactMoviePrefix.endsWith(` ${cand.subExactBase}`)))
    )) {
      return true;
    }

    const moviePrefixEval = normalizeTitleForCompare(rawMoviePrefix, context, true);
    if (moviePrefixEval.contextMismatch) return false;

    const normMoviePrefix = moviePrefixEval.text;
    if (!normMoviePrefix || normMoviePrefix.length < 2) return false;

    return normalizedCandidates.some((cand) =>
      normMoviePrefix === cand.norm || normMoviePrefix.endsWith(` ${cand.norm}`) ||
      (cand.subPart.length >= 4 && (normMoviePrefix === cand.subPart || normMoviePrefix.endsWith(` ${cand.subPart}`)))
    );
  });
}

function matchesMovieYearStrict(text, releaseYear, requireYear = false, isAsianOrKorean = false) {
  if (!releaseYear || !text) return !requireYear;
  const targetYear = Number(releaseYear);
  if (!targetYear) return !requireYear;

  const yearsFound = String(text).match(/(?<![0-9])(?:19[5-9]\d|20[0-3]\d)(?![0-9])/g);
  if (!yearsFound || yearsFound.length === 0) return !requireYear;

  // السماح بفارق سنتين للأفلام الكورية والآسيوية بسبب عروض المهرجانات السابقة للعرض التجاري
  const minAllowedYear = isAsianOrKorean ? targetYear - 2 : targetYear - 1;
  return yearsFound.some((rawMatch) => {
    const numY = Number(rawMatch);
    return numY >= minAllowedYear && numY <= targetYear;
  });
}

function matchesMovieDigitalRelease(text, releaseYear, sizeBytes, movieTitles = [], isUnreleased = false, context = null, isAsianOrKorean = false) {
  if (!text) return false;
  if (sizeBytes > 0 && sizeBytes < 900 * 1024 * 1024) return false;

  const camNoise = /(?<![a-z0-9])(?:cam|hdcam|camrip|cam[\s._-]*rip|hqcam|newcam|clean[\s._-]*cam|hdts|tsrip|telesync|tele[\s._-]*sync|telecine|scr|screener|dvdscr|workprint|line[\s._-]*audio|clean[\s._-]*audio|mic[\s._-]*dubbed|soundtrack|ost|album|flac|mp3|trailer|teaser|sample|preview)(?![a-z0-9])|(?<![a-z0-9])ts[\s._-]+(?:1080p|720p|480p|x264|x265|hevc|aac|ac3|rip)(?![a-z0-9])|трейлер/i;
  if (camNoise.test(text)) return false;

  if (!matchesTitleInStream(text, movieTitles, false, context)) return false;

  // عدم اشتراط وجود السنة في اسم الملف للأفلام الكورية والآسيوية
  const requireYear = !isAsianOrKorean && (isUnreleased || Number(releaseYear) >= 2024);
  if (!matchesMovieYearStrict(text, releaseYear, requireYear, isAsianOrKorean)) return false;

  const directDigital = [
    /(?<![a-z0-9])web[\s._-]*dl(?![a-z0-9])/i,
    /(?<![a-z0-9])webdl(?![a-z0-9])/i,
    /(?<![a-z0-9])web[\s._-]*rip(?![a-z0-9])/i,
    /(?<![a-z0-9])webrip(?![a-z0-9])/i,
    /(?<![a-z0-9])(?:hd|vod)[\s._-]*rip(?![a-z0-9])/i,
    /(?<![a-z0-9])(?:uhd[\s._-]*)?blu[\s._-]*ray(?![a-z0-9])/i,
    /(?<![a-z0-9])(?:bd|br)[\s._-]*rip(?![a-z0-9])/i,
    /(?<![a-z0-9])(?:bd[\s._-]*)?remux(?![a-z0-9])/i
  ];
  if (directDigital.some((rx) => rx.test(text))) return true;

  const hasTechQuality = /(?<![a-z0-9])(?:2160p|1080p|720p|4k|uhd|x264|x265|h264|h265|hevc|av1|hdr|dv|dolby[\s._-]*vision|ddp|eac3|truehd|dts)(?![a-z0-9])/i.test(text);
  if (hasTechQuality) {
    return /(?<![a-z0-9])(?:amzn|netflix|dsnp|disney\+|atvp|hmax|hulu|pcok|peacock|pmtp|paramount\+|itunes|vudu)(?![a-z0-9])/i.test(text);
  }
  return false;
}

function isOfficialRetailDigitalRelease(text) {
  if (!text) return false;
  const hasRetailPlatform =
    /(?<![a-z0-9])(?:amzn|netflix|dsnp|disney\+|atvp|hmax|hulu|pcok|peacock|pmtp|paramount\+|itunes|vudu)(?![a-z0-9])/i.test(text) ||
    /(?<![a-z0-9])(?:ma|nf)[\s._-]+(?:web[\s._-]*dl|webdl|web[\s._-]*rip|webrip)(?![a-z0-9])/i.test(text);

  const hasRetailDiscOr4kWeb =
    /(?<![a-z0-9])(?:uhd[\s._-]*)?blu[\s._-]*ray(?![a-z0-9])/i.test(text) ||
    /(?<![a-z0-9])(?:bd[\s._-]*)?remux(?![a-z0-9])/i.test(text) ||
    (/(?<![a-z0-9])(?:2160p|4k|uhd)(?![a-z0-9])/i.test(text) && /(?<![a-z0-9])(?:web[\s._-]*dl|webdl)(?![a-z0-9])/i.test(text));

  return hasRetailPlatform || hasRetailDiscOr4kWeb;
}

function isBatchOrArchivePack(text) {
  if (!text) return false;
  if (/(?<![a-z0-9])(?:batch|complete[\s._-]*(?:series|collection|anime)|anthology|boxset|box[\s._-]*set|all[\s._-]*episodes|ova[\s._-]*collection)(?![a-z0-9])/i.test(text)) {
    return true;
  }
  const rangeMatches = [...String(text).matchAll(/(?<![a-z0-9])0?(\d{1,3})\s*[-~]\s*0?(\d{2,4})(?![0-9]|p|bit|fps)/gi)];
  for (const m of rangeMatches) {
    const start = parseInt(m[1], 10);
    const end = parseInt(m[2], 10);
    if (start >= 1 && end - start >= 24) {
      return true;
    }
  }
  return false;
}

function isFullSeasonPackText(title, season, totalSeasonEps = null) {
  if (!title) return false;
  if (!totalSeasonEps || Number(totalSeasonEps) < 2) return false;
  const s = Number(season);
  const sFlex = s < 10 ? `(?:0?${s})` : `${s}`;
  const endRangePattern = Number(totalSeasonEps) < 10 ? `0?${Number(totalSeasonEps)}` : `${Number(totalSeasonEps)}`;

  return new RegExp(`(?<![a-z0-9])(?:s${sFlex}|season\\s*${sFlex})[\\s._-]*e?0?1[\\s._~-]+e?${endRangePattern}(?![0-9])`, "i").test(title);
}

function matchesEpisodePattern(title, season, episode, absoluteEpisode = null, seriesTitles = [], sizeBytes = 0, isAnime = false, context = null, isUnreleased = true) {
  if (!title) return false;
  if (/(?<![a-z0-9])(?:sample|trailer|teaser|preview|soundtrack|ost|album|flac|mp3|360p|240p)(?![a-z0-9])|\.avi(?![a-z0-9])|трейлер/i.test(title)) {
    return false;
  }
  if (isBatchOrArchivePack(title)) {
    return false;
  }

  // حظر نسخ Blu-Ray / BDRip / [BD] للحلقات التي لم تُعرض بعد (air_date > today)
  if (isUnreleased && /(?<![a-z0-9])(?:blu[\s._-]*ray|bluray|bd[\s._-]*rip|bdrip|br[\s._-]*rip|brrip|bdmv|bd[\s._-]*remux|bd)(?![a-z0-9])/i.test(title)) {
    return false;
  }

  const hasVideo = /(?<![a-z0-9])(?:2160p|1080p|720p|480p|4k|web[\s._-]*dl|webdl|web[\s._-]*rip|webrip|blu[\s._-]*ray|hdtv|x264|x265|h264|h265|hevc|avc|10bit|aac|ddp|eac3)(?![a-z0-9])|\.(?:mkv|mp4)(?![a-z0-9])/i;
  if (!hasVideo.test(title) && sizeBytes < 120 * 1024 * 1024) return false;
  if (!matchesTitleInStream(title, seriesTitles, true, context)) return false;

  const s = Number(season);
  const e = Number(episode);
  const sFlex = s < 10 ? `(?:0?${s})` : `${s}`;
  const eFlex = e < 10 ? `(?:0?${e})` : `${e}`;
  const prevEpFlex = e > 1 ? (e - 1 < 10 ? `(?:0?${e - 1})` : `${e - 1}`) : null;

  const patterns = [
    new RegExp(`(?<![a-z0-9])(?:s${sFlex}[\\s._-]*e${eFlex}|${sFlex}x${eFlex})(?![0-9]|p|bit)`, "i"),
    new RegExp(`(?<![a-z0-9])s${sFlex}(?:\\s*-\\s*|[-._\\s]+)e${eFlex}(?![0-9]|p|bit|x)`, "i"),
    new RegExp(`(?<![a-z0-9])(?:season|part|cour)\\s*${sFlex}(?:\\s*-\\s*|[-._\\s]+)(?:ep?\\s*|episode\\s*)${eFlex}(?![0-9]|p|bit)`, "i"),
    new RegExp(`(?<![a-z0-9])s${sFlex}[\\s._-]*e${eFlex}[\\s._-]*e?0?${e + 1}(?![0-9])`, "i"),
    new RegExp(`(?<![a-z0-9])(?:s${sFlex}|season\\s*${sFlex})[\\s._-]*e?0?1[\\s._~-]+e?${eFlex}(?![0-9])`, "i")
  ];
  if (prevEpFlex) {
    patterns.push(new RegExp(`(?<![a-z0-9])s${sFlex}[\\s._-]*e${prevEpFlex}[\\s._-]*e?${eFlex}(?![0-9]|p|bit)`, "i"));
  }
  if (isAnime && s === 1) {
    patterns.push(new RegExp(`(?:(?<![a-z0-9])(?:ep|episode)\\s*${eFlex}(?![0-9])|(?<![a-z0-9])e${eFlex}(?![0-9]|p|bit)|#${eFlex}(?![0-9])|第?${eFlex}話)`, "i"));
  }
  if (isAnime && absoluteEpisode && Number(absoluteEpisode) > 0) {
    const abs = Number(absoluteEpisode);
    patterns.push(new RegExp(`(?:(?<![a-z0-9])(?:ep|episode)\\s*${abs}(?![0-9])|(?<![a-z0-9])e${abs}(?![0-9]|p|bit)|#${abs}(?![0-9])|第?${abs}話)`, "i"));
  }
  return patterns.some((rx) => rx.test(title));
}

async function fetchSourceStreamsWithRetry(src, endpoint) {
  const url = `${src.base}${endpoint}`;
  const timeoutMs = src.timeoutMs || 14000;
  const maxAttempts = 2;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "User-Agent": "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X)" }
      });
      if (res.status === 429) {
        if (attempt + 1 < maxAttempts) {
          await sleep(1500);
          continue;
        }
        sourceStats[src.name].rateLimited++;
        sourceStats[src.name].errors++;
        return null;
      }
      if (!res.ok) {
        if (attempt + 1 < maxAttempts && res.status >= 500) {
          await sleep(1000);
          continue;
        }
        sourceStats[src.name].errors++;
        return null;
      }
      const data = await res.json();
      sourceStats[src.name].ok++;
      return Array.isArray(data?.streams) ? data.streams : [];
    } catch (err) {
      if (err && (err.name === "TimeoutError" || err.name === "AbortError")) {
        sourceStats[src.name].timeouts++;
        sourceStats[src.name].errors++;
        return null;
      }
      if (attempt + 1 < maxAttempts) {
        await sleep(1000);
        continue;
      }
      sourceStats[src.name].errors++;
      return null;
    }
  }
  return null;
}

async function checkStreams({ imdbId, type, releaseYear, candidateTitles, isUnreleased, isAsianOrKorean = false, season, episode, absoluteEpisode, isAnime, totalSeasonEps, matchContext }) {
  if (!imdbId || EARLY_SOURCES.length === 0) {
    return { found: false, isSeasonPack: false, matchCount: 0, officialRetailCount: 0, hadSourceError: false };
  }

  const endpoints = type === "series"
    ? [`/stream/series/${imdbId}:${season}:${episode}.json`, ...(isAnime && absoluteEpisode && season > 1 ? [`/stream/series/${imdbId}:1:${absoluteEpisode}.json`] : [])]
    : [`/stream/movie/${imdbId}.json`];

  const minSeriesBytes = 100 * 1024 * 1024;
  const maxBytes = type === "series" ? 120 * 1024 * 1024 * 1024 : 65 * 1024 * 1024 * 1024;

  let hadSourceError = false;
  const distinctSignatures = new Set();
  const packSignatures = new Set();
  const officialRetailSignatures = new Set();

  const tasks = [];
  for (const src of EARLY_SOURCES) {
    for (const ep of endpoints) {
      tasks.push(
        (async () => {
          const streams = await fetchSourceStreamsWithRetry(src, ep);
          if (streams === null) {
            hadSourceError = true;
            return;
          }
          if (streams.length === 0) return;

          for (const stream of streams) {
            const text = extractFullStreamText(stream);
            if (isFakeNoticeStream(stream, text)) continue;

            const sizeBytes = extractStreamSizeBytes(stream, text);
            if (sizeBytes > maxBytes) continue;

            if (type === "series") {
              if (sizeBytes > 0 && sizeBytes < minSeriesBytes) continue;
              if (/(?<![a-z0-9])(?:cam|hdts|tsrip|telesync|hdcam|screener|workprint|telecine|hdrip)(?![a-z0-9])/i.test(text)) continue;
              if (matchesEpisodePattern(text, season, episode, absoluteEpisode, candidateTitles, sizeBytes, isAnime, matchContext, Boolean(isUnreleased))) {
                const sig = buildStreamSignature(stream, sizeBytes);
                distinctSignatures.add(sig);
                if (isFullSeasonPackText(text, season, totalSeasonEps)) {
                  packSignatures.add(sig);
                }
              }
            } else if (matchesMovieDigitalRelease(text, releaseYear, sizeBytes, candidateTitles, isUnreleased, matchContext, isAsianOrKorean)) {
              const sig = buildStreamSignature(stream, sizeBytes);
              distinctSignatures.add(sig);
              if (isOfficialRetailDigitalRelease(text)) {
                officialRetailSignatures.add(sig);
              }
            }
          }
        })()
      );
    }
  }

  await Promise.allSettled(tasks);

  const requiredMatches = type === "movie" ? MIN_MOVIE_MATCHES : MIN_SERIES_MATCHES;
  const matchCount = distinctSignatures.size;
  const officialRetailCount = officialRetailSignatures.size;
  const found = matchCount >= requiredMatches;
  const isSeasonPack = packSignatures.size >= MIN_SERIES_MATCHES;

  return { found, isSeasonPack, matchCount, officialRetailCount, hadSourceError };
}

async function scanMovie(movieId, todayStr, recentDigitalCutoffStr) {
  const lockKey = `${LOCK_NAMESPACE}:movie:${movieId}`;
  const lockState = await kvGetState(lockKey);

  if (lockState.status === "error") return { scanned: false, reason: "kv_read_error" };

  const existingLock = lockState.data;
  if (existingLock && existingLock.filterVer === MOVIE_FILTER_VER && existingLock.isNewDigital) {
    return { scanned: false, reason: "already_new_digital" };
  }

  const details = await fetchTmdb(
    `https://api.themoviedb.org/3/movie/${movieId}?api_key=${TMDB_API_KEY}&language=en-US&append_to_response=release_dates,external_ids,alternative_titles`
  );
  if (!details) return { scanned: false };

  const imdbId = details.external_ids?.imdb_id;
  if (!imdbId) return { scanned: false };

  let earliestDigitalDate = "";
  for (const country of details.release_dates?.results || []) {
    for (const rel of country.release_dates || []) {
      const d = rel.release_date ? rel.release_date.split("T")[0] : "";
      if (d && d <= todayStr && (rel.type === 4 || rel.type === 5 || rel.type === 6)) {
        if (!earliestDigitalDate || d < earliestDigitalDate) {
          earliestDigitalDate = d;
        }
      }
    }
  }

  const hasHomeRelease = Boolean(earliestDigitalDate);
  if (hasHomeRelease && earliestDigitalDate < recentDigitalCutoffStr) {
    return { scanned: false, reason: "old_home_release" };
  }

  const origLang = (details.original_language || "").toLowerCase();
  const isAsianOrKorean = ASIAN_LANGS.has(origLang);
  const releaseYear = details.release_date ? parseInt(details.release_date.split("-")[0], 10) : 2026;
  const isUnreleased = Boolean(details.release_date && details.release_date > todayStr);

  const daysSinceRelease = details.release_date && details.release_date <= todayStr
    ? (new Date(todayStr + "T00:00:00Z") - new Date(details.release_date + "T00:00:00Z")) / 86400000
    : -1;

  const candidateTitles = getAllCandidateTitles(details, true);
  const matchContext = buildWorkMatchContext(details, true);

  const check = await checkStreams({
    imdbId,
    type: "movie",
    releaseYear,
    candidateTitles,
    isUnreleased,
    isAsianOrKorean,
    matchContext
  });

  if (check.found) {
    // الأفلام الصادرة منذ أكثر من 45 يوماً (مثل أفلام 2024-2025 الكورية) أو ذات البصمات الرسمية تُصنّف كـ "جديد رقمي"
    const isOlderReleasedMovieDigital = daysSinceRelease >= 45;
    const isOfficialDigitalDrop = check.officialRetailCount >= 2 || check.matchCount >= 3 || isOlderReleasedMovieDigital;
    const isNewDigital = (hasHomeRelease && earliestDigitalDate >= recentDigitalCutoffStr) || isOfficialDigitalDrop;

    const alreadyLockedSameEarly =
      existingLock &&
      existingLock.filterVer === MOVIE_FILTER_VER &&
      !existingLock.isNewDigital &&
      !isNewDigital;

    if (alreadyLockedSameEarly) {
      return { scanned: true, leak: false, reason: "unchanged_early_leak" };
    }

    const upgradedFromEarly = Boolean(existingLock && !existingLock.isNewDigital && isNewDigital);
    const label = isNewDigital ? "جديد رقمي" : "نسخة مبكرة";
    const payload = {
      label,
      pillColor: isNewDigital ? "10b981" : "f43f5e",
      textColor: isNewDigital ? "10b981" : "f43f5e",
      isDynamicEarly: true,
      isNewDigital,
      consensusCount: check.matchCount,
      officialRetailCount: check.officialRetailCount,
      detectedAt: new Date().toISOString(),
      filterVer: MOVIE_FILTER_VER
    };
    await kvPutJson(lockKey, payload);
    const title = details.title || details.original_title || `Movie #${movieId}`;
    const tag = upgradedFromEarly ? "UPGRADED -> NEW DIGITAL" : (isNewDigital ? "NEW DIGITAL" : "EARLY LEAK");
    console.log(`🎯 DETECTED [Movie - ${tag} | files=${check.matchCount}, retail=${check.officialRetailCount}]: ${title} (${releaseYear})`);
    return { scanned: true, leak: true };
  }

  return { scanned: true, leak: false };
}

async function scanSeries(tvId, todayStr, past3DaysStr, maxDateStr) {
  const details = await fetchTmdb(
    `https://api.themoviedb.org/3/tv/${tvId}?api_key=${TMDB_API_KEY}&language=en-US&append_to_response=external_ids,alternative_titles`
  );
  if (!details || details.status === "Ended" || details.status === "Canceled") return { scanned: false };

  const imdbId = details.external_ids?.imdb_id;
  if (!imdbId) return { scanned: false };

  const lastEp = details.last_episode_to_air;
  const nextEp = details.next_episode_to_air;

  let season = null;
  let startEp = null;

  if (nextEp && nextEp.air_date && nextEp.air_date > todayStr && nextEp.air_date <= maxDateStr) {
    season = Number(nextEp.season_number);
    startEp = Number(nextEp.episode_number);
  } else if (lastEp && lastEp.air_date && lastEp.air_date >= past3DaysStr && lastEp.air_date <= todayStr) {
    // التقاط تسريبات المواسم الكاملة عند عرض الحلقة الأولى اليوم أو خلال آخر 3 أيام حتى لو لم تُضاف تواريخ باقي الحلقات في TMDB
    const sNum = Number(lastEp.season_number);
    const sObj = (details.seasons || []).find((s) => Number(s.season_number) === sNum);
    const totEps = sObj && sObj.episode_count > 0 ? Number(sObj.episode_count) : null;
    if (totEps && Number(lastEp.episode_number) < totEps) {
      season = sNum;
      startEp = Number(lastEp.episode_number) + 1;
    }
  }

  if (!season || !startEp || season < 1 || startEp < 1) {
    return { scanned: false };
  }

  const seasonLockKey = `${LOCK_NAMESPACE}:tv:${tvId}:s${season}:range`;
  const lockState = await kvGetState(seasonLockKey);

  if (lockState.status === "error") return { scanned: false, reason: "kv_read_error" };

  const existingLock = lockState.data;
  if (existingLock && existingLock.isFullSeason && existingLock.seriesLockVer === SERIES_LOCK_VER) {
    return { scanned: false, reason: "full_season_locked" };
  }

  const seasonObj = (details.seasons || []).find((s) => Number(s.season_number) === season);
  const totalSeasonEps = seasonObj && seasonObj.episode_count > 0 ? Number(seasonObj.episode_count) : null;
  const isAnime = details.original_language === "ja" && Array.isArray(details.genres) && details.genres.some((g) => g.id === 16);
  const matchContext = buildWorkMatchContext(details, false);

  let priorEps = 0;
  if (isAnime) {
    for (const s of details.seasons || []) {
      if (s.season_number > 0 && s.season_number < season) priorEps += s.episode_count || 0;
    }
  }

  const candidateTitles = getAllCandidateTitles(details, false);
  const firstCheck = await checkStreams({
    imdbId,
    type: "series",
    candidateTitles,
    isUnreleased: true,
    season,
    episode: startEp,
    absoluteEpisode: isAnime && priorEps > 0 ? priorEps + startEp : null,
    isAnime,
    totalSeasonEps,
    matchContext
  });

  // عدم حذف القفل الحالي أبداً عند فشل الفحص أو التقييد اللحظي؛ انتهاء الصلاحية يتم في worker.js بعد البث الرسمي
  if (!firstCheck.found) {
    return { scanned: true, leak: false };
  }

  const hasValidExisting = existingLock && existingLock.seriesLockVer === SERIES_LOCK_VER && Number(existingLock.season) === season;
  const oldStartEp = hasValidExisting && existingLock.startEp ? Number(existingLock.startEp) : startEp;
  const oldMaxEp = hasValidExisting && existingLock.maxEp ? Number(existingLock.maxEp) : startEp;
  const oldIsFull = Boolean(hasValidExisting && existingLock.isFullSeason);

  const origStartEp = Math.min(oldStartEp, startEp);
  const canBeFullSeason = Boolean(totalSeasonEps && totalSeasonEps >= 2);
  let highestEp = startEp;
  let packFound = firstCheck.isSeasonPack;

  if (!packFound) {
    const cap = totalSeasonEps ? Math.min(totalSeasonEps, startEp + 16) : startEp + 12;
    for (let ep = startEp + 1; ep <= cap; ep++) {
      const nextRes = await checkStreams({
        imdbId,
        type: "series",
        candidateTitles,
        isUnreleased: true,
        season,
        episode: ep,
        absoluteEpisode: isAnime && priorEps > 0 ? priorEps + ep : null,
        isAnime,
        totalSeasonEps,
        matchContext
      });
      if (!nextRes.found) break;
      highestEp = ep;
      if (nextRes.isSeasonPack) {
        packFound = true;
        break;
      }
    }
  }

  const isFullSeason = Boolean(oldIsFull || (canBeFullSeason && (packFound || highestEp >= totalSeasonEps)));
  const finalMaxEp = isFullSeason && totalSeasonEps
    ? Math.max(oldMaxEp, totalSeasonEps)
    : Math.max(oldMaxEp, highestEp);

  let label = `حلقة ${origStartEp} مبكرة`;
  if (isFullSeason) {
    label = origStartEp === 1
      ? "الموسم كامل مبكراً"
      : (origStartEp >= finalMaxEp ? `حلقة ${finalMaxEp} مبكرة` : `حلقات ${origStartEp}-${finalMaxEp} مبكرة`);
  } else if (finalMaxEp > origStartEp) {
    label = `حلقات ${origStartEp}-${finalMaxEp} مبكرة`;
  }

  const title = details.name || details.original_name || `Series #${tvId}`;

  const hasChanged =
    !hasValidExisting ||
    existingLock.label !== label ||
    Number(existingLock.startEp) !== origStartEp ||
    Number(existingLock.maxEp) !== finalMaxEp ||
    Boolean(existingLock.isFullSeason) !== isFullSeason;

  if (hasChanged) {
    const payload = {
      label,
      pillColor: "f43f5e",
      textColor: "f43f5e",
      isDynamicEarly: true,
      season,
      startEp: origStartEp,
      maxEp: finalMaxEp,
      isFullSeason,
      consensusCount: firstCheck.matchCount,
      seriesLockVer: SERIES_LOCK_VER,
      detectedAt: existingLock?.detectedAt || new Date().toISOString()
    };
    await kvPutJson(seasonLockKey, payload);
    console.log(`🎯 LEAK SAVED [Series | ${firstCheck.matchCount} file(s)]: ${title} -> ${label}`);
  }

  return { scanned: true, leak: true };
}

async function runPool(items, concurrency, workerFn) {
  let idx = 0;
  const results = [];
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async (_, workerIdx) => {
    await sleep(workerIdx * 150); // توزيع البداية لتفادي التقييد اللحظي 429
    while (idx < items.length) {
      const current = idx++;
      results[current] = await workerFn(items[current]);
      await sleep(120);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const t0 = Date.now();
  const now = new Date();
  const startedAt = now.toISOString();
  const today = startedAt.split("T")[0];
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString().split("T")[0];
  const next90Days = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
  const next30Days = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
  const past180Days = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
  const past21Days = new Date(now.getTime() - 21 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
  const past3Days = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
  const next21Days = new Date(now.getTime() + 21 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];

  console.log(`🚀 Starting Nuvio Cloud Leak & New Digital Scan (v9.2.0 | Sources: ${EARLY_SOURCES.map((s) => s.name).join(", ")}) at ${startedAt}...`);

  const urls = [
    // أفلام قادمة عالمياً (90 يوماً)
    ...[1, 2, 3, 4].map((p) => ({
      type: "movie",
      url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_API_KEY}&primary_release_date.gte=${tomorrow}&primary_release_date.lte=${next90Days}&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&sort_by=popularity.desc&page=${p}`
    })),
    // أفلام السينما العالمية في آخر 180 يوماً
    ...[1, 2, 3, 4].map((p) => ({
      type: "movie",
      url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_API_KEY}&with_release_type=2|3&release_date.gte=${past180Days}&release_date.lte=${today}&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&sort_by=popularity.desc&page=${p}`
    })),
    // أفلام رقمية حديثة في آخر 21 يوماً
    ...[1, 2, 3].map((p) => ({
      type: "movie",
      url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_API_KEY}&with_release_type=4|5|6&release_date.gte=${past21Days}&release_date.lte=${today}&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&sort_by=popularity.desc&page=${p}`
    })),
    // مسار موسّع للأفلام الكورية (2024 - 2026) بالأكثر شعبية
    ...[1, 2, 3, 4, 5].map((p) => ({
      type: "movie",
      url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_API_KEY}&with_original_language=ko&primary_release_date.gte=2024-01-01&primary_release_date.lte=${next30Days}&sort_by=popularity.desc&page=${p}`
    })),
    // مسار أحدث الإصدارات الكورية زمنياً
    ...[1, 2].map((p) => ({
      type: "movie",
      url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_API_KEY}&with_original_language=ko&primary_release_date.gte=${past180Days}&primary_release_date.lte=${today}&sort_by=primary_release_date.desc&page=${p}`
    })),
    // مسار موسّع للأفلام الآسيوية (ياباني/صيني/تايلندي 2024 - 2026)
    ...[1, 2, 3].map((p) => ({
      type: "movie",
      url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_API_KEY}&with_original_language=ja|zh|cn|th&primary_release_date.gte=2024-01-01&primary_release_date.lte=${today}&sort_by=popularity.desc&page=${p}`
    })),
    // مسلسلات تعرض حالياً (منذ 3 أيام) أو قادمة خلال 21 يوماً
    ...[1, 2, 3].map((p) => ({
      type: "series",
      url: `https://api.themoviedb.org/3/discover/tv?api_key=${TMDB_API_KEY}&air_date.gte=${past3Days}&air_date.lte=${next21Days}&without_original_language=${EXCLUDED_INDIAN_LANGS_PARAM}&without_genres=10763,10764,10767&sort_by=popularity.desc&page=${p}`
    })),
    // مسار مخصص للمسلسلات الكورية والأنمي (منذ 3 أيام وحتى 21 يوماً قادمة)
    ...[1, 2].map((p) => ({
      type: "series",
      url: `https://api.themoviedb.org/3/discover/tv?api_key=${TMDB_API_KEY}&with_original_language=ko|ja&air_date.gte=${past3Days}&air_date.lte=${next21Days}&without_genres=10763,10764,10767&sort_by=popularity.desc&page=${p}`
    }))
  ];

  const lists = await Promise.all(urls.map(async (u) => ({ type: u.type, data: await fetchTmdb(u.url) })));

  const movieIds = new Set();
  const seriesIds = new Set();
  for (const entry of lists) {
    for (const item of entry.data?.results || []) {
      if (!item || !item.id || EXCLUDED_INDIAN_LANGS.has(item.original_language)) continue;
      if (entry.type === "movie") movieIds.add(item.id);
      else seriesIds.add(item.id);
    }
  }

  console.log(`📋 Collected ${movieIds.size} unique movies & ${seriesIds.size} unique series to check.`);

  const movieResults = await runPool([...movieIds], 3, (id) => scanMovie(id, today, past21Days));
  const seriesResults = await runPool([...seriesIds], 3, (id) => scanSeries(id, today, past3Days, next21Days));

  const all = [...movieResults, ...seriesResults].filter(Boolean);
  const scannedCount = all.filter((r) => r.scanned).length;
  const leaksCount = all.filter((r) => r.leak).length;
  const finishedAt = new Date().toISOString();
  const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(1));

  const totalOk = Object.values(sourceStats).reduce((acc, s) => acc + s.ok, 0);
  const totalErrors = Object.values(sourceStats).reduce((acc, s) => acc + s.errors, 0);
  const allSourcesFailed = EARLY_SOURCES.length > 0 && totalOk === 0 && totalErrors > 0;

  const heartbeatKey = `${LOCK_NAMESPACE}:scanner:heartbeat`;
  const prevHbState = await kvGetState(heartbeatKey);
  const prevConsecutive = prevHbState.status === "ok" ? Number(prevHbState.data?.consecutiveAllFailed || 0) : 0;
  const consecutiveAllFailed = allSourcesFailed ? prevConsecutive + 1 : 0;

  await kvPutJson(
    heartbeatKey,
    {
      version: "9.2.0",
      startedAt,
      finishedAt,
      ranAt: finishedAt,
      elapsedSec,
      scannedCount,
      leaksCount,
      kvWritesCount,
      sources: sourceStats,
      allSourcesFailed,
      consecutiveAllFailed
    },
    SCANNER_HEARTBEAT_TTL_SECONDS
  );

  console.log(`📊 Source Stats: ${JSON.stringify(sourceStats)}`);
  console.log(`✅ Scan finished in ${elapsedSec}s | Scanned: ${scannedCount} | Detected: ${leaksCount} | KV Writes: ${kvWritesCount}`);

  if (consecutiveAllFailed >= 2) {
    console.error(`❌ CRITICAL: All stream sources failed for ${consecutiveAllFailed} consecutive runs.`);
    process.exit(1);
  }
}

main();
