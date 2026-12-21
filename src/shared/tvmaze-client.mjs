import { extractIsoDate } from "./cinemeta-client.mjs";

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

export function normalizeTvMazeEpisodes(rawEpisodes, baseContentId) {
  if (!Array.isArray(rawEpisodes) || !baseContentId) return [];
  const seen = new Set();
  const normalized = [];

  for (const ep of rawEpisodes) {
    if (!ep || typeof ep !== "object") continue;
    const season = Number(ep.season);
    const episode = Number(ep.number);
    if (!Number.isInteger(season) || season <= 0 || !Number.isInteger(episode) || episode <= 0) continue;

    const key = `${season}:${episode}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const title = typeof ep.name === "string" && ep.name.trim()
      ? ep.name.trim()
      : `Episode ${episode}`;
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

    normalized.push({
      id: `${baseContentId}:${season}:${episode}`,
      title,
      season,
      episode,
      released,
      overview,
      thumbnail: thumb
    });
  }

  normalized.sort((a, b) => a.season - b.season || a.episode - b.episode);
  return normalized;
}

export function shouldRescueEpisodesWithTvMaze(currentVideos, details, todayStr, ids = {}) {
  const imdbId = ids.imdbId || details?.external_ids?.imdb_id;
  const tvdbId = ids.tvdbId || details?.external_ids?.tvdb_id;
  const hasImdb = typeof imdbId === "string" && /^tt\d{1,12}$/i.test(imdbId);
  const hasTvdb = Number.isInteger(Number(tvdbId)) && Number(tvdbId) > 0;
  if (!hasImdb && !hasTvdb) return false;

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

async function lookupTvMazeShowId({ imdbId, tvdbId, cacheTtl, fetchImpl, timeoutMs }) {
  const lookups = [];
  if (typeof imdbId === "string" && /^tt\d{1,12}$/i.test(imdbId)) {
    lookups.push(`https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdbId)}`);
  }
  const numTvdb = Number(tvdbId);
  if (Number.isInteger(numTvdb) && numTvdb > 0) {
    lookups.push(`https://api.tvmaze.com/lookup/shows?thetvdb=${numTvdb}`);
  }

  for (const url of lookups) {
    try {
      const res = await fetchImpl(url, {
        signal: AbortSignal.timeout(timeoutMs),
        cf: { cacheTtl, cacheEverything: true }
      });
      if (!res?.ok) continue;
      const show = await res.json();
      if (Number.isInteger(Number(show?.id)) && Number(show.id) > 0) {
        return Number(show.id);
      }
    } catch {
      // Try next identifier silently
    }
  }
  return null;
}

export async function fetchTvMazeSeriesVideos({
  imdbId = null,
  tvdbId = null,
  baseContentId = null,
  cacheTtl = 900,
  fetchImpl = fetch,
  timeoutMs = 2500
} = {}) {
  const effectiveBaseId =
    (typeof imdbId === "string" && /^tt\d{1,12}$/i.test(imdbId))
      ? imdbId
      : baseContentId;
  if (!effectiveBaseId) return null;

  try {
    const showId = await lookupTvMazeShowId({ imdbId, tvdbId, cacheTtl, fetchImpl, timeoutMs });
    if (!showId) return null;

    const res = await fetchImpl(
      `https://api.tvmaze.com/shows/${showId}/episodes`,
      {
        signal: AbortSignal.timeout(timeoutMs),
        cf: { cacheTtl, cacheEverything: true }
      }
    );
    if (!res?.ok) return null;
    const rawEpisodes = await res.json();
    const videos = normalizeTvMazeEpisodes(rawEpisodes, effectiveBaseId);
    return videos.length > 0 ? videos : null;
  } catch {
    return null;
  }
}
