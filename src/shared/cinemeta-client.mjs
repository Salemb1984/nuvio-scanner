const EARLY_TITLE_PREFIX = "\u0646\u0633\u062e\u0629 \u0645\u0628\u0643\u0631\u0629 \u2022 ";
const EARLY_OVERVIEW_PREFIX = "\u0631\u064f\u0635\u062f \u0645\u0635\u062f\u0631 \u0645\u0637\u0627\u0628\u0642 \u0642\u0628\u0644 \u0645\u0648\u0639\u062f \u0627\u0644\u0639\u0631\u0636 \u0627\u0644\u0631\u0633\u0645\u064a. ";

export function extractIsoDate(value) {
  if (typeof value !== "string" || value.length < 10) return null;
  const d = value.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
}

export function daysBetweenIsoDates(d1, d2) {
  if (!d1 || !d2) return null;
  const t1 = Date.parse(`${d1}T00:00:00.000Z`);
  const t2 = Date.parse(`${d2}T00:00:00.000Z`);
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return null;
  return Math.round((t1 - t2) / 86400000);
}

export function normalizeCinemetaVideos(rawVideos, imdbId) {
  if (!Array.isArray(rawVideos) || !imdbId) return [];
  const seen = new Set();
  const normalized = [];

  for (const v of rawVideos) {
    if (!v || typeof v !== "object") continue;
    const rawSeason = v.season;
    const season = rawSeason === "" || rawSeason === null || rawSeason === undefined ? NaN : Number(rawSeason);
    const episode = Number(v.episode || v.number);
    if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode <= 0) continue;

    const key = `${season}:${episode}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const rawTitle = (typeof v.title === "string" && v.title.trim())
      ? v.title.trim()
      : (typeof v.name === "string" && v.name.trim())
        ? v.name.trim()
        : `Episode ${episode}`;
    const rawOverview = typeof v.overview === "string"
      ? v.overview
      : (typeof v.description === "string" ? v.description : "");
    const rawReleased = v.released || v.firstAired || undefined;
    const rawThumb = typeof v.thumbnail === "string" && v.thumbnail.trim() ? v.thumbnail.trim() : undefined;

    normalized.push({
      id: `${imdbId}:${season}:${episode}`,
      title: rawTitle,
      season,
      episode,
      released: rawReleased,
      overview: rawOverview,
      thumbnail: rawThumb
    });
  }

  normalized.sort((a, b) => a.season - b.season || a.episode - b.episode);
  return normalized;
}

const normalizeImdbRating = (value) => {
  const rating = Number(value);
  return rating > 0 && rating <= 10 ? rating.toFixed(1) : null;
};

// The episodes and the IMDb rating from one request. null means that Cinemeta did not answer;
// `imdbRating: null` means that it answered and has no rating.
export async function fetchCinemetaDocument(imdbId, { mediaType = "series", cacheTtl = 900, fetchImpl = fetch, timeoutMs = 2500 } = {}) {
  if (!imdbId || !/^tt\d{1,12}$/i.test(imdbId)) return null;
  try {
    const res = await fetchImpl(
      `https://v3-cinemeta.strem.io/meta/${mediaType}/${encodeURIComponent(imdbId)}.json`,
      {
        signal: AbortSignal.timeout(timeoutMs),
        cf: { cacheTtl, cacheEverything: true }
      }
    );
    if (res?.status === 404) return { videos: [], imdbRating: null };
    if (!res?.ok) return null;
    const data = await res.json();
    return { videos: normalizeCinemetaVideos(data?.meta?.videos, imdbId), imdbRating: normalizeImdbRating(data?.meta?.imdbRating) };
  } catch {
    return null;
  }
}

export async function fetchCinemetaSeriesVideos(imdbId, cacheTtl = 900, fetchImpl = fetch, timeoutMs = 2500) {
  const doc = await fetchCinemetaDocument(imdbId, { cacheTtl, fetchImpl, timeoutMs });
  return doc?.videos.length ? doc.videos : null;
}

export function filterPhantomFutureEpisodes(videos, details, todayStr) {
  if (!Array.isArray(videos) || videos.length === 0 || !todayStr) return videos;
  const isEnded = details?.status === "Ended" || details?.status === "Canceled";
  if (!isEnded) return videos;

  const kept = videos.filter((v) => {
    if (!v || v.season === 0) return true;
    const d = extractIsoDate(v.released);
    return !d || d <= todayStr;
  });
  const hasRegularKept = kept.some((v) => Number.isInteger(v?.season) && v.season > 0);
  return hasRegularKept ? kept : videos;
}

