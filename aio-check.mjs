/**
 * Manual AIOStreams Diagnostic Tool — Always synced with scanner.mjs (v9.4.3).
 * Usage:
 *   node scripts/aio-check.mjs movie tt10872600
 *   node scripts/aio-check.mjs series tt0944947 1 1
 */

import {
  fetchAioStreams,
  evaluateMovieStreams,
  evaluateSeriesEpisodeStreams,
  movieCalendar,
  releaseDay
} from "../scanner.mjs";

const TMDB_API_KEY = (process.env.TMDB_API_KEY || "").trim();
const AIOSTREAMS_URL = (process.env.AIOSTREAMS_URL || "").trim();

if (!TMDB_API_KEY || !AIOSTREAMS_URL) {
  console.error("Missing TMDB_API_KEY or AIOSTREAMS_URL environment variables.");
  process.exit(1);
}

const [mediaType = "movie", rawId = "", seasonArg = "1", epArg = "1"] = process.argv.slice(2);
if (!rawId) {
  console.error("Usage: node scripts/aio-check.mjs <movie|series> <imdbId|tmdbId> [season] [episode]");
  process.exit(1);
}

const isMovie = mediaType === "movie";
const endpoint = isMovie ? "movie" : "tv";
const todayStr = releaseDay();

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

async function run() {
  let tmdbId = rawId.replace(/^tmdb:/, "");
  if (rawId.startsWith("tt")) {
    const found = await fetchJson(
      `https://api.themoviedb.org/3/find/${encodeURIComponent(rawId)}?api_key=${TMDB_API_KEY}&external_source=imdb_id`
    );
    const hits = isMovie ? found.movie_results : found.tv_results;
    if (!hits?.length) throw new Error(`TMDB entry not found for ${rawId}`);
    tmdbId = String(hits[0].id);
  }

  const append = isMovie
    ? "release_dates,external_ids,alternative_titles,translations"
    : "external_ids,alternative_titles,translations";
  const details = await fetchJson(
    `https://api.themoviedb.org/3/${endpoint}/${tmdbId}?api_key=${TMDB_API_KEY}&language=en-US&append_to_response=${append}`
  );
  const imdbId = details.external_ids?.imdb_id;
  if (!imdbId) throw new Error("No IMDb ID found on TMDB.");

  if (isMovie) {
    const cal = movieCalendar(details, todayStr);
    const res = await fetchAioStreams("movie", imdbId);
    const rejections = {};
    const evalRes = res.fetchOk
      ? evaluateMovieStreams(res.streams, details, cal.isUnreleased, true, (k) => {
          rejections[k] = (rejections[k] || 0) + 1;
        })
      : null;
    console.log(JSON.stringify({
      type: "movie",
      title: details.title,
      tmdbId,
      imdbId,
      day: todayStr,
      calendar: cal,
      fetchOk: res.fetchOk,
      totalStreams: res.streams.length,
      evaluation: evalRes,
      rejections
    }, null, 2));
  } else {
    const season = Number(seasonArg) || 1;
    const episode = Number(epArg) || 1;
    const seasonData = await fetchJson(
      `https://api.themoviedb.org/3/tv/${tmdbId}/season/${season}?api_key=${TMDB_API_KEY}&language=en-US`
    );
    const res = await fetchAioStreams("series", `${imdbId}:${season}:${episode}`);
    const evalRes = res.fetchOk
      ? evaluateSeriesEpisodeStreams(res.streams, details, season, episode, seasonData)
      : null;
    console.log(JSON.stringify({
      type: "series",
      title: details.name,
      tmdbId,
      imdbId,
      season,
      episode,
      day: todayStr,
      fetchOk: res.fetchOk,
      totalStreams: res.streams.length,
      evaluation: evalRes
    }, null, 2));
  }
}

run().catch((err) => {
  console.error("[AIO-CHECK ERROR]", err?.message || err);
  process.exit(1);
});
