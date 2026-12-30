// Fields of the details page that Nuvio reads besides the standard Stremio ones. All of them come
// from the TMDB details document that the page already requests.
import { MOVIE_WINDOW } from "../shared/constants.mjs";
import { formatArabicDayMonth, releaseDay } from "../shared/calendar.mjs";

const CAST_SIZE = 30;
const LINKED_CAST_SIZE = 6; // names in the standard `cast` and `links` fields
const DIRECTOR_LIMIT = 2;
const WRITER_LIMIT = 3;
const TRAILER_LIMIT = 10;
const COUNTRY_LIMIT = 2;
const CREATOR_LIMIT = 2;
const CREATOR_ROLE = "صانع المسلسل";
const DIRECTOR_ROLE = "مخرج";
const WRITER_ROLE = "كاتب";
// TMDB lists these under Writing, but they did not write the film.
const NOT_WRITER_JOBS = new Set(["Characters", "Storyboard"]);
const SCRIPT_JOBS = new Set(["Screenplay", "Writer", "Teleplay"]);
// TMDB release types, the theatrical release first: https://developer.themoviedb.org/reference/movie-release-dates
const RELEASE_TYPE_ORDER = [3, 2, 1, 4, 5, 6];

const isNamed = (person) => Boolean(person?.name?.trim());

export function topCast(details, size = LINKED_CAST_SIZE) {
  return (Array.isArray(details?.credits?.cast) ? details.credits.cast : []).slice(0, size).filter(isNamed);
}

function pickCrew(details, hasRole, limit) {
  const people = new Map();
  for (const person of Array.isArray(details?.credits?.crew) ? details.credits.crew : []) {
    if (isNamed(person) && hasRole(person) && !people.has(person.name.trim())) people.set(person.name.trim(), person);
  }
  return [...people.values()].slice(0, limit);
}

export const topDirectors = (details) => pickCrew(details, (person) => person.job === "Director", DIRECTOR_LIMIT);

// Those who wrote the script come before the author of the book it is based on.
export function topWriters(details) {
  const isWriter = (person) => person.department === "Writing" && !NOT_WRITER_JOBS.has(person.job);
  const script = pickCrew(details, (person) => isWriter(person) && SCRIPT_JOBS.has(person.job), WRITER_LIMIT);
  const names = new Set(script.map((person) => person.name.trim()));
  return [...script, ...pickCrew(details, (person) => isWriter(person) && !names.has(person.name.trim()), WRITER_LIMIT)].slice(0, WRITER_LIMIT);
}

const toPerson = ({ id, name, character, profile_path }) => ({
  name: name.trim(),
  ...(character?.trim() ? { character: character.trim() } : {}),
  ...(profile_path ? { photo: `https://image.tmdb.org/t/p/w185${profile_path}` } : {}),
  ...(Number(id) > 0 ? { tmdbId: Number(id) } : {})
});

// The mobile app merges people by name: someone with two roles gets one entry that says both.
function mergeRoles(entries) {
  const people = new Map();
  for (const person of entries) {
    const key = person.name.toLowerCase();
    const known = people.get(key);
    const roles = [...new Set([known?.character, person.character].filter(Boolean))].join(" • ");
    people.set(key, { ...person, ...known, ...(roles ? { character: roles } : {}) });
  }
  return [...people.values()];
}

const topCreators = (details) => (Array.isArray(details?.created_by) ? details.created_by : []).filter(isNamed).slice(0, CREATOR_LIMIT);

// Neither app has a field for a creator, so creators lead the cast with their role as the character.
const buildPeople = (details) =>
  mergeRoles([...topCreators(details).map((c) => ({ ...c, character: CREATOR_ROLE })), ...topCast(details, CAST_SIZE)].map(toPerson));

function findUsCertification(details) {
  const inUs = (doc) => (Array.isArray(doc?.results) ? doc.results : []).find((r) => r?.iso_3166_1 === "US");
  const releases = inUs(details?.release_dates)?.release_dates;
  if (Array.isArray(releases)) {
    const rank = (r) => { const i = RELEASE_TYPE_ORDER.indexOf(Number(r.type)); return i < 0 ? RELEASE_TYPE_ORDER.length : i; };
    const rated = releases.filter((r) => r?.certification?.trim()).sort((a, b) => rank(a) - rank(b));
    if (rated.length) return rated[0].certification.trim();
  }
  return inUs(details?.content_ratings)?.rating?.trim() || undefined;
}

