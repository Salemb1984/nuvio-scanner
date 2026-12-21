import {
  extractIsoDate,
  daysBetweenIsoDates,
  filterPhantomFutureEpisodes
} from "./cinemeta-client.mjs";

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
    return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0 };
  }

  if (!verifyIdentityCompatibility(tvMazeShow, details, matchedBy)) {
    return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0, reason: "identity_mismatch" };
  }

  const sanitizedTvMaze = filterPhantomFutureEpisodes(tvMazeVideos, details, todayStr);
  const currentReg = safeCurrent.filter(isRegularEpisode);
  const tvMazeReg = sanitizedTvMaze.filter(isRegularEpisode);
  if (tvMazeReg.length === 0) {
    return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0 };
  }

  if (currentReg.length === 0) {
    return {
      videos: sanitizedTvMaze,
      rescued: true,
      addedCount: tvMazeReg.length,
      enrichedCount: 0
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
      reason: "date_alignment_conflict"
    };
  }

  const tvMazeNewEpisodes = [];
  let enrichedCount = 0;

  for (const tvEp of tvMazeReg) {
    const key = `${tvEp.season}:${tvEp.episode}`;
    const curEp = currentMap.get(key);
    if (!curEp) {
      tvMazeNewEpisodes.push({ ...tvEp });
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
      return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0, reason: "no_quality_gain" };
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
  if (addedCount === 0 && enrichedCount === 0) {
    return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0 };
  }

  const currentSpecials = safeCurrent.filter((v) => v?.season === 0);
  const tvMazeSpecials = sanitizedTvMaze.filter((v) => v?.season === 0);
  const mergedSpecials = currentSpecials.length > 0 ? currentSpecials : tvMazeSpecials;

  const mergedRegular = [...currentMap.values()].sort(
    (a, b) => a.season - b.season || a.episode - b.episode
  );

  return {
    videos: [...mergedSpecials, ...mergedRegular],
    rescued: true,
    addedCount,
    enrichedCount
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
