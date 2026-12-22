import { ADDON_VERSION } from "../shared/constants.mjs";
import { releaseDay } from "../shared/calendar.mjs";
import {
  fetchCinemetaSeriesVideos,
  isCinemetaVideoListComplete,
  filterPhantomFutureEpisodes,
  extractIsoDate
} from "../shared/cinemeta-client.mjs";
import { shouldRescueEpisodesWithTvMaze, fetchTvMazeSeriesVideos } from "../shared/tvmaze-client.mjs";
import {
  findActiveSeasonNeedingSupplement,
  detectSeasonDistributionConflict,
  mergeTvMazeRescueVideos
} from "../shared/episode-resolver.mjs";
import { computeMergedEpisodesCacheTtl } from "./series-cache.mjs";

function isReg(v) {
  return Number.isInteger(v?.season) && v.season > 0 && Number.isInteger(v?.episode) && v.episode > 0;
}

function summarizeList(videos, activeSeason) {
  const reg = Array.isArray(videos) ? videos.filter(isReg) : [];
  let latestAirDate = null;
  let activeCount = 0;
  for (const v of reg) {
    if (v.season === activeSeason) activeCount += 1;
    const d = extractIsoDate(v.released);
    if (d && (!latestAirDate || d > latestAirDate)) latestAirDate = d;
  }
  return { totalRegular: reg.length, activeSeasonCount: activeCount, latestAirDate };
}