export function buildAppExtras(details) {
  const cast = buildPeople(details);
  // No `character`: the TV app gives these people their role itself, and the mobile app reads only
  // their names, so `adaptMetaForMobile` adds them to its cast.
  const toCrew = ({ id, name, profile_path }) => toPerson({ id, name, profile_path });
  const directors = topDirectors(details).map(toCrew);
  const creators = new Set(topCreators(details).map((c) => c.name.trim()));
  const writers = topWriters(details).filter((w) => !creators.has(w.name.trim())).map(toCrew);
  const certification = findUsCertification(details);
  return {
    ...(cast.length ? { cast } : {}),
    ...(directors.length ? { directors } : {}),
    ...(writers.length ? { writers } : {}),
    ...(certification ? { certification } : {})
  };
}

// The Arabic names that the TV app shows for TMDB's genres. It translates them itself.
const ARABIC_GENRES = {
  "Action": "أكشن", "Adventure": "مغامرة", "Animation": "رسوم متحركة", "Comedy": "كوميديا", "Crime": "جريمة",
  "Documentary": "وثائقي", "Drama": "دراما", "Family": "عائلي", "Fantasy": "فانتازيا", "History": "تاريخ",
  "Horror": "رعب", "Music": "موسيقى", "Mystery": "غموض", "Romance": "رومانسي", "Science Fiction": "خيال علمي",
  "TV Movie": "فيلم تلفزيوني", "Thriller": "إثارة", "War": "حرب", "Western": "ويسترن",
  "Action & Adventure": "أكشن ومغامرات", "Kids": "أطفال", "News": "أخبار", "Reality": "برامج الواقع",
  "Sci-Fi & Fantasy": "خيال علمي وفانتازيا", "Soap": "أوبرا الصابون", "Talk": "برامج حوارية", "War & Politics": "حرب وسياسة"
};

// The page is saved once, in the TV app's form. The mobile app shows photos only from `cast`, and
// formats a full date in `releaseInfo`, where the TV app would print it as it is.
export function adaptMetaForMobile(meta) {
  const extras = meta.app_extras;
  const withRole = (people, character) => (Array.isArray(people) ? people : []).map((person) => ({ ...person, character }));
  const crew = [...withRole(extras?.directors, DIRECTOR_ROLE), ...withRole(extras?.writers, WRITER_ROLE)];
  if (crew.length) {
    const cast = extras.cast || [], isCreator = (person) => Boolean(person.character?.startsWith(CREATOR_ROLE));
    meta.app_extras = { ...extras, cast: mergeRoles([...cast.filter(isCreator), ...crew, ...cast.filter((person) => !isCreator(person))]) };
  }
  const day = String(meta.released || "").slice(0, 10);
  if (Array.isArray(meta.genres)) meta.genres = meta.genres.map((genre) => ARABIC_GENRES[genre] || genre);
  if (/^\d{4}$/.test(meta.releaseInfo) && day.startsWith(meta.releaseInfo + "-")) meta.releaseInfo = day;
  return meta;
}

// Official ones first, then trailers before teasers, then the latest. The TV app reads `source`,
// `name` and `type`; the mobile app also picks the one behind its header by `official` and date.
export function extractTrailers(details) {
  const videos = new Map();
  for (const v of Array.isArray(details?.videos?.results) ? details.videos.results : []) {
    if (v?.site === "YouTube" && v.key && ["Trailer", "Teaser"].includes(v.type) && !videos.has(v.key)) videos.set(v.key, v);
  }
  // TMDB files TV spots under the same types; they are kept only when there is nothing else.
  const found = [...videos.values()], full = found.filter((v) => !/\bTV[\s-]*Spot/i.test(v.name || ""));
  const trailers = (full.length ? full : found)
    .sort((a, b) => Number(b.official === true) - Number(a.official === true) ||
      Number(b.type === "Trailer") - Number(a.type === "Trailer") ||
      String(b.published_at || "").localeCompare(String(a.published_at || "")))
    .slice(0, TRAILER_LIMIT)
    .map((v) => ({
      source: v.key,
      type: v.type,
      ...(v.name?.trim() ? { name: v.name.trim() } : {}),
      ...(v.official === true ? { official: true } : {}),
      ...(v.published_at ? { publishedAt: v.published_at } : {})
    }));
  return trailers.length ? trailers : undefined;
}

