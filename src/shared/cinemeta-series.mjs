import { fetchCinemetaSeriesVideos } from "../worker/cinemeta-videos.mjs";

export const CINEMETA_SNAPSHOT_KEY = "__cinemetaVideos";

function extractAirDate(released) {
  if (typeof released !== "string" || released.length < 10) return null;
  const d = released.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
}

function daysDiff(d1, d2) {
  if (!d1 || !d2) return null;
  const t1 = Date.parse(`${d1}T00:00:00.000Z`);
  const t2 = Date.parse(`${d2}T00:00:00.000Z`);
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return null;
  return Math.round((t1 - t2) / 86400000);
}

export function shouldFetchCinemetaForSeriesBadge(details) {
  if (!details || typeof details !== "object") return false;
  if (details.status === "Ended" || details.status === "Canceled") return false;

  const imdbId = details.external_ids?.imdb_id;
  if (typeof imdbId !== "string" || !/^tt\d{1,12}$/i.test(imdbId)) return false;

  const regSeasons = Array.isArray(details.seasons)
    ? details.seasons.filter((s) => Number(s?.season_number) > 0 && Number(s?.episode_count) > 0)
    : [];
  if (regSeasons.length === 0) return false;

  const genres = Array.isArray(details.genres) ? details.genres : [];
  const genreIds = Array.isArray(details.genre_ids) ? details.genre_ids : [];
  const isAnimation =
    genres.some((g) => Number(g?.id) === 16 || g?.name === "Animation") ||
    genreIds.includes(16);
  const origin = Array.isArray(details.origin_country) ? details.origin_country : [];
  const isAnime = isAnimation && (details.original_language === "ja" || origin.includes("JP"));

  const lastEpNum = Number(details.last_episode_to_air?.episode_number || 0);
  const nextEpNum = Number(details.next_episode_to_air?.episode_number || 0);
  const maxSeasonEps = regSeasons.reduce((m, s) => Math.max(m, Number(s.episode_count || 0)), 0);
  const maxEp = Math.max(maxSeasonEps, lastEpNum, nextEpNum);

  if (isAnime && maxEp >= 13) return true;
  if (regSeasons.length === 1 && Number(regSeasons[0].season_number) === 1 && maxEp >= 25) return true;
  return false;
}

