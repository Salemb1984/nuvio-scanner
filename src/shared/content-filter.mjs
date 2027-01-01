// Titles that the lists and the works of a person leave out: works about a same-sex relationship and
// works that live on sex, unless they are well known or Arabic. A search by title still finds them,
// and a title page that the app opens from somewhere else still works.

// A title with fewer votes on TMDB than this is left out.
const MIN_VOTES_SAME_SEX_STORY = { movie: 150, series: 100 };
const MIN_VOTES_SAME_SEX_PRESENCE = { movie: 50, series: 50 }; // for example one of its characters
const MIN_VOTES_SEXUAL = { movie: 100, series: 70 };

// TMDB keywords.
const SAME_SEX_STORY = /\b(?:boys?'?s? love|girls?'?s? love|yaoi|yuri(?! gagarin)|danmei|baihe|sh(?:o|ou)nen[- ]ai|sh(?:o|ou)jo[- ]ai)\b|^(?:bl|gl)$|\b(?:gay|lesbian|same[- ]sex|homosexual|queer)[- ](?:romance|love|relationship|theme)/;
const SAME_SEX_PRESENCE = /\b(?:lgbt\w*|queer|gay|lesbian|bisexual\w*|homosexual\w*|same[- ]sex)\b/;
const SEXUAL = /\berotic|\bsoft ?core|\bsoft porn|\bporn|\bpink film|\bpinku|\broman porno|\bsexploitation|\badult (?:film|video|movie)|^jav$|\bgravure|\bhentai|\bsexual (?:fantasy|desire|awakening)/;

// Words of the English story. "Sexual abuse" and the like do not make a work a sexual one.
const SAME_SEX_TEXT = /\b(?:(?:boys|girls)'? love|BL (?:drama|series|film|movie)|(?:gay|lesbian|same-sex|queer) (?:romance|love story|relationship))\b/i;
const SEXUAL_TEXT = new RegExp(`\\b(?:${[
  "erotic(?:a|ism|ally)?", "soft-?core", "porn(?:o|ographic|ography)?", "titillating", "sexploitation", "nymphomaniac", "carnal", "lustful", "sex-crazed",
  "(?:adult|AV) (?:film|movie|video|actress|actor|idol|star|entertainment)s?", "adult (?:film|video|movie) industry", "gravure",
  "sexual(?:ly)? (?:desires?|fantas(?:y|ies)|encounters?|adventures?|escapades?|pleasures?|awakening|relationships?|charged|explicit)",
  "sultry (?:movie|film|drama|thriller|tale|story|affair)", "steamy (?:movie|film|affair|romance|encounters?)"
].join("|")})\\b`, "i");

// Companies and services that make only such works: their titles are always left out. A whole name has
// to match, because many of these are ordinary words.
const SEX_COMPANIES = new Set([
  "vmx", "vmx originals", "vivamax", "vivamax originals", "op pictures", "okura pictures", "xces film", "soft on demand", "moodyz", "s1 no. 1 style", "idea pocket", "rebecca",
  "playboy tv", "playboy entertainment group", "penthouse video", "hustler video", "marc dorcel", "dorcel", "video marc dorcel", "brazzers", "vivid entertainment", "vivid video",
  "digital playground", "wicked pictures", "private media group", "vixen media group", "bang bros", "naughty america", "evil angel", "new sensations", "girlfriends films",
  "seduction cinema", "surrender cinema", "torchlight pictures", "mrg entertainment"
]);
const SEX_SITES = /\b(?:vivamax|vmx)\b/i;

// Titles without usable keywords, left out by hand: IMDb id or "tmdb:<number>".
const BLOCKED_TITLES = new Set(["tt39039439", "tt35335557", "tt31354960", "tt50731160", "tmdb:1873175"]);

const clean = (text) => String(text || "").toLowerCase().replace(/[’‘`]/g, "'").trim();

function isFromSexCompany(details) {
  const names = [...(details.production_companies || []), ...(details.networks || [])].map((company) => clean(company?.name));
  // Films that go straight to a service often have its name only in the note of their release.
  const notes = (details.release_dates?.results || []).flatMap((country) => (country?.release_dates || []).map((release) => release?.note));
  return names.some((name) => SEX_COMPANIES.has(name)) || [details.homepage, ...notes].some((text) => SEX_SITES.test(text || ""));
}

// `details` is the TMDB document with its keywords; `item` is the same title in a TMDB list.
export function isUnwantedWork(details, item, isMovie) {
  if (!details) return false;
  if (details.adult || item?.adult) return true;
  if (BLOCKED_TITLES.has(details.external_ids?.imdb_id) || BLOCKED_TITLES.has(`tmdb:${details.id}`)) return true;
  // Few people rate Arabic works on TMDB, so that their votes do not tell whether they are well known.
  if ((details.original_language || item?.original_language) === "ar") return false;
  if (isFromSexCompany(details)) return true;
  const votes = Math.max(details.vote_count || 0, item?.vote_count || 0), type = isMovie ? "movie" : "series";
  const keywords = ((isMovie ? details.keywords?.keywords : details.keywords?.results) || []).map((keyword) => clean(keyword?.name));
  const has = (pattern) => keywords.some((keyword) => pattern.test(keyword));
  const text = [details.tagline, details.overview, item?.overview].map((part) => String(part || "").replace(/[’‘]/g, "'")).join("\n");
  return (votes < MIN_VOTES_SAME_SEX_STORY[type] && (has(SAME_SEX_STORY) || SAME_SEX_TEXT.test(text)))
    || (votes < MIN_VOTES_SAME_SEX_PRESENCE[type] && has(SAME_SEX_PRESENCE))
    || (votes < MIN_VOTES_SEXUAL[type] && (has(SEXUAL) || SEXUAL_TEXT.test(text)));
}
