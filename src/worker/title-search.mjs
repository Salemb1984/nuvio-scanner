// Search by title. TMDB neither corrects typing errors nor unifies Arabic spelling, so a query that
// matches no title is tried again: in other spellings if it is Arabic, and otherwise by the closest
// title that Cinemeta (and TVMaze, for series) suggests.
import { editDistance, foldName, isArabicText, matchName, tidyQuery, titleSpellings } from "../shared/search-text.mjs";

const SUGGEST_TIMEOUT_MS = 1500;
const SUGGEST_TTL_SEC = 86400;
const PAGE_SIZE = 20;
const MIN_LETTERS = 4; // the apps search while the user types
const TITLE_LIMIT = 2;

const fold = (text) => foldName(String(text || "").replace(/&/g, " and "));
const joined = (text) => fold(text).replace(/ /g, "");
const withoutArticle = (text) => text.replace(/^(the|a|an) (?=.)/, "");
const titlesOf = (item) => [item?.title, item?.name, item?.original_title, item?.original_name].filter(Boolean);
const hasPoster = (item) => Boolean(item?.id && item.poster_path);
// Everything that was found is shown; what has no poster comes after the rest.
const postersFirst = (items) => items.filter((item) => item?.id).sort((a, b) => hasPoster(b) - hasPoster(a));
const mergeWorks = (...lists) => postersFirst([...new Map(lists.flat().map((item) => [item?.id, item])).values()]);

// The query starts the title, or all of its words are in it.
export function matchesTitle(query, item) {
  const start = joined(query);
  return Boolean(start) && titlesOf(item).some((title) => joined(title).startsWith(start) || Boolean(matchName(fold(query), fold(title))));
}

// The part of a title that the query stands for, and how far it is: "jokerr" is one letter away
// from the start of "Joker: Folie à Deux". null when it is too far to be a typing error.
export function closestText(query, title) {
  const wanted = fold(query), full = fold(title);
  const start = full.split(" ").slice(0, wanted.split(" ").length).join(" ");
  const limit = Math.floor(wanted.replace(/ /g, "").length / 3);
  let best = null;
  for (const [text, sent] of [[full, title], [start, start], [withoutArticle(full), title]]) {
    if (!text) continue;
    const distance = Math.min(editDistance(wanted, text), editDistance(withoutArticle(wanted), text));
    if (distance <= limit && (!best || distance < best.distance)) best = { text: sent, distance };
  }
  return best;
}

// Both sources search approximately. One list of titles for each, or null if it did not answer.
export async function suggestTitles(text, mediaType, budget, fetchImpl = fetch) {
  const ask = async (url, readTitles) => {
    try {
      budget?.spend();
      const res = await fetchImpl(url, {
        signal: AbortSignal.timeout(SUGGEST_TIMEOUT_MS),
        cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": SUGGEST_TTL_SEC, "300-599": -1 } }
      });
      return res.ok ? readTitles(await res.json()).filter((title) => typeof title === "string" && title) : null;
    } catch { return null; }
  };
  const q = encodeURIComponent(text);
  return Promise.all([
    ask(`https://v3-cinemeta.strem.io/catalog/${mediaType}/top/search=${q}.json`, (doc) => (doc?.metas || []).map((meta) => meta?.name)),
    ...(mediaType === "series" ? [ask(`https://api.tvmaze.com/search/shows?q=${q}`, (list) => list.map((hit) => hit?.show?.name))] : [])
  ]);
}

// The titles worth a search. The sources list the best known one first, and an obscure one may be a
// letter closer ("Interstelar" to "intersteler"), so the first of each comes before the closest.
function pickCorrections(query, answers) {
  const near = answers.map((titles) => (titles || []).map((title) => closestText(query, title)).filter(Boolean)).filter((list) => list.length);
  const picked = [...near.map((list) => list[0]), ...near.map((list) => list.reduce((best, one) => (one.distance < best.distance ? one : best)))];
  return picked.filter((one, i) => picked.findIndex((other) => fold(other.text) === fold(one.text)) === i).slice(0, TITLE_LIMIT);
}

async function correctLatin(query, suggest) {
  const answers = await suggest(query);
  let isIncomplete = answers.some((titles) => !titles);
  let corrections = pickCorrections(query, answers);
  // One badly typed word can hide the others: ask for the longest one, and still compare it all.
  const longest = fold(query).split(" ").sort((a, b) => b.length - a.length)[0];
  if (!corrections.length && longest.length >= MIN_LETTERS && longest !== fold(query)) {
    const more = await suggest(longest);
    isIncomplete ||= more.some((titles) => !titles);
    corrections = pickCorrections(query, more);
  }
  return { corrections, isIncomplete };
}