export function buildCinemetaSeriesOverlay(details, cinemetaVideos, todayStr) {
  if (!details || !Array.isArray(cinemetaVideos) || cinemetaVideos.length === 0) return null;

  const regularVids = cinemetaVideos.filter(
    (v) => Number.isInteger(v?.season) && v.season > 0 && Number.isInteger(v?.episode) && v.episode > 0
  );
  if (regularVids.length === 0) return null;

  const bySeason = new Map();
  for (const v of regularVids) {
    if (!bySeason.has(v.season)) bySeason.set(v.season, []);
    bySeason.get(v.season).push(v);
  }
  const seasonNums = [...bySeason.keys()].sort((a, b) => a - b);
  for (const sn of seasonNums) {
    bySeason.get(sn).sort((a, b) => a.episode - b.episode);
  }

  const tmdbRegSeasons = Array.isArray(details.seasons)
    ? details.seasons.filter((s) => Number(s?.season_number) > 0 && Number(s?.episode_count) > 0)
    : [];
  if (seasonNums.length <= tmdbRegSeasons.length) return null;

  const cumBefore = new Map();
  const flatRegular = [];
  let running = 0;
  for (const sn of seasonNums) {
    cumBefore.set(sn, running);
    for (const v of bySeason.get(sn)) {
      flatRegular.push({
        season_number: sn,
        episode_number: v.episode,
        air_date: extractAirDate(v.released),
        name: v.title || `Episode ${v.episode}`,
        _absIdx: flatRegular.length + 1
      });
    }
    running += bySeason.get(sn).length;
  }

  const seasonSnapshot = new Map();
  for (const sn of seasonNums) {
    seasonSnapshot.set(sn, {
      season_number: sn,
      episodes: flatRegular.filter((ep) => ep.season_number === sn)
    });
  }

  const isTmdbSingleS1 =
    tmdbRegSeasons.length === 1 && Number(tmdbRegSeasons[0].season_number) === 1;

  const pickActiveSeason = (refDate) => {
    for (let i = seasonNums.length - 1; i >= 0; i -= 1) {
      const sn = seasonNums[i];
      const eps = seasonSnapshot.get(sn).episodes;
      if (eps.some((e) => e.air_date && e.air_date <= refDate)) return sn;
    }
    return seasonNums[seasonNums.length - 1];
  };

  const toCleanEp = (ep) => ({
    season_number: ep.season_number,
    episode_number: ep.episode_number,
    air_date: ep.air_date || null,
    name: ep.name
  });

  const mapTmdbEp = (tmdbEp) => {
    if (!tmdbEp) return null;
    const tmdbAir = extractAirDate(tmdbEp.air_date);
    const absEp =
      isTmdbSingleS1 && Number(tmdbEp.season_number) === 1
        ? Number(tmdbEp.episode_number || 0)
        : 0;

    if (tmdbAir) {
      const candidates = [];
      for (const ep of flatRegular) {
        if (!ep.air_date) continue;
        const diff = Math.abs(daysDiff(tmdbAir, ep.air_date));
        if (diff <= 2) {
          const idxDist = absEp > 0 ? Math.abs(ep._absIdx - absEp) : 0;
          candidates.push({ diff, idxDist, ep });
        }
      }
      if (candidates.length > 0) {
        candidates.sort(
          (a, b) =>
            a.diff - b.diff ||
            a.idxDist - b.idxDist ||
            b.ep.season_number - a.ep.season_number ||
            b.ep.episode_number - a.ep.episode_number
        );
        const best = candidates[0].ep;
        best.air_date = tmdbAir;
        return toCleanEp(best);
      }
    }

    if (absEp > 0) {
      if (absEp <= flatRegular.length) {
        const ep = flatRegular[absEp - 1];
        const diff = tmdbAir && ep.air_date ? Math.abs(daysDiff(tmdbAir, ep.air_date)) : 0;
        if (diff <= 30) {
          if (tmdbAir) ep.air_date = tmdbAir;
          return toCleanEp(ep);
        }
      }

      const targetSn = pickActiveSeason(tmdbAir || todayStr);
      const localEpNum = absEp - (cumBefore.get(targetSn) || 0);
      if (localEpNum > 0) {
        const synth = {
          season_number: targetSn,
          episode_number: localEpNum,
          air_date: tmdbAir,
          name: tmdbEp.name || `Episode ${localEpNum}`
        };
        const targetList = seasonSnapshot.get(targetSn).episodes;
        if (!targetList.some((e) => e.episode_number === localEpNum)) {
          targetList.push(synth);
          targetList.sort((a, b) => a.episode_number - b.episode_number);
        }
        return toCleanEp(synth);
      }
    }

    return null;
  };

  const mappedLast = mapTmdbEp(details.last_episode_to_air);
  const mappedNext = mapTmdbEp(details.next_episode_to_air);

  const allEps = [];
  for (const sn of seasonNums) {
    allEps.push(...seasonSnapshot.get(sn).episodes);
  }
  const aired = allEps.filter((e) => e.air_date && e.air_date <= todayStr);
  const upcoming = allEps.filter((e) => e.air_date && e.air_date > todayStr);

  const finalLast =
    mappedLast && (!mappedLast.air_date || mappedLast.air_date <= todayStr)
      ? mappedLast
      : (aired.length > 0 ? toCleanEp(aired[aired.length - 1]) : null);

  let finalNext =
    mappedNext && (!mappedNext.air_date || mappedNext.air_date > todayStr)
      ? mappedNext
      : (upcoming.length > 0 ? toCleanEp(upcoming[0]) : null);

  if (!mappedNext && finalNext && finalLast) {
    const isBeforeOrSame =
      finalNext.season_number < finalLast.season_number ||
      (finalNext.season_number === finalLast.season_number &&
        finalNext.episode_number <= finalLast.episode_number);
    if (isBeforeOrSame) finalNext = null;
  }

  const specials = Array.isArray(details.seasons)
    ? details.seasons.filter((s) => Number(s?.season_number) === 0)
    : [];
  const overlaySeasons = [
    ...specials,
    ...seasonNums.map((sn) => ({
      season_number: sn,
      episode_count: seasonSnapshot.get(sn).episodes.length
    }))
  ];

  for (const sn of seasonNums) {
    seasonSnapshot.set(sn, {
      season_number: sn,
      episodes: seasonSnapshot.get(sn).episodes.map(toCleanEp)
    });
  }

  return {
    details: {
      ...details,
      seasons: overlaySeasons,
      last_episode_to_air: finalLast,
      next_episode_to_air: finalNext,
      number_of_seasons: seasonNums.length,
      number_of_episodes: allEps.length
    },
    seasonSnapshot
  };
}

export { fetchCinemetaSeriesVideos };
