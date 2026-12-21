import { extractIsoDate } from "./cinemeta-client.mjs";

const TVMAZE_LOOKUP_CACHE_TTL = 7 * 86400; // 7 days on Cloudflare edge cache (zero KV writes)
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 60_000;

const circuitState = {
  consecutiveFailures: 0,
  openUntil: 0
};

export function resetTvMazeCircuitBreaker() {
  circuitState.consecutiveFailures = 0;
  circuitState.openUntil = 0;
}

export function getTvMazeCircuitBreakerState(nowMs = Date.now()) {
  const isOpen = circuitState.openUntil > nowMs;
  return {
    isOpen,
    consecutiveFailures: circuitState.consecutiveFailures,
    openUntil: circuitState.openUntil,
    remainingMs: isOpen ? circuitState.openUntil - nowMs : 0
  };
}

function recordCircuitSuccess() {
  circuitState.consecutiveFailures = 0;
  circuitState.openUntil = 0;
}

function recordCircuitFailure(nowMs = Date.now(), cooldownMs = CIRCUIT_COOLDOWN_MS) {
  circuitState.consecutiveFailures += 1;
  if (circuitState.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    circuitState.openUntil = nowMs + cooldownMs;
  }
}

const LANG_NAME_TO_ISO = {
  english: "en",
  japanese: "ja",
  chinese: "zh",
  mandarin: "zh",
  cantonese: "zh",
  korean: "ko",
  arabic: "ar",
  spanish: "es",
  french: "fr",
  german: "de",
  italian: "it",
  turkish: "tr",
  thai: "th",
  hindi: "hi",
  russian: "ru",
  portuguese: "pt"
};

export function stripHtmlTags(value) {
  if (typeof value !== "string" || !value) return "";
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeTitleForMatch(value) {
  if (typeof value !== "string" || !value) return "";
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u0027\u2018\u2019\u0060\u00B4]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractYear(dateStr) {
  const iso = extractIsoDate(dateStr);
  if (!iso) return null;
  const y = Number(iso.slice(0, 4));
  return Number.isInteger(y) && y >= 1900 ? y : null;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now(), maxWaitMs = 1500) {
  if (headerValue === null || headerValue === undefined) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;

  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(maxWaitMs, Math.max(250, Math.round(sec * 1000)));
  }

  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - nowMs;
    if (delta <= 0) return 250;
    return Math.min(maxWaitMs, Math.max(250, delta));
  }

  return null;
}

export function collectAlternativeTitles(details) {
  if (!details || typeof details !== "object") return [];

  const buckets = {
    primary: [],
    preferredAlt: [],
    otherAlt: []
  };

  if (typeof details.original_name === "string" && details.original_name.trim()) {
    buckets.primary.push(details.original_name.trim());
  }
  if (typeof details.name === "string" && details.name.trim()) {
    buckets.primary.push(details.name.trim());
  }

  const altList = Array.isArray(details.alternative_titles?.results)
    ? details.alternative_titles.results
    : (Array.isArray(details.alternative_titles) ? details.alternative_titles : []);

  const preferredRegions = new Set(["US", "GB", "CN", "TW", "HK", "KR", "JP"]);
  for (const entry of altList) {
    const title = typeof entry === "string" ? entry.trim() : String(entry?.title || "").trim();
    if (title.length < 2) continue;
    const region = String(entry?.iso_3166_1 || "").toUpperCase();
    const type = String(entry?.type || "").toLowerCase();
    const isLatin = /[a-z]/i.test(title);
    if (preferredRegions.has(region) || type.includes("roman") || type.includes("english") || isLatin) {
      buckets.preferredAlt.push(title);
    } else {
      buckets.otherAlt.push(title);
    }
  }

  const translations = Array.isArray(details.translations?.translations)
    ? details.translations.translations
    : [];
  for (const tr of translations) {
    const tName = typeof tr?.data?.name === "string" ? tr.data.name.trim() : "";
    if (tName.length < 2) continue;
    const lang = String(tr?.iso_639_1 || "").toLowerCase();
    if (lang === "en" || lang === "zh" || lang === "ko" || lang === "ja") {
      buckets.preferredAlt.push(tName);
    } else {
      buckets.otherAlt.push(tName);
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const group of [buckets.primary, buckets.preferredAlt, buckets.otherAlt]) {
    for (const raw of group) {
      const key = normalizeTitleForMatch(raw);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      deduped.push(raw);
    }
  }
  return deduped;
}

export async function fetchTvMazeJson(url, {
  cacheTtl = 900,
  fetchImpl = fetch,
  timeoutMs = 2500,
  maxRetries = 1,
  maxRetryWaitMs = 1500,
  sleepImpl = defaultSleep,
  nowFn = Date.now
} = {}) {
  const now = nowFn();
  if (circuitState.openUntil > now) {
    return null;
  }

  let sawTransientError = false;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        signal: AbortSignal.timeout(timeoutMs),
        cf: { cacheTtl, cacheEverything: true }
      });

      if (res?.status === 429 || (res?.status >= 500 && res?.status <= 599)) {
        sawTransientError = true;
        if (attempt < maxRetries) {
          const retryMs = parseRetryAfterMs(res.headers?.get?.("retry-after"), nowFn(), maxRetryWaitMs);
          const backoffMs = Math.min(maxRetryWaitMs, 400 * (2 ** attempt));
          await sleepImpl(retryMs ?? backoffMs);
          continue;
        }
        recordCircuitFailure(nowFn());
        return null;
      }

      if (res && res.status >= 400 && res.status < 500) {
        recordCircuitSuccess();
        return null;
      }

      if (!res?.ok) {
        recordCircuitFailure(nowFn());
        return null;
      }

      recordCircuitSuccess();
      return await res.json();
    } catch {
      sawTransientError = true;
      if (attempt < maxRetries) {
        const backoffMs = Math.min(maxRetryWaitMs, 350 * (2 ** attempt));
        await sleepImpl(backoffMs);
        continue;
      }
      recordCircuitFailure(nowFn());
      return null;
    }
  }

  if (sawTransientError) recordCircuitFailure(nowFn());
  return null;
}

