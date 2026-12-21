import {
  extractIsoDate,
  daysBetweenIsoDates,
  filterPhantomFutureEpisodes
} from "./cinemeta-client.mjs";
import { normalizeTitleForMatch } from "./tvmaze-client.mjs";

function isRegularEpisode(v) {
  return Number.isInteger(v?.season) && v.season > 0 && Number.isInteger(v?.episode) && v.episode > 0;
}

function isGenericTitle(title, episodeNum) {
  if (typeof title !== "string" || !title.trim()) return true;
  const t = title.trim().toLowerCase();
  return t === `episode ${episodeNum}` || t === `الحلقة ${episodeNum}` || t === `حلقة ${episodeNum}` || t === "tba" || t === "tbd";
}

function episodeRichness(v) {
  let score = 0;
  if (!isGenericTitle(v?.title, v?.episode)) score += 2;
  if (extractIsoDate(v?.released)) score += 2;
  if (typeof v?.overview === "string" && v.overview.trim().length >= 10) score += 1;
  if (typeof v?.thumbnail === "string" && v.thumbnail.trim()) score += 1;
  return score;
}

function extractYear(dateStr) {
  const iso = extractIsoDate(dateStr);
  return iso ? Number(iso.slice(0, 4)) : null;
}

function verifyIdentityCompatibility(tvMazeShow, details, matchedBy) {
  if (!tvMazeShow || !details) return true;
  if (matchedBy === "imdb" || matchedBy === "tvdb") return true;

  const tmdbYear = extractYear(details.first_air_date);
  const showYear = extractYear(tvMazeShow.premiered);
  if (tmdbYear && showYear && Math.abs(tmdbYear - showYear) > 1) return false;
  return true;
}

function extractBaseContentId(videos, fallbackId = null) {
  for (const v of videos) {
    if (typeof v?.id === "string") {
      const idx = v.id.lastIndexOf(":");
      if (idx > 0) {
        const prefix = v.id.slice(0, idx);
        const idx2 = prefix.lastIndexOf(":");
        if (idx2 > 0) return prefix.slice(0, idx2);
      }
    }
  }
  return fallbackId;
}

export function mergeSpecialEpisodes(currentSpecials = [], tvMazeSpecials = [], baseContentId = null) {
  const kept = Array.isArray(currentSpecials) ? currentSpecials.map((s) => ({ ...s })) : [];
  if (!Array.isArray(tvMazeSpecials) || tvMazeSpecials.length === 0) {
    return { specials: kept, addedSpecials: 0 };
  }
  if (kept.length === 0) {
    return { specials: tvMazeSpecials.map((s) => ({ ...s })), addedSpecials: tvMazeSpecials.length };
  }

  const effectiveBaseId = extractBaseContentId(kept, extractBaseContentId(tvMazeSpecials, baseContentId));
  let maxEp = kept.reduce((m, s) => Math.max(m, Number(s?.episode || 0)), 0);
  let addedSpecials = 0;

  for (const cand of tvMazeSpecials) {
    const candTitle = normalizeTitleForMatch(cand?.title);
    const candDate = extractIsoDate(cand?.released);

    const isDup = kept.some((existing) => {
      const exTitle = normalizeTitleForMatch(existing?.title);
      const exDate = extractIsoDate(existing?.released);
      if (candTitle && exTitle && candTitle === exTitle) return true;
      if (candDate && exDate) {
        const diff = Math.abs(daysBetweenIsoDates(candDate, exDate));
        if (diff <= 2) return true;
      }
      return false;
    });

    if (isDup) continue;

    maxEp += 1;
    kept.push({
      ...cand,
      id: effectiveBaseId ? `${effectiveBaseId}:0:${maxEp}` : cand.id,
      season: 0,
      episode: maxEp,
      isSpecial: true
    });
    addedSpecials += 1;
  }

  kept.sort((a, b) => a.episode - b.episode);
  return { specials: kept, addedSpecials };
}

