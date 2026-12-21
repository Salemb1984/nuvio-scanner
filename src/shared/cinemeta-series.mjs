import {
  extractIsoDate,
  daysBetweenIsoDates,
  fetchCinemetaSeriesVideos
} from "./cinemeta-client.mjs";

export const CINEMETA_SNAPSHOT_KEY = "__cinemetaVideos";

function isSameOrBeforeEpisode(a, b) {
  return (
    a.season_number < b.season_number ||
    (a.season_number === b.season_number && a.episode_number <= b.episode_number)
  );
}

function compareByAirDateAsc(a, b) {
  if (a.air_date !== b.air_date) return a.air_date < b.air_date ? -1 : 1;
  return a.season_number - b.season_number || a.episode_number - b.episode_number;
}

export function shouldDeferPriorSeasonPurge({ cinemetaOverlay, existingLock, priorSeasonKeys }) {
  return Boolean(
    cinemetaOverlay &&
    !existingLock &&
    Array.isArray(priorSeasonKeys) &&
    priorSeasonKeys.length > 0
  );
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
        air_date: extractIsoDate(v.released),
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

  const epKey = (ep) => `${ep.season_number}:${ep.episode_number}`;
  const toCleanEp = (ep) => ({
    season_number: ep.season_number,
    episode_number: ep.episode_number,
    air_date: ep.air_date || null,
    name: ep.name
  });

  const usedKeys = new Set();

  const mapTmdbEp = (tmdbEp, minAfter = null) => {
    if (!tmdbEp) return null;
    const tmdbAir = extractIsoDate(tmdbEp.air_date);
    const absEp =
      isTmdbSingleS1 && Number(tmdbEp.season_number) === 1
        ? Number(tmdbEp.episode_number || 0)
        : 0;

    if (tmdbAir) {
      const candidates = [];
      for (const ep of flatRegular) {
        if (!ep.air_date) continue;
        if (usedKeys.has(epKey(ep))) continue;
        if (minAfter && isSameOrBeforeEpisode(ep, minAfter)) continue;
        const diff = Math.abs(daysBetweenIsoDates(tmdbAir, ep.air_date));
        if (diff <= 2) {
          const idxDist = absEp > 0 ? Math.abs(ep._absIdx - absEp) : 0;
          candidates.push({ diff, idxDist, ep });
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => {
          if (a.diff !== b.diff) return a.diff - b.diff;
          if (a.idxDist !== b.idxDist) return a.idxDist - b.idxDist;
          if (minAfter) {
            return a.ep.season_number - b.ep.season_number || a.ep.episode_number - b.ep.episode_number;
          }
          return b.ep.season_number - a.ep.season_number || b.ep.episode_number - a.ep.episode_number;
        });
        const best = candidates[0].ep;
        best.air_date = tmdbAir;
        usedKeys.add(epKey(best));
        return toCleanEp(best);
      }
    }

    if (absEp > 0) {
      if (absEp <= flatRegular.length) {
        const ep = flatRegular[absEp - 1];
        const diff = tmdbAir && ep.air_date ? Math.abs(daysBetweenIsoDates(tmdbAir, ep.air_date)) : 0;
        if (
          !usedKeys.has(epKey(ep)) &&
          (!minAfter || !isSameOrBeforeEpisode(ep, minAfter)) &&
          diff <= 30
        ) {
          if (tmdbAir) ep.air_date = tmdbAir;
          usedKeys.add(epKey(ep));
          return toCleanEp(ep);
        }
      }

      const targetSn = minAfter ? minAfter.season_number : pickActiveSeason(tmdbAir || todayStr);
      let localEpNum = absEp - (cumBefore.get(targetSn) || 0);
      if (minAfter && targetSn === minAfter.season_number && localEpNum <= minAfter.episode_number) {
        localEpNum = minAfter.episode_number + 1;
      }
      if (localEpNum > 0) {
        const synth = {
          season_number: targetSn,
          episode_number: localEpNum,
          air_date: tmdbAir,
          name: tmdbEp.name || `Episode ${localEpNum}`
        };
        if (!usedKeys.has(epKey(synth))) {
          const targetList = seasonSnapshot.get(targetSn).episodes;
          if (!targetList.some((e) => e.episode_number === localEpNum)) {
            targetList.push(synth);
            targetList.sort((a, b) => a.episode_number - b.episode_number);
          }
          usedKeys.add(epKey(synth));
          return toCleanEp(synth);
        }
      }
    }

    return null;
  };

  const mappedLast = mapTmdbEp(details.last_episode_to_air, null);
  const mappedNext = mapTmdbEp(details.next_episode_to_air, mappedLast);

  const allEps = [];
  for (const sn of seasonNums) {
    allEps.push(...seasonSnapshot.get(sn).episodes);
  }
  const aired = allEps
    .filter((e) => e.air_date && e.air_date <= todayStr)
    .sort(compareByAirDateAsc);
  const upcoming = allEps
    .filter((e) => e.air_date && e.air_date > todayStr)
    .sort(compareByAirDateAsc);

  const finalLast =
    mappedLast && (!mappedLast.air_date || mappedLast.air_date <= todayStr)
      ? mappedLast
      : (aired.length > 0 ? toCleanEp(aired[aired.length - 1]) : null);

  const pickNextFromUpcoming = () => {
    for (const e of upcoming) {
      if (finalLast && isSameOrBeforeEpisode(e, finalLast)) continue;
      return toCleanEp(e);
    }
    return null;
  };

  let finalNext =
    mappedNext && (!mappedNext.air_date || mappedNext.air_date > todayStr)
      ? mappedNext
      : pickNextFromUpcoming();

  if (finalNext && finalLast && isSameOrBeforeEpisode(finalNext, finalLast)) {
    finalNext = pickNextFromUpcoming();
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