export function normalizeTvMazeEpisodes(rawEpisodes, baseContentId) {
  if (!Array.isArray(rawEpisodes) || !baseContentId) return [];
  const seen = new Set();
  const regular = [];
  const rawSpecials = [];

  for (const ep of rawEpisodes) {
    if (!ep || typeof ep !== "object") continue;
    const epType = String(ep.type || "regular").toLowerCase();
    const season = Number(ep.season);
    const episode = Number(ep.number);
    const isSpecial =
      epType.includes("special") ||
      !Number.isInteger(episode) ||
      episode <= 0 ||
      season === 0;

    const overview = stripHtmlTags(ep.summary);
    let released;
    if (typeof ep.airstamp === "string" && ep.airstamp.trim()) {
      released = ep.airstamp.trim();
    } else if (extractIsoDate(ep.airdate)) {
      released = `${extractIsoDate(ep.airdate)}T00:00:00.000Z`;
    }
    const thumb = (typeof ep.image?.original === "string" && ep.image.original.trim())
      ? ep.image.original.trim()
      : (typeof ep.image?.medium === "string" && ep.image.medium.trim())
        ? ep.image.medium.trim()
        : undefined;

    if (isSpecial) {
      const cleanName = typeof ep.name === "string" ? ep.name.trim() : "";
      const airDate = extractIsoDate(released || ep.airdate);
      if (!cleanName || !airDate) continue;
      rawSpecials.push({
        title: cleanName,
        airDate,
        released,
        overview,
        thumbnail: thumb,
        tvMazeId: Number(ep.id || 0)
      });
      continue;
    }

    if (!Number.isInteger(season) || season <= 0 || !Number.isInteger(episode) || episode <= 0) continue;
    const key = `${season}:${episode}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const title = typeof ep.name === "string" && ep.name.trim()
      ? ep.name.trim()
      : `Episode ${episode}`;

    regular.push({
      id: `${baseContentId}:${season}:${episode}`,
      title,
      season,
      episode,
      released,
      overview,
      thumbnail: thumb
    });
  }

  rawSpecials.sort((a, b) => a.airDate.localeCompare(b.airDate) || a.tvMazeId - b.tvMazeId);
  const specials = rawSpecials.map((sp, idx) => ({
    id: `${baseContentId}:0:${idx + 1}`,
    title: sp.title,
    season: 0,
    episode: idx + 1,
    released: sp.released,
    overview: sp.overview,
    thumbnail: sp.thumbnail,
    tvMazeId: sp.tvMazeId || undefined,
    isSpecial: true
  }));

  regular.sort((a, b) => a.season - b.season || a.episode - b.episode);
  return [...specials, ...regular];
}

export function shouldRescueEpisodesWithTvMaze(currentVideos, details, todayStr, ids = {}) {
  const imdbId = ids.imdbId || details?.external_ids?.imdb_id;
  const tvdbId = ids.tvdbId || details?.external_ids?.tvdb_id;
  const hasImdb = typeof imdbId === "string" && /^tt\d{1,12}$/i.test(imdbId);
  const hasTvdb = Number.isInteger(Number(tvdbId)) && Number(tvdbId) > 0;
  const hasNameSearchInfo = collectAlternativeTitles(details).length > 0;
  if (!hasImdb && !hasTvdb && !hasNameSearchInfo) return false;

  const regularCount = Array.isArray(currentVideos)
    ? currentVideos.filter((v) => Number.isInteger(v?.season) && v.season > 0 && Number.isInteger(v?.episode) && v.episode > 0).length
    : 0;

  if (regularCount === 0) return true;

  if (regularCount === 1) {
    const firstAir = extractIsoDate(details?.first_air_date) || extractIsoDate(details?.last_episode_to_air?.air_date);
    if (!firstAir || !todayStr || firstAir <= todayStr) return true;
  }

  const tmdbExpected = Array.isArray(details?.seasons)
    ? details.seasons
        .filter((s) => Number(s?.season_number) > 0 && Number(s?.episode_count) > 0)
        .reduce((sum, s) => sum + Number(s.episode_count || 0), 0)
    : 0;
  if (tmdbExpected >= 4 && regularCount < Math.floor(tmdbExpected * 0.5)) {
    return true;
  }

  return false;
}

export function scoreTvMazeShowCandidate(show, details) {
  if (!show || typeof show !== "object" || !details || typeof details !== "object") return -1;

  const tmdbImdb = details.external_ids?.imdb_id;
  const showImdb = show.externals?.imdb;
  if (tmdbImdb && showImdb) {
    if (String(tmdbImdb).toLowerCase() === String(showImdb).toLowerCase()) return 1000;
    return -1;
  }

  const tmdbTvdb = Number(details.external_ids?.tvdb_id || 0);
  const showTvdb = Number(show.externals?.thetvdb || 0);
  if (tmdbTvdb > 0 && showTvdb > 0) {
    if (tmdbTvdb === showTvdb) return 1000;
    return -1;
  }

  const targetTitles = collectAlternativeTitles(details)
    .map(normalizeTitleForMatch)
    .filter(Boolean);
  if (targetTitles.length === 0) return -1;

  const showTitle = normalizeTitleForMatch(show.name);
  if (!showTitle) return -1;

  let titleScore = 0;
  for (const t of targetTitles) {
    if (showTitle === t) {
      titleScore = Math.max(titleScore, 60);
    } else if (t.length >= 4 && showTitle.length >= 4 && (showTitle.includes(t) || t.includes(showTitle))) {
      const ratio = Math.min(t.length, showTitle.length) / Math.max(t.length, showTitle.length);
      if (ratio >= 0.72) titleScore = Math.max(titleScore, 40);
    }
  }
  if (titleScore === 0) return -1;

  const tmdbYear = extractYear(details.first_air_date);
  const showYear = extractYear(show.premiered);
  let yearScore = 0;
  if (tmdbYear && showYear) {
    const diff = Math.abs(tmdbYear - showYear);
    if (diff > 1) return -1;
    yearScore = diff === 0 ? 25 : 10;
  } else if (tmdbYear && !showYear) {
    return -1;
  }

  const tmdbCountries = new Set(
    (Array.isArray(details.origin_country) ? details.origin_country : []).map((c) => String(c || "").toUpperCase())
  );
  const showCountry = String(
    show.network?.country?.code || show.webChannel?.country?.code || ""
  ).toUpperCase();

  const tmdbLang = String(details.original_language || "").toLowerCase();
  const showLang = LANG_NAME_TO_ISO[String(show.language || "").toLowerCase()] || "";

  let originScore = 0;
  let countryMatched = false;
  let langMatched = false;

  if (showCountry && tmdbCountries.size > 0) {
    if (tmdbCountries.has(showCountry)) {
      originScore += 20;
      countryMatched = true;
    } else {
      originScore -= 25;
    }
  }

  if (showLang && tmdbLang) {
    if (showLang === tmdbLang) {
      originScore += 15;
      langMatched = true;
    } else {
      originScore -= 20;
    }
  }

  if (tmdbLang && tmdbLang !== "en" && !countryMatched && !langMatched) {
    return -1;
  }

  const total = titleScore + yearScore + originScore;
  return total >= 70 ? total : -1;
}

async function lookupTvMazeShow({
  imdbId,
  tvdbId,
  details,
  lookupCacheTtl,
  fetchImpl,
  timeoutMs,
  maxRetries,
  maxRetryWaitMs,
  sleepImpl,
  nowFn,
  maxNameQueries = 3
}) {
  const idLookups = [];
  if (typeof imdbId === "string" && /^tt\d{1,12}$/i.test(imdbId)) {
    idLookups.push({
      matchedBy: "imdb",
      url: `https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdbId)}`
    });
  }
  const numTvdb = Number(tvdbId);
  if (Number.isInteger(numTvdb) && numTvdb > 0) {
    idLookups.push({
      matchedBy: "tvdb",
      url: `https://api.tvmaze.com/lookup/shows?thetvdb=${numTvdb}`
    });
  }

  for (const item of idLookups) {
    const show = await fetchTvMazeJson(item.url, {
      cacheTtl: lookupCacheTtl,
      fetchImpl,
      timeoutMs,
      maxRetries,
      maxRetryWaitMs,
      sleepImpl,
      nowFn
    });
    if (Number.isInteger(Number(show?.id)) && Number(show.id) > 0) {
      return { id: Number(show.id), show, matchedBy: item.matchedBy };
    }
  }

  if (details && typeof details === "object") {
    const queries = collectAlternativeTitles(details).slice(0, maxNameQueries);
    let bestCandidate = null;
    for (const q of queries) {
      if (getTvMazeCircuitBreakerState(nowFn()).isOpen) break;
      const results = await fetchTvMazeJson(
        `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(q)}`,
        {
          cacheTtl: lookupCacheTtl,
          fetchImpl,
          timeoutMs,
          maxRetries,
          maxRetryWaitMs,
          sleepImpl,
          nowFn
        }
      );
      if (!Array.isArray(results)) continue;
      for (const entry of results) {
        const show = entry?.show;
        const score = scoreTvMazeShowCandidate(show, details);
        if (score >= 70 && (!bestCandidate || score > bestCandidate.score)) {
          bestCandidate = { id: Number(show.id), show, score, matchedBy: "name" };
        }
      }
      if (bestCandidate && bestCandidate.score >= 100) break;
    }
    if (bestCandidate) return bestCandidate;
  }

  return null;
}

