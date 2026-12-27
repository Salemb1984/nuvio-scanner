// Fields of the details page that Nuvio reads besides the standard Stremio ones. All of them come
// from the TMDB details document that the page already requests.
const CAST_SIZE = 15;
const LINKED_CAST_SIZE = 6; // names in the standard `cast` and `links` fields
const DIRECTOR_LIMIT = 2;
const COUNTRY_LIMIT = 2;
const CREATOR_LIMIT = 2;
const CREATOR_ROLE = "صانع المسلسل";
// TMDB release types, the theatrical release first: https://developer.themoviedb.org/reference/movie-release-dates
const RELEASE_TYPE_ORDER = [3, 2, 1, 4, 5, 6];

const isNamed = (person) => Boolean(person?.name?.trim());

export function topCast(details, size = LINKED_CAST_SIZE) {
  return (Array.isArray(details?.credits?.cast) ? details.credits.cast : []).slice(0, size).filter(isNamed);
}

export function topDirectors(details) {
  const directors = new Map();
  for (const person of Array.isArray(details?.credits?.crew) ? details.credits.crew : []) {
    if (person?.job === "Director" && isNamed(person) && !directors.has(person.name.trim())) directors.set(person.name.trim(), person);
  }
  return [...directors.values()].slice(0, DIRECTOR_LIMIT);
}

const toPerson = ({ id, name, character, profile_path }) => ({
  name: name.trim(),
  ...(character?.trim() ? { character: character.trim() } : {}),
  ...(profile_path ? { photo: `https://image.tmdb.org/t/p/w185${profile_path}` } : {}),
  ...(Number(id) > 0 ? { tmdbId: Number(id) } : {})
});

// Neither app has a field for a creator, so creators lead the cast with their role as the character.
// The mobile app merges people by name: someone who also acts gets one entry that says both.
function buildPeople(details) {
  const creators = (Array.isArray(details?.created_by) ? details.created_by : []).filter(isNamed).slice(0, CREATOR_LIMIT);
  const people = new Map();
  for (const person of [...creators.map((c) => ({ ...c, character: CREATOR_ROLE })), ...topCast(details, CAST_SIZE)].map(toPerson)) {
    const key = person.name.toLowerCase();
    const known = people.get(key);
    const roles = [...new Set([known?.character, person.character].filter(Boolean))].join(" • ");
    people.set(key, { ...person, ...known, ...(roles ? { character: roles } : {}) });
  }
  return [...people.values()];
}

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
  // No `character`: the TV app gives these people the director's role itself, and the mobile app
  // reads only their names, which are the same as in the standard `director` field.
  const directors = topDirectors(details).map(({ id, name, profile_path }) => toPerson({ id, name, profile_path }));
  const certification = findUsCertification(details);
  return { ...(cast.length ? { cast } : {}), ...(directors.length ? { directors } : {}), ...(certification ? { certification } : {}) };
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