export function mergeTvMazeRescueVideos({
  currentVideos = [],
  tvMazeVideos = [],
  details = null,
  todayStr = null,
  tvMazeShow = null,
  matchedBy = "imdb"
} = {}) {
  const safeCurrent = Array.isArray(currentVideos) ? currentVideos : [];
  if (!Array.isArray(tvMazeVideos) || tvMazeVideos.length === 0) {
    return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0, addedSpecials: 0 };
  }

  if (!verifyIdentityCompatibility(tvMazeShow, details, matchedBy)) {
    return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0, addedSpecials: 0, reason: "identity_mismatch" };
  }

  const sanitizedTvMaze = filterPhantomFutureEpisodes(tvMazeVideos, details, todayStr);
  const currentReg = safeCurrent.filter(isRegularEpisode);
  const tvMazeReg = sanitizedTvMaze.filter(isRegularEpisode);
  if (tvMazeReg.length === 0) {
    return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0, addedSpecials: 0 };
  }

  if (currentReg.length === 0) {
    return {
      videos: sanitizedTvMaze,
      rescued: true,
      addedCount: tvMazeReg.length,
      enrichedCount: 0,
      addedSpecials: sanitizedTvMaze.filter((v) => v?.season === 0).length
    };
  }

  const currentMap = new Map();
  for (const ep of currentReg) {
    currentMap.set(`${ep.season}:${ep.episode}`, { ...ep });
  }

  let comparedOverlaps = 0;
  let severeDateConflicts = 0;
  for (const tvEp of tvMazeReg) {
    const key = `${tvEp.season}:${tvEp.episode}`;
    const curEp = currentMap.get(key);
    if (!curEp) continue;
    const dCur = extractIsoDate(curEp.released);
    const dTv = extractIsoDate(tvEp.released);
    if (dCur && dTv) {
      comparedOverlaps += 1;
      const diff = Math.abs(daysBetweenIsoDates(dCur, dTv));
      if (diff > 45) severeDateConflicts += 1;
    }
  }
  if (comparedOverlaps > 0 && severeDateConflicts * 2 >= comparedOverlaps) {
    return {
      videos: safeCurrent,
      rescued: false,
      addedCount: 0,
      enrichedCount: 0,
      addedSpecials: 0,
      reason: "date_alignment_conflict"
    };
  }

  const isAlreadyPresentByDateAndTitle = (tvEp) => {
    const tvDate = extractIsoDate(tvEp.released);
    const tvTitle = normalizeTitleForMatch(tvEp.title);
    if (!tvDate || !tvTitle || isGenericTitle(tvEp.title, tvEp.episode)) return false;
    for (const curEp of currentMap.values()) {
      const curDate = extractIsoDate(curEp.released);
      const curTitle = normalizeTitleForMatch(curEp.title);
      if (!curDate || !curTitle) continue;
      if (curTitle === tvTitle && Math.abs(daysBetweenIsoDates(curDate, tvDate)) <= 1) {
        return true;
      }
    }
    return false;
  };

  const tvMazeNewEpisodes = [];
  let enrichedCount = 0;

  for (const tvEp of tvMazeReg) {
    const key = `${tvEp.season}:${tvEp.episode}`;
    const curEp = currentMap.get(key);
    if (!curEp) {
      if (!isAlreadyPresentByDateAndTitle(tvEp)) {
        tvMazeNewEpisodes.push({ ...tvEp });
      }
      continue;
    }

    let changed = false;
    if (isGenericTitle(curEp.title, curEp.episode) && !isGenericTitle(tvEp.title, tvEp.episode)) {
      curEp.title = tvEp.title;
      changed = true;
    }
    if (!extractIsoDate(curEp.released) && extractIsoDate(tvEp.released)) {
      curEp.released = tvEp.released;
      changed = true;
    }
    if ((!curEp.overview || !curEp.overview.trim()) && tvEp.overview && tvEp.overview.trim()) {
      curEp.overview = tvEp.overview;
      changed = true;
    }
    if (!curEp.thumbnail && tvEp.thumbnail) {
      curEp.thumbnail = tvEp.thumbnail;
      changed = true;
    }
    if (changed) enrichedCount += 1;
  }

  if (currentReg.length >= 2 && tvMazeNewEpisodes.length > 0) {
    const curLatestDate = currentReg.map((e) => extractIsoDate(e.released)).filter(Boolean).sort().at(-1) || null;
    const validAdditions = tvMazeNewEpisodes.filter((ep) => {
      const epDate = extractIsoDate(ep.released);
      if (episodeRichness(ep) === 0 && !epDate) return false;
      if (curLatestDate && !epDate && ep.season === 1 && tvMazeReg.length <= currentReg.length + 1) return false;
      return true;
    });
    if (validAdditions.length === 0 && enrichedCount === 0) {
      return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0, addedSpecials: 0, reason: "no_quality_gain" };
    }
    for (const add of validAdditions) {
      currentMap.set(`${add.season}:${add.episode}`, add);
    }
  } else {
    for (const add of tvMazeNewEpisodes) {
      currentMap.set(`${add.season}:${add.episode}`, add);
    }
  }

  const addedCount = currentMap.size - currentReg.length;
  const currentSpecials = safeCurrent.filter((v) => v?.season === 0);
  const tvMazeSpecials = sanitizedTvMaze.filter((v) => v?.season === 0);
  const { specials: mergedSpecials, addedSpecials } = mergeSpecialEpisodes(currentSpecials, tvMazeSpecials);

  if (addedCount === 0 && enrichedCount === 0 && addedSpecials === 0) {
    return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0, addedSpecials: 0 };
  }

  const mergedRegular = [...currentMap.values()].sort(
    (a, b) => a.season - b.season || a.episode - b.episode
  );

  return {
    videos: [...mergedSpecials, ...mergedRegular],
    rescued: true,
    addedCount,
    enrichedCount,
    addedSpecials
  };
}