export async function fetchTvMazeSeriesVideos({
  imdbId = null,
  tvdbId = null,
  baseContentId = null,
  details = null,
  cacheTtl = 900,
  lookupCacheTtl = TVMAZE_LOOKUP_CACHE_TTL,
  fetchImpl = fetch,
  timeoutMs = 2500,
  maxRetries = 1,
  maxRetryWaitMs = 1500,
  sleepImpl = defaultSleep,
  nowFn = Date.now,
  includeMeta = false
} = {}) {
  const effectiveBaseId =
    (typeof imdbId === "string" && /^tt\d{1,12}$/i.test(imdbId))
      ? imdbId
      : baseContentId;
  if (!effectiveBaseId) return null;

  if (getTvMazeCircuitBreakerState(nowFn()).isOpen) return null;

  try {
    const found = await lookupTvMazeShow({
      imdbId,
      tvdbId,
      details,
      lookupCacheTtl,
      fetchImpl,
      timeoutMs,
      maxRetries,
      maxRetryWaitMs,
      sleepImpl,
      nowFn
    });
    if (!found?.id) return null;

    const rawEpisodes = await fetchTvMazeJson(
      `https://api.tvmaze.com/shows/${found.id}/episodes?specials=1`,
      {
        cacheTtl,
        fetchImpl,
        timeoutMs,
        maxRetries,
        maxRetryWaitMs,
        sleepImpl,
        nowFn
      }
    );
    const rescuedImdbId =
      (typeof imdbId === "string" && /^tt\d{1,12}$/i.test(imdbId))
        ? imdbId
        : (typeof found.show?.externals?.imdb === "string" && /^tt\d{1,12}$/i.test(found.show.externals.imdb)
            ? found.show.externals.imdb
            : null);
    const resolvedBaseId = rescuedImdbId || effectiveBaseId;
    const videos = normalizeTvMazeEpisodes(rawEpisodes, resolvedBaseId);
    if (videos.length === 0) return null;

    if (includeMeta) {
      return { videos, show: found.show, matchedBy: found.matchedBy, showId: found.id, imdbId: rescuedImdbId };
    }
    return videos;
  } catch {
    return null;
  }
}

export function isTvMazeRescueBetter(tvMazeVideos, currentVideos) {
  if (!Array.isArray(tvMazeVideos) || tvMazeVideos.length === 0) return false;
  const tvMazeReg = tvMazeVideos.filter(
    (v) => Number.isInteger(v?.season) && v.season > 0 && Number.isInteger(v?.episode) && v.episode > 0
  ).length;
  if (tvMazeReg === 0) return false;

  const currentReg = Array.isArray(currentVideos)
    ? currentVideos.filter(
        (v) => Number.isInteger(v?.season) && v.season > 0 && Number.isInteger(v?.episode) && v.episode > 0
      ).length
    : 0;

  return tvMazeReg > currentReg;
}
