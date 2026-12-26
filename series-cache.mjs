import { extractIsoDate, daysBetweenIsoDates } from "../shared/cinemeta-client.mjs";

export const SERIES_CACHE_SCHEMA_VERSION = "v9417";

export const SERIES_CACHE_TTLS = {
  AIRING_TODAY: 600,
  ONGOING: 1800,
  HIATUS: 21600,
  ENDED: 604800
};

export function buildMergedSeriesCacheKey(details, baseId, todayStr) {
  if (!details?.id) return null;
  const safeBase = baseId || `tmdb:${details.id}`;
  const isEnded = details.status === "Ended" || details.status === "Canceled";
  if (isEnded) {
    const lastAir = extractIsoDate(details.last_episode_to_air?.air_date || details.last_air_date);
    const ageDays = lastAir && todayStr ? daysBetweenIsoDates(todayStr, lastAir) : null;
    if (!lastAir || ageDays === null || ageDays > 14) {
      return `${SERIES_CACHE_SCHEMA_VERSION}:ended:${details.id}:${safeBase}`;
    }
  }
  return `${SERIES_CACHE_SCHEMA_VERSION}:live:${details.id}:${safeBase}:${todayStr || ""}`;
}

export function computeMergedEpisodesCacheTtl(videos, details, todayStr) {
  const isEnded = details?.status === "Ended" || details?.status === "Canceled";
  if (isEnded) return SERIES_CACHE_TTLS.ENDED;

  const reg = Array.isArray(videos)
    ? videos.filter((v) => Number.isInteger(v?.season) && v.season > 0 && Number.isInteger(v?.episode) && v.episode > 0)
    : [];

  let latestDate = null;
  let hasToday = false;
  let hasNearFuture = false;

  const lastAir = extractIsoDate(details?.last_episode_to_air?.air_date);
  const nextAir = extractIsoDate(details?.next_episode_to_air?.air_date);
  if (todayStr && (lastAir === todayStr || nextAir === todayStr)) hasToday = true;

  for (const v of reg) {
    const d = extractIsoDate(v?.released);
    if (!d) continue;
    if (todayStr && d === todayStr) hasToday = true;
    if (todayStr && d > todayStr) {
      const diff = daysBetweenIsoDates(d, todayStr);
      if (diff !== null && diff <= 14) hasNearFuture = true;
    }
    if (!latestDate || d > latestDate) latestDate = d;
  }

  if (hasToday) return SERIES_CACHE_TTLS.AIRING_TODAY;
  if (hasNearFuture) return SERIES_CACHE_TTLS.ONGOING;
  if (todayStr && latestDate) {
    const ageDays = daysBetweenIsoDates(todayStr, latestDate);
    if (ageDays !== null && ageDays >= -1 && ageDays <= 35) return SERIES_CACHE_TTLS.ONGOING;
  }
  return SERIES_CACHE_TTLS.HIATUS;
}

function buildEdgeCacheUrl(cacheKey) {
  return `https://nuvio-edge-cache.internal/${SERIES_CACHE_SCHEMA_VERSION}/series-videos/${encodeURIComponent(cacheKey)}`;
}

export async function readMergedVideosEdgeCache(cache, cacheKey) {
  if (!cache || !cacheKey) return null;
  try {
    const res = await cache.match(new Request(buildEdgeCacheUrl(cacheKey)));
    if (!res || !res.ok) return null;
    const data = await res.json();
    return data && Array.isArray(data.videos) ? data : null;
  } catch {
    return null;
  }
}

export async function writeMergedVideosEdgeCache(cache, cacheKey, payload, ttlSec, ctx = null) {
  if (!cache || !cacheKey || !payload || !Array.isArray(payload.videos) || payload.videos.length === 0) return false;
  const safeTtl = Math.max(60, Math.min(Number(ttlSec) || SERIES_CACHE_TTLS.ONGOING, SERIES_CACHE_TTLS.ENDED));
  try {
    const req = new Request(buildEdgeCacheUrl(cacheKey));
    const res = new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${safeTtl}`
      }
    });
    const putPromise = cache.put(req, res).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(putPromise);
    else await putPromise;
    return true;
  } catch {
    return false;
  }
}
