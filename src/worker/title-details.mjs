// Fields of the details page that Nuvio reads besides the standard Stremio ones. All of them come
// from the TMDB details document that the page already requests.
const CAST_SIZE = 6;
const CREATOR_LIMIT = 2;
const CREATOR_ROLE = "صانع المسلسل";
// TMDB release types, the theatrical release first: https://developer.themoviedb.org/reference/movie-release-dates
const RELEASE_TYPE_ORDER = [3, 2, 1, 4, 5, 6];

const isNamed = (person) => Boolean(person?.name?.trim());

export function topCast(details) {
  return (Array.isArray(details?.credits?.cast) ? details.credits.cast : []).slice(0, CAST_SIZE).filter(isNamed);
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
  for (const person of [...creators.map((c) => ({ ...c, character: CREATOR_ROLE })), ...topCast(details)].map(toPerson)) {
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
  const certification = findUsCertification(details);
  return { ...(cast.length ? { cast } : {}), ...(certification ? { certification } : {}) };
}

// TMDB leaves episode_run_time empty for most series; the latest episode still has its length.
export function resolveRuntimeMinutes(details, isMovie) {
  const candidates = isMovie
    ? [details?.runtime]
    : [details?.episode_run_time?.[0], details?.last_episode_to_air?.runtime, details?.next_episode_to_air?.runtime];
  return candidates.map(Number).find((minutes) => minutes > 0) || null;
}
