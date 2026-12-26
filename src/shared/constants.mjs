/**
 * Nuvio Ultimate Cinematic Pro — Shared Constants (Single Source of Truth)
 * Used by both Cloudflare Worker (worker.js) and External Scanner (scanner.mjs).
 */

export const ADDON_VERSION = "9.4.25";
export const RENDER_VERSION = "9.4.25";
// Identifies the drawing itself. Raise it only when a badge looks different: every other release
// must keep the posters that are already drawn.
export const POSTER_ART_VERSION = "1";
export const SCANNER_VERSION = "9.4.25";
export const STATIC_ADDON_ID = "com.nuvio.ultimate.tmdb.pro";

export const LOCK_NAMESPACE = "v-lock-kv-v1";
export const AWARDS_KV_KEY = `${LOCK_NAMESPACE}:awards:tmdb-v1`;
export const PREBUILT_KV_KEY = `${LOCK_NAMESPACE}:prebuilt:catalogs-v1`;
export const HEARTBEAT_KV_KEY = `${LOCK_NAMESPACE}:scanner:heartbeat`;
export const SCHEDULE_KV_KEY = `${LOCK_NAMESPACE}:scanner:schedule-v1`;

export const MOVIE_FILTER_VER = "strict-v12";
export const SERIES_LOCK_VER = "seq-v13";
export const NEW_DIGITAL_TTL_DAYS = 21;

export const MOVIE_WINDOW = 180;
export const MOVIE_EARLY_TTL_SEC = 72 * 3600;
export const MOVIE_EARLY_VALID_MS = MOVIE_EARLY_TTL_SEC * 1000;
export const SERIES_LOCK_TTL_SEC = 12 * 3600;
export const SERIES_LOCK_MAX_AGE_MS = SERIES_LOCK_TTL_SEC * 1000;

export const MAX_FUTURE_DAYS_MOVIE = 120;
export const MAX_FUTURE_DAYS_SERIES = 30;
// Time from the start of a run after which the early-release search stops and publishing begins.
// Normal search: about 200 s. GitHub stops the whole job after 15 minutes.
export const SCAN_BUDGET_MS = 9 * 60 * 1000;
export const PREBUILT_MAX_AGE_MS = 90 * 60 * 1000;

export const ARABIC_MONTHS = [
  "يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
  "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"
];

export const EXCLUDED_INDIAN_LANGS = new Set([
  "hi", "ta", "ml", "te", "kn", "mr", "bn", "pa", "gu", "or", "as"
]);
export const EXCLUDED_INDIAN_LANGS_PARAM = "hi|ta|ml|te|kn|mr|bn|pa|gu|or|as";

export const EXCLUDED_TV_GENRES = new Set([10763, 10764, 10767]);
export const EXCLUDED_TODAY_TV_GENRES = new Set([10763, 10764, 10766, 10767]);

export const BLOCKED_LGBT_KEYWORDS = [
  "boys' love", "girls' love", "lgbt", "lgbtq", "queer",
  "same-sex romance", "gay romance", "lesbian romance"
];

export const GUARANTEED_OSCAR_IDS = new Set([
  597, 155, 27205, 157336, 129, 496243, 872585, 475557, 438631, 693134,
  238, 240, 424, 13, 122, 120, 121, 98, 680, 274, 769, 14, 857, 603, 197,
  389, 11216, 637, 244786, 313369, 376867, 490132, 545611, 76600, 19995,
  335984, 76341, 281957, 194662, 76203, 49047, 68718, 1422, 6977, 7345,
  12, 862, 10193, 10681, 14160, 150540, 354912, 324857, 508442, 555604, 508883
]);

export const DATA_SOURCES_ATTRIBUTION = [
  { name: "TMDB", url: "https://www.themoviedb.org", role: "Primary metadata, artwork, and external IDs" },
  { name: "Cinemeta", url: "https://v3-cinemeta.strem.io", role: "Stremio/IMDb episode compatibility and season splitting" },
  { name: "TVMaze", url: "https://www.tvmaze.com", license: "CC BY-SA 4.0", role: "On-demand missing episode rescue" }
];