export const UNRELEASED_STATUS = "لم يصدر بعد";
// `calendar` is the movieCalendar() that the badge uses, so the two never disagree. The apps
// translate TMDB's own values and show any other text as it is.
export function resolveMovieStatus(details, calendar) {
  const isOut = calendar.hasHomeRelease || calendar.hasTheatrical;
  if (!isOut && ["Canceled", "In Production"].includes(details?.status)) return details.status;
  if (calendar.isUnreleased) return UNRELEASED_STATUS;
  if (calendar.hasHomeRelease) return "صدر رقميًا";
  if (calendar.hasTheatrical && calendar.daysSinceRelease <= MOVIE_WINDOW) return "في السينما";
  return (!isOut && details?.status) || "Released";
}

const MIN_AMOUNT_USD = 1000; // smaller amounts on TMDB are mostly entry mistakes
function formatDollars(amount) {
  if (amount < 1e6) return `${amount.toLocaleString("en-US")} دولار`;
  const millions = Math.round(amount / 1e5) / 10;
  return millions < 1000 ? `${millions} مليون دولار` : `${Math.round(amount / 1e8) / 10} مليار دولار`;
}

// Neither app has a field for these, so they are the last line of the description.
export function describeMoney(details) {
  return [["التكلفة", details?.budget], ["الإيرادات", details?.revenue]]
    .filter(([, amount]) => Number(amount) >= MIN_AMOUNT_USD)
    .map(([label, amount]) => `${label}: ${formatDollars(Number(amount))}`)
    .join(" • ");
}

// "3 مواسم" but "11 موسمًا": the form of an Arabic noun follows the last two digits.
function countArabic(n, { one, two, few, many, hundred }) {
  if (n === 1) return one;
  if (n === 2) return two;
  const rest = n % 100;
  return `${n} ${rest >= 3 && rest <= 10 ? few : rest >= 11 ? many : hundred}`;
}
const SEASONS = { one: "موسم واحد", two: "موسمان", few: "مواسم", many: "موسمًا", hundred: "موسم" };
const EPISODES = { one: "حلقة واحدة", two: "حلقتان", few: "حلقات", many: "حلقة", hundred: "حلقة" };
const WEEKDAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const NEXT_EPISODE = "القادمة: ";
const TODAY_EPISODE = "اليوم: ";

// "الحلقة 17", "الحلقتان 17 و18", "الحلقات 17 إلى 20" or "الحلقات 17 و19 و20".
function nameEpisodes(numbers) {
  if (numbers.length < 3) return `${numbers.length === 1 ? "الحلقة" : "الحلقتان"} ${numbers.join(" و")}`;
  const isRun = numbers.at(-1) - numbers[0] === numbers.length - 1;
  return `الحلقات ${isRun ? `${numbers[0]} إلى ${numbers.at(-1)}` : numbers.join(" و")}`;
}

// How many episodes are out, when only some are.
function countEpisodes(aired, total) {
  if (!aired || aired === total) return countArabic(total, EPISODES);
  if (aired > 2) return `صدرت ${aired} من ${countArabic(total, EPISODES)}`;
  return `صدرت ${countArabic(aired, EPISODES)} من ${total === 2 ? "حلقتين" : total}`;
}

// Whether "اليوم ح17-18" on the poster already names these episodes.
function isOnTodayBadge(badge, numbers) {
  const [, from, to = from] = /^اليوم ح(\d+)(?:-(\d+))?/.exec(badge || "") || [];
  return numbers.every((number) => number >= Number(from) && number <= Number(to));
}