const fameOf = (items) => Math.max(0, ...items.map((item) => Number(item.popularity) || 0));

// Everything the pages of a corrected search need, so that they agree on the order. `items` is null
// when there is nothing better than TMDB's own answer.
async function buildCorrection(query, original, { search, suggest }) {
  const own = original.results || [];
  if (isArabicText(query)) {
    const plain = tidyQuery(query);
    for (const spelling of [...(plain === query ? [] : [plain]), ...titleSpellings(plain)]) {
      const doc = await search(spelling);
      if (!doc) return { items: null, isIncomplete: true };
      if (doc.results?.some(hasPoster)) return { items: mergeWorks(doc.results, own), text: spelling, pages: doc.total_pages };
    }
    return { items: null };
  }
  const { corrections, isIncomplete } = await correctLatin(query, suggest);
  const answers = await Promise.all(corrections.map(({ text }) => search(text)));
  const groups = answers.map((doc, i) => ({
    ...corrections[i], pages: doc?.total_pages,
    items: (doc?.results || []).filter((item) => matchesTitle(corrections[i].text, item))
  })).filter((group) => group.items.some(hasPoster)).sort((a, b) => fameOf(b.items) - fameOf(a.items));
  const isPartial = isIncomplete || answers.some((doc) => !doc);
  if (!groups.length) return { items: null, isIncomplete: isPartial };

  const ownDistance = Math.min(Infinity, ...own.filter(hasPoster).flatMap(titlesOf).map((title) => closestText(query, title)?.distance ?? Infinity));
  const corrected = groups.flatMap((group) => group.items);
  const isOwnCloser = ownDistance < Math.min(...groups.map((group) => group.distance));
  const items = isOwnCloser ? mergeWorks(own, corrected) : mergeWorks(corrected, own);
  return { items, text: groups[0].text, pages: groups[0].pages, isStrict: true, isIncomplete: isPartial };
}

// `search(text, page)` returns a TMDB search document, or null when TMDB did not answer.
// `suggest(text)` returns one list of titles per source, or null for a source that did not answer.
// Returns null when TMDB did not answer, as for any other list. `hasMore` tells whether pages follow.
// The first page decides for all of them: a match further down does not make the query a correct one.
export async function searchTitles(query, page, { search, suggest, load, save }) {
  const isArabic = isArabicText(query), letters = joined(query);
  const isCorrectable = letters.length >= MIN_LETTERS && (isArabic || /[a-z]/.test(letters));
  let first = null;
  const asTyped = async (isIncomplete = false) => {
    const doc = page === 1 && first ? first : await search(query, page);
    return Array.isArray(doc?.results) ? { results: postersFirst(doc.results), hasMore: page < doc.total_pages, isIncomplete } : null;
  };
  if (!isCorrectable) return asTyped();

  let correction;
  if (page === 1) [first, correction] = await Promise.all([search(query, 1), load()]);
  else {
    correction = await load();
    if (!correction) first = await search(query, 1);
  }
  if (page === 1 || !correction) {
    if (!Array.isArray(first?.results)) return null;
    if (first.results.some((item) => hasPoster(item) && (isArabic || matchesTitle(query, item)))) {
      // TMDB has learned this title since the correction was saved: the later pages must not use it.
      if (correction?.items) save({ items: null });
      return asTyped();
    }
  }
  if (!correction) {
    correction = await buildCorrection(query, first, { search: (text) => search(text, 1, { isOptional: true }), suggest });
    save(correction);
  }
  const { items, text, pages, isStrict, isIncomplete = false } = correction;
  if (!items) return asTyped(isIncomplete);
  const savedPages = Math.ceil(items.length / PAGE_SIZE);
  const hasMore = page < savedPages + pages - 1;
  if (page <= savedPages) return { results: items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), hasMore, isIncomplete };
  // The saved pages cover the first TMDB page of the correction; the others follow it.
  const tmdbPage = page - savedPages + 1;
  if (!(tmdbPage <= pages)) return { results: [], isIncomplete };
  const next = await search(text, tmdbPage);
  if (!Array.isArray(next?.results)) return null;
  const known = new Set(items.map((item) => item.id));
  return { results: postersFirst(next.results).filter((item) => !known.has(item.id) && (!isStrict || matchesTitle(text, item))), hasMore, isIncomplete };
}
