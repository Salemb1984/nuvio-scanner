import { ADDON_VERSION } from "../shared/constants.mjs";
import { releaseDay, getBatchInfoFromSeason, getTrueOfficialAiredEpisodeFromSeason } from "../shared/calendar.mjs";
import { computeNextHalfHourIso } from "../shared/cron-guard.mjs";
import {
  getExpectedSeasonEpisodeCount,
  resolveTodayAnchorAndFloor,
  validateEpisodeBatchRange,
  applyUnifiedPosterStateToLive
} from "../shared/poster-state.mjs";

export async function buildPosterDiagnosticReport({
  rawId, apiKey, env, workerOrigin, fetchTmdbJson, determineLiveStatus,
  readPosterState, readPosterHistory = async () => null, readPrebuilt,
  readSnapshotPointer = async () => null, buildBannerUrl,
  todayStr = releaseDay(new Date())
}) {
  const cleaned = String(rawId || "").trim();
  if (!cleaned) return { ok: false, status: 400, error: "Missing series ID" };

  let tmdbId = null;
  if (/^\d+$/.test(cleaned)) tmdbId = cleaned;
  else if (/^tmdb:\d+$/i.test(cleaned)) tmdbId = cleaned.slice(5);
  else if (/^tt\d+$/i.test(cleaned)) {
    const found = await fetchTmdbJson(`https://api.themoviedb.org/3/find/${cleaned}?api_key=${apiKey}&external_source=imdb_id`, 300, 4500, 1);
    tmdbId = found?.tv_results?.[0]?.id ? String(found.tv_results[0].id) : null;
  }
  if (!tmdbId) return { ok: false, status: 404, error: `Could not resolve TMDB series ID from '${cleaned}'` };

  const details = await fetchTmdbJson(`https://api.themoviedb.org/3/tv/${tmdbId}?api_key=${apiKey}&language=en-US&append_to_response=external_ids`, 60, 4500, 1);
  if (!details?.id) return { ok: false, status: 404, error: `TMDB series ${tmdbId} not found` };

  const imdbId = details?.external_ids?.imdb_id || null;
  const lastEp = details.last_episode_to_air;
  const nextEp = details.next_episode_to_air;
  const activeSeason = Math.max(1, Number(nextEp?.season_number || lastEp?.season_number || 1));
  const expectedSeasonEpCount = getExpectedSeasonEpisodeCount(details, activeSeason);

  const [activeSeasonData, pointerDoc, posterStateDoc, posterHistoryDoc, prebuiltDoc] = await Promise.all([
    fetchTmdbJson(`https://api.themoviedb.org/3/tv/${details.id}/season/${activeSeason}?api_key=${apiKey}&language=en-US`, 60, 4500, 1),
    readSnapshotPointer(),
    readPosterState(),
    readPosterHistory(),
    readPrebuilt()
  ]);

  const seasonSnapshot = new Map();
  if (activeSeasonData) seasonSnapshot.set(activeSeason, activeSeasonData);

  const trueOfficialEp = getTrueOfficialAiredEpisodeFromSeason(details, activeSeason, todayStr, activeSeasonData);
  const effectiveLastEpNum = Math.max(
    lastEp && (!trueOfficialEp || Number(lastEp.season_number) === activeSeason) ? Number(lastEp.episode_number) : 0,
    trueOfficialEp
  );

  let effectiveAirStr = lastEp?.air_date || "";
  if (trueOfficialEp && activeSeasonData?.episodes) {
    const epObj = activeSeasonData.episodes.find((e) => Number(e?.episode_number) === effectiveLastEpNum);
    if (epObj?.air_date) effectiveAirStr = epObj.air_date;
  }

  const rawBatch = effectiveAirStr ? getBatchInfoFromSeason(activeSeasonData, effectiveAirStr, expectedSeasonEpCount) : null;
  const batchCheck = rawBatch ? validateEpisodeBatchRange(rawBatch, effectiveLastEpNum, { allowExceedAnchor: false }) : null;
  const todayBatch = getBatchInfoFromSeason(activeSeasonData, todayStr, expectedSeasonEpCount);
  const { todayAnchorEp, minFloorEp, rejectedAnchorEp } = resolveTodayAnchorAndFloor(details, activeSeasonData, activeSeason, todayStr);
  const todayBatchCheck = todayBatch ? validateEpisodeBatchRange(todayBatch, todayAnchorEp, { allowExceedAnchor: true, minFloorEp }) : null;

  const liveStatus = await determineLiveStatus(details, seasonSnapshot);
  const centralEntry = posterStateDoc?.entries?.[String(details.id)] || null;
  const unifiedStatus = applyUnifiedPosterStateToLive(liveStatus, centralEntry, details, {
    todayStr, seasonData: activeSeasonData, dataCompleteness: activeSeasonData ? "complete" : "partial_no_season"
  });
  const historyEvents = Array.isArray(posterHistoryDoc?.entries?.[String(details.id)]) ? posterHistoryDoc.entries[String(details.id)] : [];

  const posterUrl = details.poster_path && unifiedStatus?.label
    ? buildBannerUrl(workerOrigin, env, `https://image.tmdb.org/t/p/w500${details.poster_path}`, unifiedStatus.label, unifiedStatus.pillColor || unifiedStatus.textColor, unifiedStatus.secondaryLabel, unifiedStatus.stateHash)
    : null;

  const prebuiltMatches = [];
  if (prebuiltDoc?.catalogs && typeof prebuiltDoc.catalogs === "object") {
    const contentIds = new Set([`tmdb:${details.id}`, ...(imdbId ? [imdbId] : [])]);
    for (const [catId, rows] of Object.entries(prebuiltDoc.catalogs)) {
      if (!Array.isArray(rows)) continue;
      const hit = rows.find((r) => r && contentIds.has(r.id));
      if (hit) {
        prebuiltMatches.push({
          catalog: catId, label: hit.label || null, color: hit.color || null, stateHash: hit.stateHash || null,
          matchesUnified: hit.label === unifiedStatus?.label,
          hashMatchesUnified: Boolean(hit.stateHash && unifiedStatus?.stateHash && hit.stateHash === unifiedStatus.stateHash)
        });
      }
    }
  }

  const pointerGen = pointerDoc?.generationId || null;
  const prebuiltGen = prebuiltDoc?.generationId || null;
  const posterGen = posterStateDoc?.generationId || null;
  const generationsConsistent = Boolean(
    (!pointerGen || (prebuiltGen === pointerGen && posterGen === pointerGen)) &&
    (!prebuiltGen || !posterGen || prebuiltGen === posterGen)
  );

  return {
    ok: true,
    status: 200,
    report: {
      version: ADDON_VERSION, checkedAt: new Date().toISOString(), todayRiyadh: todayStr,
      snapshotSync: {
        activeSlot: pointerDoc?.activeSlot || null,
        previousSlot: pointerDoc?.previousSlot || null,
        pointerGenerationId: pointerGen,
        prebuiltGenerationId: prebuiltGen,
        posterStateGenerationId: posterGen,
        consistent: generationsConsistent
      },
      series: {
        tmdbId: details.id, imdbId, name: details.name, status: details.status, activeSeason, expectedSeasonEpCount,
        lastVerifiedOfficialEp: effectiveLastEpNum, effectiveAirDate: effectiveAirStr || null,
        todayAnchorEp, rejectedAnchorEp, priorAiredFloorEp: minFloorEp,
        lastEpisodeToAir: lastEp ? { season: lastEp.season_number, episode: lastEp.episode_number, airDate: lastEp.air_date } : null,
        nextEpisodeToAir: nextEp ? { season: nextEp.season_number, episode: nextEp.episode_number, airDate: nextEp.air_date } : null
      },
      batchValidation: {
        airedDateBatch: batchCheck ? { rawSameDayEps: batchCheck.rawEps, valid: batchCheck.valid, reason: batchCheck.reason, isFullSeasonSingleDrop: Boolean(rawBatch?.isFullSeasonSingleDrop), reachesSeasonEnd: Boolean(rawBatch?.reachesSeasonEnd), safeRange: batchCheck.isRange ? `${batchCheck.minEp}-${batchCheck.maxEp}` : String(batchCheck.maxEp) } : null,
        todayDateBatch: todayBatchCheck && todayBatchCheck.rawEps.length > 0 ? { rawSameDayEps: todayBatchCheck.rawEps, valid: todayBatchCheck.valid, reason: todayBatchCheck.reason, isFullSeasonSingleDrop: Boolean(todayBatch?.isFullSeasonSingleDrop), todayAnchorEp, rejectedAnchorEp, priorAiredFloorEp: minFloorEp } : null
      },
      centralState: centralEntry ? {
        episodeProgress: centralEntry.episodeProgress || { season: centralEntry.season, highestVerifiedEp: centralEntry.highestVerifiedEp ?? centralEntry.lastVerifiedEp ?? null },
        posterPresentation: centralEntry.posterPresentation || (centralEntry.label ? { label: centralEntry.label, color: centralEntry.color } : null),
        season: centralEntry.season, lastVerifiedEp: centralEntry.lastVerifiedEp,
        highestVerifiedEp: centralEntry.highestVerifiedEp ?? centralEntry.lastVerifiedEp ?? null,
        displayEpisode: centralEntry.displayEpisode ?? null, verificationStatus: centralEntry.verificationStatus || null,
        airDate: centralEntry.airDate || null, previousLabel: centralEntry.prevLabel || null, currentLabel: centralEntry.label,
        rejectedCandidateLabel: centralEntry.rejectedCandidateLabel || null, decision: centralEntry.decision || null,
        stateHash: centralEntry.stateHash || null, changedAt: centralEntry.changedAt || centralEntry.updatedAt || null,
        verifiedAt: centralEntry.verifiedAt || null, lastSuccessfulFetchAt: centralEntry.lastSuccessfulFetchAt || null
      } : null,
      history: historyEvents,
      resolution: {
        liveLabel: liveStatus?.label || null, liveBatchDecision: liveStatus?.batchDecision || null,
        finalLabel: unifiedStatus?.label || null, finalColor: unifiedStatus?.pillColor || unifiedStatus?.textColor || null,
        finalStateHash: unifiedStatus?.stateHash || null, decision: unifiedStatus?.unifiedDecision || null,
        rejectedLiveLabel: unifiedStatus?.rejectedLiveLabel || null, posterUrl
      },
      prebuiltCatalogs: prebuiltMatches,
      timing: {
        posterStateChangedAt: posterStateDoc?.changedAt || null,
        posterStateVerifiedAt: posterStateDoc?.verifiedAt || posterStateDoc?.updatedAt || null,
        posterStateGeneratedAt: posterStateDoc?.generatedAt || null,
        prebuiltBundleGeneratedAt: prebuiltDoc?.generatedAt || null,
        nextExpectedScanAt: computeNextHalfHourIso()
      }
    }
  };
}