// The last line of a series: what comes out later today and next, and how many seasons and episodes the page lists.
// `badge` is what the poster says; "موسم 2 قريباً 7 يناير" already announces the first episode.
export function describeEpisodes(videos, badge, nowMs = Date.now()) {
  const regular = (Array.isArray(videos) ? videos : []).filter((v) => v?.season > 0)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
  if (!regular.length) return "";
  const today = releaseDay(nowMs), tomorrow = Date.parse(`${today}T21:00:00Z`); // midnight in Riyadh
  const times = regular.map((v) => Date.parse(v.released));
  // An episode without a date is out if a later one is.
  const lastAired = times.findLastIndex((at) => at <= nowMs);
  const aired = times.filter((at, i) => at <= nowMs || (Number.isNaN(at) && i < lastAired)).length;

  // The first season among these episodes, and their numbers.
  const group = (isIncluded) => {
    const found = regular.filter((_, i) => isIncluded(times[i])), season = found[0]?.season;
    return { season, numbers: found.filter((v) => v.season === season).map((v) => v.episode) };
  };
  const tonight = group((at) => at > nowMs && at < tomorrow);
  // No hour is given: many sources know only the day.
  const todayPart = tonight.numbers.length && !isOnTodayBadge(badge, tonight.numbers)
    ? `${TODAY_EPISODE}الموسم ${tonight.season} ${nameEpisodes(tonight.numbers)}` : "";

  const nextAt = Math.min(...times.filter((at) => at >= tomorrow));
  let nextPart = "";
  if (Number.isFinite(nextAt)) {
    const day = releaseDay(nextAt), date = formatArabicDayMonth(day);
    const { season, numbers } = group((at) => at >= tomorrow && releaseDay(at) === day);
    if (!(numbers[0] === 1 && badge === `موسم ${season} قريباً ${date}`)) {
      const weekday = WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()], year = day.slice(0, 4);
      nextPart = `${NEXT_EPISODE}الموسم ${season} ${nameEpisodes(numbers)}، ${weekday} ${date}${year === today.slice(0, 4) ? "" : ` ${year}`}`;
    }
  }
  return [todayPart, nextPart, countArabic(new Set(regular.map((v) => v.season)).size, SEASONS), countEpisodes(aired, regular.length)].filter(Boolean).join(" • ");
}

// How long a page may be kept before its episode line is wrong: until the next episode, or until
// midnight in Riyadh when it announces a day. A series with nothing to come has no such limit.
const MIN_EPISODE_TTL_SEC = 60;
export function secondsToEpisodeChange(videos, nowMs = Date.now()) {
  const nextAt = Math.min(...(Array.isArray(videos) ? videos : []).filter((v) => v?.season > 0).map((v) => Date.parse(v.released)).filter((at) => at > nowMs));
  if (!Number.isFinite(nextAt)) return Infinity;
  const midnight = Date.parse(`${releaseDay(nowMs)}T21:00:00Z`);
  return Math.max(MIN_EPISODE_TTL_SEC, Math.floor((Math.min(nextAt, midnight) - nowMs) / 1000));
}

// The description of a series page saved earlier today, with its episode line as of now.
export function refreshEpisodeLine({ description, videos }, nowMs = Date.now()) {
  const lines = String(description || "").split("\n");
  const line = describeEpisodes(videos, lines[0].split(" • ")[0], nowMs);
  const seasons = line.split(" • ").at(-2);
  if (lines.length < 2 || !line || !lines.at(-1).split(" • ").includes(seasons)) return description;
  return [...lines.slice(0, -1), line].join("\n");
}

// For a line saved on an earlier day. `isPast(text)` tells whether a text names a day that has come.
// More episodes may be out since then, so only their total is kept.
export function dropPastEpisode(line, isPast) {
  const parts = line.split(" • ");
  if (parts[0].startsWith(TODAY_EPISODE + "الموسم ")) parts.shift();
  if (parts[0].startsWith(NEXT_EPISODE) && isPast(parts[0])) parts.shift();
  return parts.map((part) => {
    const total = part.match(/^صدرت (?:حلقة واحدة|حلقتان|\d+) من (\d+|حلقتين)/)?.[1];
    return total ? countArabic(total === "حلقتين" ? 2 : Number(total), EPISODES) : part;
  }).join(" • ");
}

// TMDB leaves episode_run_time empty for most series; the latest episode still has its length.
export function resolveRuntimeMinutes(details, isMovie) {
  const candidates = isMovie
    ? [details?.runtime]
    : [details?.episode_run_time?.[0], details?.last_episode_to_air?.runtime, details?.next_episode_to_air?.runtime];
  return candidates.map(Number).find((minutes) => minutes > 0) || null;
}

const arabicNames = {};
function toArabicName(type, code) {
  try {
    arabicNames[type] ||= new Intl.DisplayNames(["ar"], { type });
    return arabicNames[type].of(code);
  } catch {
    return code;
  }
}

// Arabic names, because the mobile app shows what it receives; the TV app translates only codes.
export function resolveCountryAndLanguage(details) {
  const codes = details?.origin_country?.length ? details.origin_country : (details?.production_countries || []).map((c) => c?.iso_3166_1);
  const country = codes.filter(Boolean).slice(0, COUNTRY_LIMIT).map((code) => toArabicName("region", code)).join("، ");
  // TMDB's "xx" means no spoken language, and "cn" is its own code for Cantonese.
  const language = details?.original_language === "cn" ? "yue" : details?.original_language;
  return {
    country: country || undefined,
    language: language && language !== "xx" ? toArabicName("language", language) : undefined
  };
}