export async function buildSeriesDiagnosticReport({
  rawId,
  apiKey,
  fetchTmdbJson,
  todayStr = releaseDay(new Date())
}) {
  const cleaned = String(rawId || "").trim();
  if (!cleaned) return { ok: false, status: 400, error: "Missing series ID" };

  let tmdbId = null;
  if (/^\d+$/.test(cleaned)) tmdbId = cleaned;
  else if (/^tmdb:\d+$/i.test(cleaned)) tmdbId = cleaned.slice(5);
  else if (/^tt\d+$/i.test(cleaned)) {
    const found = await fetchTmdbJson(
      `https://api.themoviedb.org/3/find/${cleaned}?api_key=${apiKey}&external_source=imdb_id`,
      300, 4500, 1
    );
    tmdbId = found?.tv_results?.[0]?.id ? String(found.tv_results[0].id) : null;
  }
  if (!tmdbId) return { ok: false, status: 404, error: `Could not resolve TMDB series ID from '${cleaned}'` };

  const details = await fetchTmdbJson(
    `https://api.themoviedb.org/3/tv/${tmdbId}?api_key=${apiKey}&language=en-US&append_to_response=external_ids`,
    60, 4500, 1
  );
  if (!details?.id) return { ok: false, status: 404, error: `TMDB series ${tmdbId} not found` };

  const imdbId = details?.external_ids?.imdb_id || null;
  const tvdbId = details?.external_ids?.tvdb_id || null;
  const baseContentId = imdbId || `tmdb:${details.id}`;
  const tmdbRegSeasons = Array.isArray(details.seasons)
    ? details.seasons
        .filter((s) => Number(s?.season_number) > 0 && Number(s?.episode_count) > 0)
        .sort((a, b) => Number(a.season_number) - Number(b.season_number))
    : [];
  const activeSeason = Math.max(
    tmdbRegSeasons.at(-1)?.season_number || 0,
    Number(details.last_episode_to_air?.season_number || 0),
    Number(details.next_episode_to_air?.season_number || 0)
  );

  const [cinemetaRaw, tmdbActiveSeasonData, tvMazeRes] = await Promise.all([
    imdbId ? fetchCinemetaSeriesVideos(imdbId, 60) : Promise.resolve(null),
    activeSeason > 0
      ? fetchTmdbJson(
          `https://api.themoviedb.org/3/tv/${details.id}/season/${activeSeason}?api_key=${apiKey}&language=en-US`,
          60, 4500, 1
        )
      : Promise.resolve(null),
    fetchTvMazeSeriesVideos({ imdbId, tvdbId, baseContentId, details, cacheTtl: 60, includeMeta: true })
  ]);

  const cinemetaComplete = Boolean(imdbId && isCinemetaVideoListComplete(cinemetaRaw, details));
  const cinemetaSanitized = cinemetaComplete ? filterPhantomFutureEpisodes(cinemetaRaw, details, todayStr) : [];

  const tmdbActiveVideos = Array.isArray(tmdbActiveSeasonData?.episodes)
    ? tmdbActiveSeasonData.episodes
        .filter((ep) => Number.isInteger(Number(ep?.episode_number)) && Number(ep.episode_number) > 0)
        .map((ep) => {
          const epNum = Number(ep.episode_number);
          return {
            id: `${baseContentId}:${activeSeason}:${epNum}`,
            title: (ep.name && ep.name.trim()) ? ep.name.trim() : `Episode ${epNum}`,
            season: activeSeason,
            episode: epNum,
            released: ep.air_date ? `${ep.air_date}T00:00:00.000Z` : undefined,
            overview: ep.overview || "",
            thumbnail: ep.still_path ? `https://image.tmdb.org/t/p/w500${ep.still_path}` : undefined
          };
        })
    : [];

  let workingVideos = cinemetaComplete ? cinemetaSanitized : tmdbActiveVideos;
  const primarySource = cinemetaComplete ? "Cinemeta" : "TMDB";
  const distConflict = detectSeasonDistributionConflict(workingVideos, details);
  const initialGap = findActiveSeasonNeedingSupplement(workingVideos, details, todayStr);

  let tmdbSupplement = { attempted: false, addedCount: 0, reason: null };
  if (cinemetaComplete && initialGap?.needsTmdb && tmdbActiveVideos.length > 0) {
    const mergedTmdb = mergeTvMazeRescueVideos({
      currentVideos: workingVideos,
      tvMazeVideos: tmdbActiveVideos,
      details,
      todayStr,
      matchedBy: "imdb"
    });
    tmdbSupplement = {
      attempted: true,
      addedCount: mergedTmdb.addedCount,
      enrichedCount: mergedTmdb.enrichedCount,
      reason: mergedTmdb.reason || (mergedTmdb.rescued ? "merged" : "no_change")
    };
    if (mergedTmdb.rescued) workingVideos = mergedTmdb.videos;
  }

  const postTmdbGap = findActiveSeasonNeedingSupplement(workingVideos, details, todayStr);
  const needsTvMaze =
    shouldRescueEpisodesWithTvMaze(workingVideos, details, todayStr, { imdbId, tvdbId }) ||
    Boolean(postTmdbGap?.needsTvMaze);

  let tvMazeRescue = { attempted: false, addedCount: 0, reason: null };
  if (needsTvMaze && tvMazeRes?.videos?.length) {
    const mergedTv = mergeTvMazeRescueVideos({
      currentVideos: workingVideos,
      tvMazeVideos: tvMazeRes.videos,
      details,
      todayStr,
      tvMazeShow: tvMazeRes.show,
      matchedBy: tvMazeRes.matchedBy || "imdb"
    });
    tvMazeRescue = {
      attempted: true,
      addedCount: mergedTv.addedCount,
      enrichedCount: mergedTv.enrichedCount,
      reason: mergedTv.reason || (mergedTv.rescued ? "merged" : "no_change")
    };
    if (mergedTv.rescued) workingVideos = mergedTv.videos;
  }

  const finalSummary = summarizeList(workingVideos, activeSeason);
  const latestActiveEpisodes = workingVideos
    .filter((v) => v?.season === activeSeason)
    .sort((a, b) => a.episode - b.episode)
    .slice(-6)
    .map((v) => ({ season: v.season, episode: v.episode, title: v.title, released: extractIsoDate(v.released) }));

  return {
    ok: true,
    status: 200,
    report: {
      version: ADDON_VERSION,
      checkedAt: new Date().toISOString(),
      todayRiyadh: todayStr,
      series: {
        tmdbId: details.id,
        imdbId,
        tvdbId,
        name: details.name,
        status: details.status,
        firstAirDate: details.first_air_date || null,
        lastEpisodeToAir: details.last_episode_to_air
          ? { season: details.last_episode_to_air.season_number, episode: details.last_episode_to_air.episode_number, airDate: details.last_episode_to_air.air_date }
          : null,
        nextEpisodeToAir: details.next_episode_to_air
          ? { season: details.next_episode_to_air.season_number, episode: details.next_episode_to_air.episode_number, airDate: details.next_episode_to_air.air_date }
          : null
      },
      sources: {
        tmdb: {
          totalDeclared: tmdbRegSeasons.reduce((s, x) => s + Number(x.episode_count || 0), 0),
          activeSeason,
          activeSeasonFetchedCount: tmdbActiveVideos.length,
          seasons: tmdbRegSeasons.map((s) => ({ season: s.season_number, count: s.episode_count }))
        },
        cinemeta: { ...summarizeList(cinemetaRaw, activeSeason), completeGatePassed: cinemetaComplete },
        tvmaze: { matched: Boolean(tvMazeRes?.videos?.length), matchedBy: tvMazeRes?.matchedBy || null, ...summarizeList(tvMazeRes?.videos, activeSeason) }
      },
      resolution: {
        primarySource,
        seasonDistributionConflict: distConflict,
        initialGap,
        tmdbSupplement,
        tvMazeRescue,
        finalRegularCount: finalSummary.totalRegular,
        finalActiveSeasonCount: finalSummary.activeSeasonCount,
        recommendedEdgeCacheTtlSec: computeMergedEpisodesCacheTtl(workingVideos, details, todayStr),
        latestActiveEpisodes
      }
    }
  };
}