export function isCinemetaVideoListComplete(cinemetaVideos, details) {
  if (!Array.isArray(cinemetaVideos) || cinemetaVideos.length === 0) return false;

  const tmdbRegSeasons = Array.isArray(details?.seasons)
    ? details.seasons.filter((s) => Number(s?.season_number) > 0 && Number(s?.episode_count) > 0)
    : [];
  const cinemetaReg = cinemetaVideos.filter(
    (v) => Number.isInteger(v?.season) && v.season > 0 && Number.isInteger(v?.episode) && v.episode > 0
  );

  if (tmdbRegSeasons.length > 0 && cinemetaReg.length === 0) return false;
  if (tmdbRegSeasons.length === 0) return true;

  let cinemetaMaxSeason = 0;
  let cinemetaLatestDate = null;
  for (const v of cinemetaReg) {
    if (v.season > cinemetaMaxSeason) cinemetaMaxSeason = v.season;
    const d = extractIsoDate(v.released);
    if (d && (!cinemetaLatestDate || d > cinemetaLatestDate)) cinemetaLatestDate = d;
  }

  const tmdbTotalEps = tmdbRegSeasons.reduce((sum, s) => sum + Number(s.episode_count || 0), 0);
  const isEnded = details?.status === "Ended" || details?.status === "Canceled";
  const lastAirSeason = Number(details?.last_episode_to_air?.season_number || 0);
  const lastAirDate = extractIsoDate(details?.last_episode_to_air?.air_date);

  if (tmdbRegSeasons.length >= 2 && lastAirSeason > 1 && cinemetaMaxSeason < lastAirSeason) {
    return false;
  }

  if (tmdbTotalEps >= 2 && cinemetaReg.length <= 1) {
    return false;
  }

  if (lastAirDate) {
    if (cinemetaLatestDate) {
      const lagDays = daysBetweenIsoDates(lastAirDate, cinemetaLatestDate);
      if (lagDays !== null && lagDays > 21) {
        return false;
      }
    } else if (!isEnded && cinemetaReg.length < tmdbTotalEps) {
      return false;
    }
  }

  const upToDateByAir = Boolean(
    lastAirDate &&
    cinemetaLatestDate &&
    daysBetweenIsoDates(lastAirDate, cinemetaLatestDate) <= 14
  );

  if (isEnded && tmdbTotalEps >= 6 && cinemetaReg.length < Math.floor(tmdbTotalEps * 0.75)) {
    return false;
  }

  if (!isEnded && tmdbTotalEps >= 8 && !upToDateByAir && cinemetaReg.length < Math.floor(tmdbTotalEps * 0.5)) {
    return false;
  }

  return true;
}

export function applyEarlyEpisodeMarks(videos, status, options = {}) {
  if (!Array.isArray(videos) || !status?.earlyEpisodes?.length) return 0;
  const known = new Set(status.earlyEpisodes.map(Number).filter(Number.isFinite));
  if (known.size === 0) return 0;

  let matched = 0;
  const mark = (v) => {
    if (!v || v.earlySource) return;
    if (typeof v.title === "string" && !v.title.startsWith(EARLY_TITLE_PREFIX)) {
      v.title = EARLY_TITLE_PREFIX + v.title;
    }
    const baseOverview = typeof v.overview === "string" ? v.overview : "";
    if (!baseOverview.startsWith(EARLY_OVERVIEW_PREFIX)) {
      v.overview = EARLY_OVERVIEW_PREFIX + baseOverview;
    }
    v.earlySource = true;
    matched += 1;
  };

  for (const v of videos) {
    if (v.season === status.season && known.has(v.episode)) {
      mark(v);
    }
  }

  if (matched === 0 && options.tmdbMergedSingleSeason && Number(status.season) === 1) {
    const regular = videos.filter((v) => v.season > 0);
    const maxSeason = regular.reduce((m, v) => Math.max(m, v.season), 0);
    if (maxSeason > 1) {
      regular.sort((a, b) => a.season - b.season || a.episode - b.episode);
      for (let i = 0; i < regular.length; i += 1) {
        if (known.has(i + 1)) mark(regular[i]);
      }
    }
  }

  return matched;
}
