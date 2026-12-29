// Comparing what a user types with the names of people and titles.

const SPELLING_LIMIT = 5;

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

// Words that keep a plain alef: "ابن", "اسم", "امرأة" and verbal nouns such as "اختيار".
const PLAIN_ALEF = /^ا(?:ست|نت|فت|خت|جت|حت|كت|رت|شت|عت|قت|مت|نف|نق|بن|سم|ثن|مرأ)/;
const COMMON_WORDS = { "الي": ["إلى"], "علي": ["على", "علي"], "او": ["أو"], "اي": ["أي"], "ال": ["آل"], "اخري": ["أخرى"] };

// The likely spellings of an Arabic title, the most likely first: "الفيل الازرق" is on TMDB only as
// "الفيل الأزرق". Of 99 popular titles typed without hamza, this order finds 95 in five tries, and
// spellingVariants(), which is tuned for the names of people, 73.
export function titleSpellings(query) {
  if (!isArabicText(query)) return [];
  const spell = (word) => {
    if (COMMON_WORDS[word]) return COMMON_WORDS[word].map((form, cost) => [form, cost]);
    const [, prefix, alef, rest] = word.match(/^((?:[وبفك]?ال|لل|و)?)(ا?)(.*)$/);
    let forms = [[word, 0]];
    if (alef && rest) {
      const isPlain = PLAIN_ALEF.test("ا" + rest);
      forms = [["أ", isPlain ? 1 : 0], ["إ", isPlain ? 2 : 1], ["ا", isPlain ? 0 : 1.5], ["آ", 2]].map(([letter, cost]) => [prefix + letter + rest, cost]);
    }
    return forms.flatMap(([form, cost]) => {
      const stem = form.slice(0, -1);
      if (stem.length > 1 && form.endsWith("ه")) return [[stem + "ة", cost], [form, cost + 1]];
      if (stem.length > 1 && form.endsWith("ي")) return [[form, cost], [stem + "ى", cost + 1]];
      if (stem.length > 1 && form.endsWith("ى")) return [[stem + "ي", cost], [form, cost + 0.5]];
      return [[form, cost]];
    });
  };
  let titles = [["", 0]];
  for (const word of query.split(" ")) {
    const forms = spell(word);
    titles = titles.flatMap(([start, cost]) => forms.map(([form, more]) => [(start ? start + " " : "") + form, cost + more]))
      .sort((a, b) => a[1] - b[1]).slice(0, 60);
  }
  return [...new Set(titles.map(([title]) => title))].filter((title) => title !== query).slice(0, SPELLING_LIMIT);
}

// How many letters to add, drop, change or swap with their neighbour to get from one text to the other.
export function editDistance(a, b) {
  let beforeLast = [], last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], beforeLast[j - 2] + 1);
    }
    beforeLast = last; last = row;
  }
  return last[b.length];
}
