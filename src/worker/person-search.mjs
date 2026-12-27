// Search by the name of an actor, director, writer or series creator.
// TMDB finds people by their translated names and aliases, but it also returns obscure people for a
// film title, and it does not unify Arabic spelling. This module decides which results are meant.

const PEOPLE_LIMIT = 10;
const ALIAS_CHECKS = 2;
const SPELLING_LIMIT = 5;
const MIN_QUERY_LETTERS = 3;
const GUEST_EPISODES = 2;

// TMDB popularity in December 2026: Tom Hanks 13, Scorsese 7, Mona Zaki 1.4, Sulafa Memar 0.4, and
// namesakes of films ("Harry Potter", "Jack Ryan", "Matrix") up to 0.6, with "Oppenheimer" at 3.6.
const MIN_FAME = { oneWord: 5, wholeOneWordName: 1, unfinished: 2, latinName: 0.5, arabicName: 0.2 };

const ARABIC = /[\u0600-\u06FF]/;
export const isArabicText = (text) => ARABIC.test(text);

// Spelling differences that do not make another name: case, accents, hamza forms, vowel marks,
// tatweel, final ta marbuta and alef maqsura, letters borrowed for p, v, g and ch, and "عبد ال".
export function foldName(text) {
  return String(text || "").normalize("NFD").replace(/\p{M}|\u0640|ء/gu, "").toLowerCase()
    .replace(/ٱ/g, "ا").replace(/[ىی]/g, "ي").replace(/ة/g, "ه").replace(/ک/g, "ك")
    .replace(/پ/g, "ب").replace(/ڤ/g, "ف").replace(/[گڨ]/g, "ك").replace(/چ/g, "ج")
    .replace(/['’.]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/(^| )عبد ال/g, "$1عبدال");
}

// Vowel marks and tatweel are never part of a TMDB name, so they are not sent.
export const tidyQuery = (query) => String(query || "").replace(/[\u064B-\u0652\u0670\u0640]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

// Every word of the query must be a word of the name; the last one may still be unfinished,
// because the apps search while the user types.
export function matchName(query, name) {
  const wanted = foldName(query).split(" ").filter(Boolean), words = foldName(name).split(" ").filter(Boolean);
  if (!wanted.length || !words.length) return null;
  if (wanted.join("") === words.join("")) return "whole";
  let isUnfinished = false;
  for (const [i, word] of wanted.entries()) {
    let at = words.indexOf(word);
    if (at < 0 && i === wanted.length - 1) {
      at = words.findIndex((w) => w.startsWith(word));
      isUnfinished = true;
    }
    if (at < 0) return null;
    words.splice(at, 1);
  }
  return isUnfinished ? "unfinished" : "words";
}

function isFamousEnough(query, match, popularity) {
  const isOneWord = !foldName(query).includes(" ");
  const min = isOneWord
    ? (match === "whole" ? MIN_FAME.wholeOneWordName : MIN_FAME.oneWord)
    : match === "unfinished" ? MIN_FAME.unfinished : isArabicText(query) ? MIN_FAME.arabicName : MIN_FAME.latinName;
  return Number(popularity) >= min;
}

function acceptPerson(query, person, names) {
  if (!person?.id || !person.profile_path || person.adult) return false;
  return names.some((name) => {
    const match = matchName(query, name);
    return Boolean(match) && isFamousEnough(query, match, person.popularity);
  });
}

// Other ways to write an Arabic query that found nobody: "احمد حلمى" for "أحمد حلمي".
export function spellingVariants(query) {
  if (!isArabicText(query)) return [];
  const options = query.split(" ").map((word) => {
    const forms = [word.replace(/ى$/, "ي").replace(/ه$/, "ة")];
    if (/^ا(?!ل)/.test(word)) forms.unshift(...["أ", "إ"].map((hamza) => hamza + forms[0].slice(1)));
    else if (/^[أإآ]/.test(word)) forms.unshift("ا" + forms[0].slice(1));
    return [...new Set([...forms, word])];
  });
  let variants = [""];
  for (const forms of options) variants = variants.flatMap((start) => forms.map((form) => (start ? start + " " : "") + form)).slice(0, 60);
  // One changed word first: usually a single letter differs from the name on TMDB.
  const changes = (variant) => variant.split(" ").filter((word, i) => word !== query.split(" ")[i]).length;
  variants.sort((a, b) => changes(a) - changes(b));
  const spacing = /(^| )عبد ال/.test(query) ? query.replace(/(^| )عبد ال/g, "$1عبدال") : query.replace(/(^| )عبدال/g, "$1عبد ال");
  return [...new Set([spacing, ...variants])].filter((variant) => variant !== query).slice(0, SPELLING_LIMIT);
}

const DEPARTMENTS = { Acting: "تمثيل", Directing: "إخراج", Writing: "كتابة", Production: "إنتاج", Creator: "صناعة مسلسلات" };
export const describeDepartment = (department) => DEPARTMENTS[department] || undefined;

const toPersonCard = (person) => ({
  id: person.id,
  name: person.name,
  profilePath: person.profile_path,
  department: person.known_for_department || null,
  knownFor: (person.known_for || []).map((work) => work.title || work.name).filter(Boolean).slice(0, 3)
});

// `search(query)` and `loadNames(id)` return TMDB documents, or null when TMDB did not answer.
// Returns the people meant by the query, the most popular first.
export async function findPeople(query, { search, loadNames }) {
  if (foldName(query).replace(/ /g, "").length < MIN_QUERY_LETTERS) return [];
  const accept = (docs) => {
    const people = new Map();
    for (const person of docs.flatMap((doc) => doc?.results || [])) {
      if (acceptPerson(query, person, [person.name, person.original_name])) people.set(person.id, person);
    }
    return [...people.values()].sort((a, b) => b.popularity - a.popularity).slice(0, PEOPLE_LIMIT).map(toPersonCard);
  };

  const first = await search(query);
  const people = accept([first]);
  if (people.length) return people;

  // TMDB may have matched an alias, which its answer does not show.
  const byAlias = (first?.results || [])
    .filter((person) => person?.profile_path && !person.adult && isFamousEnough(query, "words", person.popularity))
    .sort((a, b) => b.popularity - a.popularity).slice(0, ALIAS_CHECKS);
  const checked = await Promise.all(byAlias.map(async (person) => {
    const doc = await loadNames(person.id);
    const names = [...(doc?.also_known_as || []), ...(doc?.translations?.translations || []).map((t) => t?.data?.name)].filter(Boolean);
    return acceptPerson(query, person, names) ? toPersonCard(person) : null;
  }));
  if (checked.some(Boolean)) return checked.filter(Boolean);

  return accept(await Promise.all(spellingVariants(query).map(search)));
}

const SELF = /^\s*(self|himself|herself|themselves)\b|\(archive footage\)/i;
const AWARD_SHOW = /\b(oscars|awards?|golden globes?|emmys?|grammys?)\b/i;
const DOCUMENTARY_GENRE = 99;
function isRealCredit(credit) {
  if ("job" in credit) {
    return (credit.department === "Writing" && credit.job !== "Characters") || credit.department === "Creator" || ["Director", "Co-Director", "Series Director"].includes(credit.job);
  }
  const role = (credit.character || "").trim();
  if (SELF.test(role)) return false;
  const isShowWithoutGenre = credit.media_type === "tv" && !credit.genre_ids?.length;
  if (isShowWithoutGenre && AWARD_SHOW.test(credit.name)) return false;
  if (role) return true;
  // Without a role, these are appearances rather than parts.
  return !credit.genre_ids?.includes(DOCUMENTARY_GENRE) && !(isShowWithoutGenre && Number(credit.episode_count) <= GUEST_EPISODES);
}

// The works of a person as TMDB list items: each one once, the most popular first. Series in which
// they only took part in an episode or two come after the others.
export function selectWorks(combinedCredits, isExcluded) {
  const works = { movie: new Map(), tv: new Map() }, episodes = new Map();
  for (const credit of [...(combinedCredits?.cast || []), ...(combinedCredits?.crew || [])]) {
    const list = works[credit?.media_type];
    if (!list || !credit.id || !credit.poster_path || credit.adult || !isRealCredit(credit) || isExcluded(credit)) continue;
    const { id, title, name, original_title, original_name, original_language, origin_country, genre_ids, poster_path, release_date, first_air_date, vote_average, vote_count, popularity } = credit;
    if (!list.has(id)) list.set(id, { id, title, name, original_title, original_name, original_language, origin_country, genre_ids, poster_path, release_date, first_air_date, vote_average, vote_count, popularity });
    if (credit.media_type === "tv") episodes.set(id, Math.max(episodes.get(id) || 0, credit.department === "Creator" ? Infinity : Number(credit.episode_count) || 0));
  }
  const isGuest = (work) => episodes.has(work.id) && episodes.get(work.id) <= GUEST_EPISODES;
  const byFame = (a, b) => (b.popularity || 0) - (a.popularity || 0) || a.id - b.id;
  return {
    movie: [...works.movie.values()].sort(byFame),
    series: [...works.tv.values()].sort((a, b) => isGuest(a) - isGuest(b) || byFame(a, b))
  };
}

export function buildPersonMeta(details) {
  const arabic = (details.translations?.translations || []).filter((t) => t?.iso_639_1 === "ar").map((t) => t.data || {});
  const arabicName = arabic.map((data) => data.name?.trim()).find((name) => name && name !== details.name);
  const biography = arabic.map((data) => data.biography?.trim()).find(Boolean) || details.biography?.trim();
  const photo = (size) => (details.profile_path ? `https://image.tmdb.org/t/p/${size}${details.profile_path}` : undefined);
  const role = describeDepartment(details.known_for_department);
  // No imdb_id and no videos: with either one the apps would treat this page as a title.
  // The person's own photo in the cast is what opens Nuvio's page of their works.
  return {
    id: `person:${details.id}`,
    type: "person",
    name: details.name,
    poster: photo("w500"),
    description: [arabicName, role, biography].filter(Boolean).join(" • "),
    app_extras: { cast: [{ name: details.name, ...(role ? { character: role } : {}), ...(photo("w185") ? { photo: photo("w185") } : {}), tmdbId: details.id }] }
  };
}
