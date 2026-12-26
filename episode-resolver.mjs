import {
  extractIsoDate,
  daysBetweenIsoDates,
  filterPhantomFutureEpisodes
} from "./cinemeta-client.mjs";
import { normalizeTitleForMatch } from "./tvmaze-client.mjs";

function isRegularEpisode(v) {
  return Number.isInteger(v?.season) && v.season > 0 && Number.isInteger(v?.episode) && v.episode > 0;
}

export function isGenericEpisodeTitle(title, episodeNum = null) {
  if (typeof title !== "string" || !title.trim()) return true;
  const t = title.trim().toLowerCase();
  if (t === "tba" || t === "tbd" || t === "ova" || t === "special" || t === "extra") return true;
  if (/^(episode|ep|special|ova|extra|bonus)\s*#?\d+$/i.test(t)) return true;
  if (/^(الحلقة|حلقة|الحلقة الخاصة|خاصة)\s*\d*$/i.test(t)) return true;
  if (episodeNum !== null && (t === `episode ${episodeNum}` || t === `الحلقة ${episodeNum}` || t === `حلقة ${episodeNum}`)) {
    return true;
  }
  return false;
}

function titleTokenSimilarity(normA, normB) {
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  if (normA.length >= 4 && normB.length >= 4 && (normA.includes(normB) || normB.includes(normA))) {
    return Math.min(normA.length, normB.length) / Math.max(normA.length, normB.length);
  }
  const stopWords = new Set(["the", "a", "an", "of", "in", "on", "to", "and", "part", "ep", "episode", "special"]);
  const tokA = new Set(normA.split(" ").filter((w) => w.length >= 2 && !stopWords.has(w)));
  const tokB = new Set(normB.split(" ").filter((w) => w.length >= 2 && !stopWords.has(w)));
  if (tokA.size === 0 || tokB.size === 0) return 0;
  let inter = 0;
  for (const w of tokA) {
    if (tokB.has(w)) inter += 1;
  }
  return inter / Math.max(tokA.size, tokB.size);
}

export function isDuplicateEpisodeByTitleAndDate(candidate, existingList) {
  if (!candidate || !existingList) return false;
  const candDate = extractIsoDate(candidate.released || candidate.air_date);
  const candRawTitle = candidate.title ?? candidate.name ?? "";
  const candEpNum = candidate.episode ?? candidate.episode_number ?? null;
  const candTitle = normalizeTitleForMatch(candRawTitle);
  if (!candDate || !candTitle || isGenericEpisodeTitle(candRawTitle, candEpNum)) return false;

  for (const ex of existingList) {
    if (!ex) continue;
    const exDate = extractIsoDate(ex.released || ex.air_date);
    const exRawTitle = ex.title ?? ex.name ?? "";
    const exEpNum = ex.episode ?? ex.episode_number ?? null;
    const exTitle = normalizeTitleForMatch(exRawTitle);
    if (!exDate || !exTitle || isGenericEpisodeTitle(exRawTitle, exEpNum)) continue;
    const dayDiff = Math.abs(daysBetweenIsoDates(candDate, exDate));
    if (dayDiff <= 1 && (exTitle === candTitle || titleTokenSimilarity(candTitle, exTitle) >= 0.75)) {
      return true;
    }
  }
  return false;
}

function episodeRichness(v) {
  let score = 0;
  if (!isGenericEpisodeTitle(v?.title, v?.episode)) score += 2;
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

export function detectSeasonDistributionConflict(currentVideos, details = null, candidateVideos = null) {
  const curReg = Array.isArray(currentVideos) ? currentVideos.filter(isRegularEpisode) : [];
  if (curReg.length === 0) return { conflict: false, reason: null };

  const curCounts = new Map();
  let curMaxSeason = 0;
  for (const v of curReg) {
    curCounts.set(v.season, (curCounts.get(v.season) || 0) + 1);
    if (v.season > curMaxSeason) curMaxSeason = v.season;
  }

  const candReg = Array.isArray(candidateVideos) ? candidateVideos.filter(isRegularEpisode) : [];
  const candCounts = new Map();
  let candMaxSeason = 0;
  for (const v of candReg) {
    candCounts.set(v.season, (candCounts.get(v.season) || 0) + 1);
    if (v.season > candMaxSeason) candMaxSeason = v.season;
  }

  if (candReg.length > 0 && curCounts.size >= 2 && candCounts.size >= 2) {
    let overflowSeason = null;
    let underflowSeason = null;
    for (const [sn, cCount] of curCounts.entries()) {
      if (candCounts.has(sn) && cCount > candCounts.get(sn)) overflowSeason = sn;
    }
    for (const [sn, caCount] of candCounts.entries()) {
      if ((curCounts.get(sn) || 0) < caCount) underflowSeason = sn;
    }
    if (overflowSeason !== null && underflowSeason !== null) {
      return { conflict: true, reason: `season_count_shift_candidate:S${overflowSeason}` };
    }
  }

  let twoSourceConsensus = false;
  if (candReg.length > 0 && curMaxSeason >= 2 && candMaxSeason >= curMaxSeason) {
    let allEarlierSeasonsCompatible = true;
    for (let sn = 1; sn < curMaxSeason; sn++) {
      const cA = curCounts.get(sn) || 0;
      const cB = candCounts.get(sn) || 0;
      if (cA === 0 || cB === 0 || Math.abs(cA - cB) > 1) {
        allEarlierSeasonsCompatible = false;
        break;
      }
    }
    if (allEarlierSeasonsCompatible && candCounts.has(curMaxSeason)) {
      twoSourceConsensus = true;
    }
  }

  if (details && Array.isArray(details.seasons)) {
    const tmdbCounts = new Map();
    let tmdbMaxSeason = 0;
    for (const s of details.seasons) {
      const sn = Number(s?.season_number || 0);
      const ec = Number(s?.episode_count || 0);
      if (sn > 0 && ec > 0) {
        tmdbCounts.set(sn, ec);
        if (sn > tmdbMaxSeason) tmdbMaxSeason = sn;
      }
    }
    if (tmdbCounts.size > 0) {
      if (curMaxSeason > tmdbMaxSeason) {
        if (twoSourceConsensus) return { conflict: false, reason: null, consensus: "cinemeta_tvmaze" };
        return { conflict: true, reason: "more_seasons_than_tmdb" };
      }
      let overflowSeason = null;
      let underflowSeason = null;
      for (const [sn, cCount] of curCounts.entries()) {
        if (tmdbCounts.has(sn) && cCount > tmdbCounts.get(sn)) overflowSeason = sn;
      }
      for (const [sn, tCount] of tmdbCounts.entries()) {
        if ((curCounts.get(sn) || 0) < tCount) underflowSeason = sn;
      }
      if (overflowSeason !== null && underflowSeason !== null) {
        if (twoSourceConsensus) return { conflict: false, reason: null, consensus: "cinemeta_tvmaze" };
        return { conflict: true, reason: `season_count_shift_tmdb:S${overflowSeason}` };
      }
    }
  }

  return { conflict: false, reason: null };
}

export function isCrossSeasonDateDuplicate(candidate, existingList) {
  if (!candidate || !Array.isArray(existingList)) return false;
  const candDate = extractIsoDate(candidate.released || candidate.air_date);
  if (!candDate || !Number.isInteger(candidate.season)) return false;
  const candRawTitle = candidate.title ?? candidate.name ?? "";
  const candEpNum = candidate.episode ?? candidate.episode_number ?? null;
  const candGeneric = isGenericEpisodeTitle(candRawTitle, candEpNum);
  const candTitle = normalizeTitleForMatch(candRawTitle);

  for (const ex of existingList) {
    if (!ex || !Number.isInteger(ex.season) || ex.season === candidate.season) continue;
    const exDate = extractIsoDate(ex.released || ex.air_date);
    if (!exDate || exDate !== candDate) continue;
    const exRawTitle = ex.title ?? ex.name ?? "";
    const exEpNum = ex.episode ?? ex.episode_number ?? null;
    if (candGeneric || isGenericEpisodeTitle(exRawTitle, exEpNum)) return true;
    const exTitle = normalizeTitleForMatch(exRawTitle);
    if (candTitle && exTitle && (candTitle === exTitle || titleTokenSimilarity(candTitle, exTitle) >= 0.6)) return true;
  }
  return false;
}

export function findActiveSeasonNeedingSupplement(videos, details, todayStr = null) {
  if (!details || typeof details !== "object") return null;
  const regVideos = Array.isArray(videos) ? videos.filter(isRegularEpisode) : [];
  const tmdbRegSeasons = Array.isArray(details.seasons)
    ? details.seasons
        .filter((s) => Number(s?.season_number) > 0 && Number(s?.episode_count) > 0)
        .sort((a, b) => Number(a.season_number) - Number(b.season_number))
    : [];

  const maxTmdbSeason = tmdbRegSeasons.length > 0
    ? Number(tmdbRegSeasons[tmdbRegSeasons.length - 1].season_number)
    : 0;
  const lastEp = details.last_episode_to_air;
  const nextEp = details.next_episode_to_air;
  const lastS = Number(lastEp?.season_number || 0);
  const lastE = Number(lastEp?.episode_number || 0);
  const nextS = Number(nextEp?.season_number || 0);
  const nextE = Number(nextEp?.episode_number || 0);

  const activeSeason = Math.max(maxTmdbSeason, lastS, nextS);
  if (!Number.isInteger(activeSeason) || activeSeason <= 0) return null;

  let maxVideoSeason = 0;
  let latestAirDate = null;
  let hasFutureEp = false;
  const epKeys = new Set();

  for (const v of regVideos) {
    if (v.season > maxVideoSeason) maxVideoSeason = v.season;
    epKeys.add(`${v.season}:${v.episode}`);
    const d = extractIsoDate(v.released);
    if (d) {
      if (!latestAirDate || d > latestAirDate) latestAirDate = d;
      if (todayStr && d > todayStr) hasFutureEp = true;
    }
  }

  const distCheck = detectSeasonDistributionConflict(regVideos, details);
  const seasonSplitDiffers = distCheck.conflict || (maxVideoSeason > 0 && maxTmdbSeason > 0 && maxVideoSeason > maxTmdbSeason);
  const isEnded = details.status === "Ended" || details.status === "Canceled";

  if (!seasonSplitDiffers) {
    if (lastS > 0 && lastE > 0 && !epKeys.has(`${lastS}:${lastE}`)) {
      return { seasonNumber: lastS, reason: "missing_last_aired", needsTmdb: true, needsTvMaze: true };
    }

    if (nextS > 0 && nextE > 0 && !epKeys.has(`${nextS}:${nextE}`)) {
      const nextAir = extractIsoDate(nextEp?.air_date);
      if (!isEnded && (!todayStr || !nextAir || nextAir >= todayStr)) {
        return { seasonNumber: nextS, reason: "missing_next_scheduled", needsTmdb: true, needsTvMaze: true };
      }
    }

    const activeMeta = tmdbRegSeasons.find((s) => Number(s.season_number) === activeSeason);
    const expectedCount = Number(activeMeta?.episode_count || 0);
    const activeSeasonCount = regVideos.filter((v) => v.season === activeSeason).length;
    if (expectedCount > 0 && activeSeasonCount < expectedCount) {
      const isSeverelyShort = expectedCount >= 4 && activeSeasonCount < Math.floor(expectedCount * 0.5);
      return {
        seasonNumber: activeSeason,
        reason: "active_season_under_count",
        needsTmdb: true,
        needsTvMaze: isEnded || isSeverelyShort
      };
    }
  } else {
    const lastAirDate = extractIsoDate(lastEp?.air_date);
    if (lastAirDate && (!latestAirDate || daysBetweenIsoDates(lastAirDate, latestAirDate) > 5)) {
      return { seasonNumber: activeSeason, reason: "split_season_air_lag", needsTmdb: false, needsTvMaze: true };
    }
  }

  if (!isEnded && todayStr && latestAirDate && !hasFutureEp) {
    const ageDays = daysBetweenIsoDates(todayStr, latestAirDate);
    if (ageDays >= 8 && ageDays <= 35) {
      return {
        seasonNumber: activeSeason,
        reason: "ongoing_stale_season",
        needsTmdb: !seasonSplitDiffers,
        needsTvMaze: true
      };
    }
  }

  return null;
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
    const candRawTitle = cand?.title || "";
    const candTitle = normalizeTitleForMatch(candRawTitle);
    const candGeneric = isGenericEpisodeTitle(candRawTitle, cand?.episode);
    const candDate = extractIsoDate(cand?.released);

    const isDup = kept.some((existing) => {
      if (cand?.tvMazeId && existing?.tvMazeId && Number(cand.tvMazeId) === Number(existing.tvMazeId)) {
        return true;
      }

      const exRawTitle = existing?.title || "";
      const exTitle = normalizeTitleForMatch(exRawTitle);
      const exGeneric = isGenericEpisodeTitle(exRawTitle, existing?.episode);
      const exDate = extractIsoDate(existing?.released);

      if (!candGeneric && !exGeneric && candTitle && exTitle && candTitle === exTitle) {
        return true;
      }

      if (candDate && exDate) {
        const diff = Math.abs(daysBetweenIsoDates(candDate, exDate));
        if (diff <= 2) {
          if (candGeneric || exGeneric) return true;
          if (titleTokenSimilarity(candTitle, exTitle) >= 0.5) return true;
        }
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

  const distConflict = detectSeasonDistributionConflict(currentReg, details, tvMazeReg);
  if (distConflict.conflict) {
    return { videos: safeCurrent, rescued: false, addedCount: 0, enrichedCount: 0, addedSpecials: 0, reason: distConflict.reason };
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

  const tvMazeNewEpisodes = [];
  let enrichedCount = 0;
  const existingValues = [...currentMap.values()];

  for (const tvEp of tvMazeReg) {
    const key = `${tvEp.season}:${tvEp.episode}`;
    const curEp = currentMap.get(key);
    if (!curEp) {
      if (!isDuplicateEpisodeByTitleAndDate(tvEp, existingValues) && !isCrossSeasonDateDuplicate(tvEp, existingValues)) {
        tvMazeNewEpisodes.push({ ...tvEp });
      }
      continue;
    }

    let changed = false;
    if (isGenericEpisodeTitle(curEp.title, curEp.episode) && !isGenericEpisodeTitle(tvEp.title, tvEp.episode)) {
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

  let latestSeasonDate = null;
  let hasFutureEp = false;
  for (const ep of eps) {
    const d = extractIsoDate(ep?.air_date);
    if (d) {
      if (!latestSeasonDate || d > latestSeasonDate) latestSeasonDate = d;
      if (todayStr && d > todayStr) hasFutureEp = true;
    }
  }

  if (lastAirDate) {
    if (!latestSeasonDate || daysBetweenIsoDates(lastAirDate, latestSeasonDate) > 21) {
      return true;
    }
  }

  const isEnded = details.status === "Ended" || details.status === "Canceled";
  if (expectedCount >= 4 && eps.length < Math.floor(expectedCount * 0.5)) {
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

  if (!isEnded && todayStr && latestSeasonDate && !hasFutureEp) {
    const ageDays = daysBetweenIsoDates(todayStr, latestSeasonDate);
    if (ageDays >= 8 && ageDays <= 35) return true;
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

  const existingValues = [...curMap.values()];
  let added = 0;
  for (const tvEp of tvMazeSeasonData.episodes) {
    const curEp = curMap.get(tvEp.episode_number);
    if (!curEp) {
      if (isDuplicateEpisodeByTitleAndDate(tvEp, existingValues)) {
        continue;
      }
      const nextEp = { ...tvEp, season_number: activeSeason };
      curMap.set(tvEp.episode_number, nextEp);
      existingValues.push(nextEp);
      added += 1;
    } else {
      let enriched = false;
      if (!extractIsoDate(curEp.air_date) && extractIsoDate(tvEp.air_date)) {
        curEp.air_date = tvEp.air_date;
        enriched = true;
      }
      if (isGenericEpisodeTitle(curEp.name, curEp.episode_number) && !isGenericEpisodeTitle(tvEp.name, tvEp.episode_number)) {
        curEp.name = tvEp.name;
        enriched = true;
      }
      if (enriched) added += 1;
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