export function buildSeasonDataFromVideos(videos, seasonNumber) {
  if (!Array.isArray(videos) || !Number.isInteger(seasonNumber) || seasonNumber <= 0) return null;
  const episodes = videos
    .filter((v) => v?.season === seasonNumber && Number.isInteger(v?.episode) && v.episode > 0)
    .sort((a, b) => a.episode - b.episode)
    .map((v) => ({
      season_number: v.season,
      episode_number: v.episode,
      air_date: extractIsoDate(v.released),
      name: v.title || `Episode ${v.episode}`
    }));
  if (episodes.length === 0) return null;
  return { season_number: seasonNumber, episodes };
}

export function shouldScannerRescueSeasonWithTvMaze(seasonData, details, activeSeason, todayStr = null) {
  const eps = Array.isArray(seasonData?.episodes) ? seasonData.episodes : [];
  if (eps.length <= 1) return true;

  if (!details || typeof details !== "object" || !Number.isInteger(activeSeason) || activeSeason <= 0) {
    return false;
  }

  const seasonMeta = Array.isArray(details.seasons)
    ? details.seasons.find((s) => Number(s?.season_number) === activeSeason)
    : null;
  const expectedCount = Number(seasonMeta?.episode_count || 0);

  const lastEp = details.last_episode_to_air;
  const lastInSeason = Number(lastEp?.season_number) === activeSeason;
  const lastEpNum = lastInSeason ? Number(lastEp?.episode_number || 0) : 0;
  const lastAirDate = lastInSeason ? extractIsoDate(lastEp?.air_date) : null;

  if (lastEpNum > eps.length) return true;

  if (lastAirDate) {
    let latestSeasonDate = null;
    for (const ep of eps) {
      const d = extractIsoDate(ep?.air_date);
      if (d && (!latestSeasonDate || d > latestSeasonDate)) latestSeasonDate = d;
    }
    if (!latestSeasonDate || daysBetweenIsoDates(lastAirDate, latestSeasonDate) > 21) {
      return true;
    }
  }

  if (expectedCount >= 4 && eps.length < Math.floor(expectedCount * 0.5)) {
    const isEnded = details.status === "Ended" || details.status === "Canceled";
    const isHealthyWeekly = lastInSeason && lastEpNum > 0 && lastEpNum <= eps.length;
    if (isEnded || !isHealthyWeekly) {
      return true;
    }
  }

  const nextEp = details.next_episode_to_air;
  if (Number(nextEp?.season_number) === activeSeason) {
    const nextNum = Number(nextEp?.episode_number || 0);
    if (nextNum > 0 && !eps.some((e) => Number(e?.episode_number) === nextNum)) {
      const nextAir = extractIsoDate(nextEp?.air_date);
      if (!todayStr || !nextAir || nextAir >= todayStr) return true;
    }
  }

  return false;
}

export function mergeSeasonDataWithTvMaze(currentSeasonData, tvMazeSeasonData, activeSeason) {
  if (!tvMazeSeasonData || !Array.isArray(tvMazeSeasonData.episodes) || tvMazeSeasonData.episodes.length === 0) {
    return currentSeasonData;
  }
  const curEps = Array.isArray(currentSeasonData?.episodes) ? currentSeasonData.episodes : [];
  if (curEps.length === 0) return tvMazeSeasonData;

  const curMap = new Map();
  for (const ep of curEps) {
    if (Number.isInteger(ep?.episode_number) && ep.episode_number > 0) {
      curMap.set(ep.episode_number, { ...ep });
    }
  }

  let compared = 0;
  let conflicts = 0;
  for (const tvEp of tvMazeSeasonData.episodes) {
    const curEp = curMap.get(tvEp.episode_number);
    if (!curEp) continue;
    const dCur = extractIsoDate(curEp.air_date);
    const dTv = extractIsoDate(tvEp.air_date);
    if (dCur && dTv) {
      compared += 1;
      if (Math.abs(daysBetweenIsoDates(dCur, dTv)) > 45) conflicts += 1;
    }
  }
  if (compared > 0 && conflicts * 2 >= compared) {
    return currentSeasonData;
  }

  let added = 0;
  for (const tvEp of tvMazeSeasonData.episodes) {
    const curEp = curMap.get(tvEp.episode_number);
    if (!curEp) {
      curMap.set(tvEp.episode_number, { ...tvEp, season_number: activeSeason });
      added += 1;
    } else if (!extractIsoDate(curEp.air_date) && extractIsoDate(tvEp.air_date)) {
      curEp.air_date = tvEp.air_date;
      added += 1;
    }
  }

  if (added === 0) return currentSeasonData;

  const mergedEpisodes = [...curMap.values()].sort((a, b) => a.episode_number - b.episode_number);
  return {
    ...(currentSeasonData || {}),
    season_number: activeSeason,
    episodes: mergedEpisodes
  };
}
