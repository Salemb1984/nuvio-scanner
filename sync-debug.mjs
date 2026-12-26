import { ADDON_VERSION } from "../shared/constants.mjs";
import { releaseDay } from "../shared/calendar.mjs";
import { applyUnifiedPosterStateToLive, deriveTimeAwareEpisodePresentation } from "../shared/poster-state.mjs";
import { kURL } from "../poster-engine.mjs";

export async function buildSyncDiagnosticReport({
  rawId, apiKey, env, workerOrigin, fetchTmdbJson, determineLiveStatus,
  resolveSnapshot, buildBannerUrl, probeCatalog = null, probeMeta = null,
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

  const [details, snap] = await Promise.all([
    fetchTmdbJson(`https://api.themoviedb.org/3/tv/${tmdbId}?api_key=${apiKey}&language=en-US&append_to_response=external_ids`, 60, 4500, 1),
    resolveSnapshot()
  ]);
  if (!details?.id) return { ok: false, status: 404, error: `TMDB series ${tmdbId} not found` };

  const imdbId = details?.external_ids?.imdb_id || null;
  const activeSeason = Math.max(1, Number(details.next_episode_to_air?.season_number || details.last_episode_to_air?.season_number || 1));
  const activeSeasonData = await fetchTmdbJson(`https://api.themoviedb.org/3/tv/${details.id}/season/${activeSeason}?api_key=${apiKey}&language=en-US`, 60, 4500, 1);
  const seasonSnapshot = new Map();
  if (activeSeasonData) seasonSnapshot.set(activeSeason, activeSeasonData);

  const liveStatus = await determineLiveStatus(details, seasonSnapshot);
  const centralEntry = snap?.posterState?.entries?.[String(details.id)] || null;
  const unifiedStatus = applyUnifiedPosterStateToLive(liveStatus, centralEntry, details, {
    todayStr, seasonData: activeSeasonData, dataCompleteness: activeSeasonData ? "complete" : "partial_no_season"
  });

  const genId = snap?.generationId || null;
  const expectedLabel = unifiedStatus?.label || null;
  const expectedHash = unifiedStatus?.stateHash || null;
  const posterBase = details.poster_path ? `https://image.tmdb.org/t/p/w500${details.poster_path}` : null;
  const tvSvgUrl = posterBase && expectedLabel
    ? buildBannerUrl(workerOrigin, env, posterBase, expectedLabel, unifiedStatus.pillColor || unifiedStatus.textColor, unifiedStatus.secondaryLabel, expectedHash)
    : null;
  const ipadJpegUrl = tvSvgUrl ? kURL(tvSvgUrl, "jpeg", workerOrigin, env || {}) : null;

  const catalogRows = [];
  const bundleDay = snap?.prebuilt?.day || null;
  if (snap?.prebuilt?.catalogs && typeof snap.prebuilt.catalogs === "object") {
    const ids = new Set([`tmdb:${details.id}`, ...(imdbId ? [imdbId] : [])]);
    for (const [catId, rows] of Object.entries(snap.prebuilt.catalogs)) {
      if (!Array.isArray(rows)) continue;
      const hit = rows.find((r) => r && ids.has(r.id));
      if (!hit) continue;
      let effLabel = hit.label || null, effHash = hit.stateHash || null;
      if (bundleDay && bundleDay !== todayStr && hit.label) {
        const rolled = deriveTimeAwareEpisodePresentation({ label: hit.label, color: hit.color, airDate: hit.airDate || bundleDay, rangeStart: hit.rangeStart, rangeEnd: hit.rangeEnd, lastVerifiedEp: hit.lastVerifiedEp, season: hit.season, isFullSeason: hit.label === "الموسم كامل" }, todayStr);
        effLabel = rolled.expired ? null : (rolled.entry?.label || hit.label);
        effHash = rolled.expired ? null : (rolled.entry?.stateHash || hit.stateHash);
      }
      const isMatch = effLabel === expectedLabel && (!expectedHash || !effHash || effHash === expectedHash);
      catalogRows.push({ route: catId, generationId: snap.prebuilt.generationId || genId, label: effLabel, stateHash: effHash, status: !isMatch ? "mismatch" : (snap?.source === "previous" ? "fallback" : "verified"), matches: isMatch });
    }
  }

  const probe = async (route, fn) => {
    if (typeof fn !== "function") return { route, generationId: genId, label: expectedLabel, stateHash: expectedHash, status: "inferred", matches: null };
    try {
      const r = await fn({ tmdbId: details.id, imdbId, expectedLabel, expectedHash });
      if (!r) return { route, generationId: genId, label: null, stateHash: null, status: "unavailable", matches: false };
      const genOk = !genId || !r.generationId || r.generationId === genId;
      const ok = r.label === expectedLabel && (!expectedHash || !r.stateHash || r.stateHash === expectedHash) && genOk;
      return { route, generationId: r.generationId || genId, label: r.label ?? null, stateHash: r.stateHash ?? null, status: ok ? "verified" : (!genOk ? "stale" : "mismatch"), matches: ok };
    } catch { return { route, generationId: genId, label: null, stateHash: null, status: "unavailable", matches: false }; }
  };

  const [liveCatPath, metaPath] = await Promise.all([probe("live_search_and_catalog", probeCatalog), probe("meta_details", probeMeta)]);
  const kvOk = !centralEntry?.label || centralEntry.label === expectedLabel;
  const svgOk = Boolean(!expectedHash || (tvSvgUrl && tvSvgUrl.includes(`v=${expectedHash}`)));
  const jpegHashOk = Boolean(!expectedHash || (ipadJpegUrl && ipadJpegUrl.includes(`v=${expectedHash}`)));
  const jpegStatus = !jpegHashOk ? "mismatch" : ((!ipadJpegUrl || ipadJpegUrl.includes("/p11/")) ? "verified" : "inferred");

  const paths = [
    { route: "kv_active_poster_state", generationId: snap?.posterState?.generationId || genId, label: centralEntry?.label || null, stateHash: centralEntry?.stateHash || null, status: !kvOk ? "mismatch" : (snap?.source === "previous" ? "fallback" : "verified"), matches: kvOk },
    ...catalogRows, liveCatPath, metaPath,
    { route: "poster_ipad_jpeg", generationId: genId, label: expectedLabel, stateHash: expectedHash, url: ipadJpegUrl, status: jpegStatus, matches: jpegHashOk },
    { route: "poster_tv_svg", generationId: genId, label: expectedLabel, stateHash: expectedHash, url: tvSvgUrl, status: svgOk ? "verified" : "mismatch", matches: svgOk }
  ];

  const hasFailure = paths.some((p) => p.status === "mismatch" || p.status === "stale" || p.status === "unavailable");
  const hasInferred = paths.some((p) => p.status === "inferred");
  return {
    ok: true, status: 200,
    report: {
      version: ADDON_VERSION, checkedAt: new Date().toISOString(), todayRiyadh: todayStr,
      series: { tmdbId: details.id, imdbId, name: details.name, activeSeason },
      snapshot: { consistent: Boolean(snap?.consistent), source: snap?.source || "none", slot: snap?.slot || null, generationId: genId, rollbackReason: snap?.rollbackReason || null },
      verificationLevel: hasInferred ? "partial" : "full",
      snapshotConsistent: Boolean(snap?.consistent !== false),
      responseConsistent: hasFailure || snap?.consistent === false ? false : (hasInferred || !snap?.consistent ? null : true),
      allPathsSynced: Boolean(snap?.consistent !== false && !hasFailure),
      allVerifiedSynced: Boolean(snap?.consistent !== false && !hasFailure && !hasInferred),
      paths
    }
  };
}
