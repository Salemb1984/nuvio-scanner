/**
 * Nuvio Ultimate Cinematic Pro — Shared Calendar, Language & Title Utilities
 * Unified Asia/Riyadh (UTC+3) daily calendar + Arabic/English overview & release rules.
 */

import { ARABIC_MONTHS, BLOCKED_LGBT_KEYWORDS } from "./constants.mjs";

export function safeDecode(str) {
  if (!str) return "";
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

// توحيد التقويم اليومي على توقيت الرياض (UTC+3) بين الفاحص والـ Worker
export function releaseDay(time = Date.now()) {
  return new Date(Number(time) + 3 * 3600000).toISOString().slice(0, 10);
}

export function episodeLabel(numbers, total) {
  const eps = [...new Set(numbers)].sort((a, b) => a - b);
  if (!eps.length) return "";
  if (eps.length === total && total > 1 && eps.every((n, i) => n === i + 1)) {
    return "الموسم كامل مبكراً";
  }
  if (eps.every((n, i) => n === eps[0] + i)) {
    return eps.length === 1 ? `حلقة ${eps[0]} مبكرة` : `حلقات ${eps[0]}-${eps.at(-1)} مبكرة`;
  }
  return eps.length === 2 ? `ح${eps[0]} و ح${eps[1]} مبكرة` : `${eps.length} حلقات مبكرة`;
}

export function formatArabicDayMonth(dateString) {
  if (!dateString) return "";
  const d = new Date(dateString + "T00:00:00Z");
  if (isNaN(d.getTime())) return "";
  return `${d.getUTCDate()} ${ARABIC_MONTHS[d.getUTCMonth()]}`;
}

const COMING_DATE = /(?:^قادم|قريباً) (\d{1,2}) (\S+)(?: (\d{4}))?$/;

// "قادم 30 ديسمبر", "قريباً 30 ديسمبر" and "موسم 2 قريباً 30 ديسمبر" were written before that day
// came. From the day itself on they say nothing any more. `writtenDay` is when the label was last
// true: without a year in the text, the date is the first one after it. Yesterday unless given.
export function isComingDateDue(label, todayStr, writtenDay = null) {
  const [, day, monthName, year] = COMING_DATE.exec(label || "") || [];
  const month = ARABIC_MONTHS.indexOf(monthName) + 1;
  if (!month || !todayStr) return false;
  const since = writtenDay && writtenDay < todayStr ? writtenDay : releaseDay(Date.parse(`${todayStr}T00:00:00Z`) - 86400000);
  const monthDay = `-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
  const sinceYear = Number(since.slice(0, 4));
  const date = `${year || (since.slice(4) < monthDay ? sinceYear : sinceYear + 1)}${monthDay}`;
  return date <= todayStr;
}

// The day in "قادم 7 يناير", "قريباً 7 يناير 2027" or "موسم 2 قريباً 7 يناير" if it is still ahead.
// Without a year it is the first such day from today on.
export function comingDay(label, todayStr) {
  const [, day, month, year] = /(?:^قادم|قريباً) (\d{1,2}) (\S+)(?: (\d{4}))?$/.exec(label || "") || [];
  const index = ARABIC_MONTHS.indexOf(month);
  if (index < 0) return null;
  const inYear = (y) => `${y}-${String(index + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
  const thisYear = Number(todayStr.slice(0, 4)), found = inYear(year || thisYear);
  if (found > todayStr) return found;
  return year || found === todayStr ? null : inYear(thisYear + 1);
}

export function formatArabicComingDate(dateString, todayStr = releaseDay()) {
  if (!dateString) return "قريباً";
  const d = new Date(dateString + "T00:00:00Z");
  if (isNaN(d.getTime())) return "قريباً";
  const day = d.getUTCDate();
  const month = ARABIC_MONTHS[d.getUTCMonth()];
  const year = d.getUTCFullYear();
  const currentYear = Number(String(todayStr).slice(0, 4));
  return year > currentYear ? `قريباً ${day} ${month} ${year}` : `قريباً ${day} ${month}`;
}

export function movieCalendar(details, today = releaseDay()) {
  const age = (day) => (day ? (Date.parse(today) - Date.parse(day)) / 86400000 : Infinity);
  let earliestHomeDate = null;
  let upcomingHome = null;
  let hasTheatrical = false;

  for (const country of details?.release_dates?.results || []) {
    for (const rel of country.release_dates || []) {
      const day = rel?.release_date?.slice(0, 10);
      if (!day || !Number.isFinite(Date.parse(day))) continue;
      if (day <= today && [2, 3].includes(rel.type)) hasTheatrical = true;
      if (![4, 5, 6].includes(rel.type)) continue;
      if (day <= today) {
        if (!earliestHomeDate || day < earliestHomeDate) earliestHomeDate = day;
      } else if (!upcomingHome || day < upcomingHome) {
        upcomingHome = day;
      }
    }
  }

  const daysSinceRelease = age(details?.release_date);
  const daysSinceHome = earliestHomeDate ? age(earliestHomeDate) : null;
  const isUnreleased = daysSinceRelease < 0 && !earliestHomeDate && !hasTheatrical;

  return {
    hasHomeRelease: Boolean(earliestHomeDate),
    hasTheatrical,
    earliestHomeDate,
    upcomingHome,
    daysSinceRelease,
    daysSinceHome,
    isUnreleased
  };
}

export function getTrueOfficialAiredEpisodeFromSeason(details, activeSeason, todayStr, seasonData) {
  const lastEp = details?.last_episode_to_air;
  let highestAiredByDate = (lastEp && Number(lastEp.season_number) === activeSeason)
    ? Number(lastEp.episode_number)
    : 0;

  if (!seasonData || !Array.isArray(seasonData.episodes)) return highestAiredByDate;

  for (const ep of seasonData.episodes) {
    const epNum = Number(ep?.episode_number || 0);
    if (epNum > highestAiredByDate && ep?.air_date && ep.air_date <= todayStr) {
      highestAiredByDate = epNum;
    }
  }
  return highestAiredByDate;
}

export function getBatchInfoFromSeason(seasonData, targetDateStr, expectedEpisodeCount = null) {
  if (!seasonData || !Array.isArray(seasonData.episodes) || !targetDateStr) return null;
  const episodes = seasonData.episodes;
  if (episodes.length === 0) return null;

  const sameDayEps = [...new Set(
    episodes
      .filter((e) => e && e.air_date === targetDateStr)
      .map((e) => Number(e.episode_number))
      .filter((n) => Number.isInteger(n) && n > 0)
  )].sort((a, b) => a - b);

  const validEpisodeNums = [...new Set(
    episodes.map((e) => Number(e?.episode_number || 0)).filter((n) => Number.isInteger(n) && n > 0)
  )].sort((a, b) => a - b);
  const maxEpInSeason = validEpisodeNums.length > 0 ? validEpisodeNums[validEpisodeNums.length - 1] : 0;

  const rawExpected = expectedEpisodeCount ?? seasonData.expected_episode_count ?? seasonData.episode_count ?? null;
  const officialTotal = Number.isInteger(Number(rawExpected)) && Number(rawExpected) >= 2 ? Number(rawExpected) : null;

  const isContiguousFromOne =
    sameDayEps.length >= 2 &&
    sameDayEps[0] === 1 &&
    sameDayEps.every((n, idx) => n === idx + 1);

  const isFullSeasonSingleDrop = Boolean(
    officialTotal !== null &&
    sameDayEps.length === officialTotal &&
    isContiguousFromOne &&
    sameDayEps[sameDayEps.length - 1] === officialTotal &&
    validEpisodeNums.length === officialTotal
  );

  const reachesSeasonEnd = Boolean(
    officialTotal !== null &&
    sameDayEps.length > 0 &&
    sameDayEps[sameDayEps.length - 1] >= officialTotal
  );

  return { sameDayEps, totalEpisodes: episodes.length, expectedEpisodeCount: officialTotal, maxEpInSeason, isFullSeasonSingleDrop, reachesSeasonEnd };
}

export function isPureLatinEnglish(str) {
  if (!str) return false;
  const trimmed = str.trim();
  if (!trimmed) return false;
  const hasLatinLetter = /[A-Za-z]/.test(trimmed);
  const hasNonLatinScript = /[^\u0000-ɏḀ-ỿ -⁯]/.test(trimmed);
  return hasLatinLetter && !hasNonLatinScript;
}

export function isPureArabicOrLatin(str) {
  if (!str) return false;
  const trimmed = str.trim();
  if (!trimmed) return false;
  if (isPureLatinEnglish(trimmed)) return true;
  const hasArabicLetter = /[؀-ۿ]/.test(trimmed);
  const hasOtherNonLatin = /[^\u0000-ɏḀ-ỿ -⁯؀-ۿ]/.test(trimmed);
  return hasArabicLetter && !hasOtherNonLatin;
}

export function isLowVoteLgbtWork(details, item, isMovie) {
  if (!details) return false;
  const voteCount = Math.max(details.vote_count || 0, item?.vote_count || 0);
  if (voteCount >= 20) return false;
  const rawKeywords = isMovie
    ? (details.keywords?.keywords || [])
    : (details.keywords?.results || []);
  const kwList = rawKeywords.map((k) => (k.name || "").toLowerCase());
  return kwList.some((kw) => BLOCKED_LGBT_KEYWORDS.some((blocked) => kw.includes(blocked)));
}

// Arabic works go by their Arabic name; without one they keep the usual English or Latin name.
export function findArabicTitle(details, item = null) {
  if ((details?.original_language || item?.original_language) !== "ar") return null;
  const translated = (details?.translations?.translations || []).filter((tr) => tr?.iso_639_1 === "ar").map((tr) => tr.data?.title || tr.data?.name);
  const others = (details?.alternative_titles?.titles || details?.alternative_titles?.results || []).map((alt) => alt?.title);
  return [details?.original_title, details?.original_name, item?.original_title, item?.original_name, ...translated, ...others]
    .map((title) => (title || "").trim()).find((title) => /[\u0600-\u06FF]/.test(title) && isPureArabicOrLatin(title)) || null;
}

export function resolveArabicOrEnglishOverview(details, fallbackOverview = "") {
  const translations = details?.translations?.translations;
  if (Array.isArray(translations)) {
    let bestAr = "";
    let bestScore = -1;
    for (const tr of translations) {
      if (tr?.iso_639_1 !== "ar") continue;
      const ov = (tr.data?.overview || "").trim();
      if (!ov || !/[؀-ۿ]/.test(ov)) continue;
      const regionBonus = tr.iso_3166_1 === "SA" ? 20 : (tr.iso_3166_1 === "AE" ? 10 : 0);
      const score = ov.length + regionBonus;
      if (score > bestScore) {
        bestScore = score;
        bestAr = ov;
      }
    }
    if (bestAr) return bestAr;
  }
  return (details?.overview || fallbackOverview || "").trim();
}

/**
 * Single rule for the "Today" catalog, shared by the Scanner (prebuilt rows) and
 * every Worker path, so a refresh can never add or drop a title.
 * Early releases stay: their badge outranks "اليوم" for shows airing today.
 */
export function isTodayCatalogLabel(label, color = null) {
  const text = String(label || "");
  return text.startsWith("اليوم") || text.startsWith("الموسم كامل") || String(color || "").replace("#", "") === "f43f5e";
}

/** Lower rank first: long-running daily shows sink below regular ones in "Today". */
export function getTodayCatalogRank(details) {
  const isAnimeShow = Array.isArray(details?.genres) && details.genres.some((g) => Number(g.id) === 16);
  const epNum = Number(details?.next_episode_to_air?.episode_number || details?.last_episode_to_air?.episode_number || 0);
  return !isAnimeShow && (epNum >= 35 || Number(details?.number_of_episodes || 0) >= 150) ? 1 : 0;
}
