// The description on the details page: the state and the counts, then the episode of the day or the
// next one (for a film: its amounts), then the story. The mobile app shows only three lines before
// "more", so the story comes last. Lists keep the short form "badge • story".
//
// It is built from the facts of the page (`page`) and its episode list, never from an older text, so
// that a saved page can be described again as of now. Dates follow the badge on the poster.
import { comingDay, formatArabicDayMonth, releaseDay } from "../shared/calendar.mjs";
import { extractIsoDate } from "../shared/cinemeta-client.mjs";

const DAY_MS = 86400000;
const YEAR_AFTER_DAYS = 180; // a nearer date is clear without its year
const MIN_AMOUNT_USD = 1000; // smaller amounts on TMDB are mostly entry mistakes
const WEEKDAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const EPISODES = { one: "حلقة واحدة", two: "حلقتان", few: "حلقات", many: "حلقة", hundred: "حلقة" };

const joinParts = (...parts) => parts.filter(Boolean).join(" • ");
const joinLines = (...lines) => lines.filter(Boolean).join("\n");
const daysBetween = (from, to) => (Date.parse(to) - Date.parse(from)) / DAY_MS;

// "الخميس 7 يناير"
function nameDay(day, today) {
  const year = daysBetween(today, day) > YEAR_AFTER_DAYS ? ` ${day.slice(0, 4)}` : "";
  return `${WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()]} ${formatArabicDayMonth(day)}${year}`;
}

// "3 حلقات" but "11 حلقة": the form of an Arabic noun follows the last two digits.
function countArabic(n, { one, two, few, many, hundred }) {
  if (n === 1) return one;
  if (n === 2) return two;
  const rest = n % 100;
  return `${n} ${rest >= 3 && rest <= 10 ? few : rest >= 11 ? many : hundred}`;
}

// How many episodes are out, when only some are.
function countEpisodes(aired, total) {
  if (!total) return "";
  if (!aired || aired === total) return countArabic(total, EPISODES);
  if (aired > 2) return `صدرت ${aired} من ${countArabic(total, EPISODES)}`;
  return `صدرت ${countArabic(aired, EPISODES)} من ${total === 2 ? "حلقتين" : total}`;
}

// "الحلقة 17", "الحلقتان 17 و18", "الحلقات 17 إلى 20" or "الحلقات 17 و19 و20".
function nameEpisodes(numbers) {
  if (numbers.length < 3) return `${numbers.length === 1 ? "الحلقة" : "الحلقتان"} ${numbers.join(" و")}`;
  const isRun = numbers.at(-1) - numbers[0] === numbers.length - 1;
  return `الحلقات ${isRun ? `${numbers[0]} إلى ${numbers.at(-1)}` : numbers.join(" و")}`;
}

// The badge of a series in words: { when, numbers } or { when, text }.
function readBadge(label) {
  const range = (from, to = from) => Array.from({ length: Math.max(1, to - from + 1) }, (_, i) => Number(from) + i);
  let m = /^(اليوم|جديد)(?: ح(\d+)(?:-(\d+))?)?$/.exec(label);
  if (m) return m[2] ? { when: m[1], numbers: range(m[2], m[3]) } : { when: m[1], isBare: true };
  if (label === "الموسم كامل") return { when: "اليوم", isWhole: true };
  m = /^موسم (?:جديد (\d+)|(\d+) جديد)$/.exec(label);
  if (m) return { when: "جديد", newSeason: Number(m[1] || m[2]) };
  if (label === "الموسم كامل مبكراً") return { when: "نسخة مبكرة", isWhole: true };
  m = /^حلق(?:ة|ات) (\d+)(?:-(\d+))? مبكرة$/.exec(label);
  if (m) return { when: "نسخة مبكرة", numbers: range(m[1], m[2]) };
  m = /^ح(\d+) و ح(\d+) مبكرة$/.exec(label);
  if (m) return { when: "نسخة مبكرة", numbers: [Number(m[1]), Number(m[2])] };
  m = /^(\d+ حلقات) مبكرة$/.exec(label);
  return m ? { when: "نسخة مبكرة", text: m[1] } : {};
}

function describeSeries(page, videos, nowMs) {
  const today = releaseDay(nowMs), label = page.label || "", badge = readBadge(label);
  const episodes = (Array.isArray(videos) ? videos : []).filter((v) => v?.season > 0)
    .sort((a, b) => a.season - b.season || a.episode - b.episode)
    // The day that the source gives, as the badge has it: 21:00 UTC is already the next day in Riyadh.
    .map(({ season, episode, released }) => ({ season, episode, at: Date.parse(released), day: extractIsoDate(released) }));
  const isOut = ({ at, day }) => at <= nowMs || Boolean(day && day < today);
  const lastOut = episodes.findLastIndex(isOut);
  // An episode without a date is out if a later one is.
  const out = episodes.filter((e, i) => isOut(e) || (!e.day && i < lastOut));
  const badgeSeason = badge.newSeason || page.season || null;
  const premiere = Number(/^موسم (\d+) قريباً/.exec(label)?.[1]) || null;
  const hasSeasons = new Set(episodes.map((e) => e.season)).size > 1 || badgeSeason > 1 || premiere > 1;
  const nameSeason = (season) => (hasSeasons && season ? `الموسم ${season}` : "");
  // TMDB says which episode ends its season. Sources can number differently: it must be the last one here too.
  const isFinale = (season, number) => page.finale?.episode === number && page.finale.season === (season || page.finale.season)
    && !episodes.some((e) => e.season === page.finale.season && e.episode > number);
  const name = (season, numbers) => [nameSeason(season), nameEpisodes(numbers), isFinale(season, numbers.at(-1)) && "(الأخيرة)"].filter(Boolean).join(" ");
  // The episodes of the first season among these, all of one day.
  const groupOf = (list) => list.length ? { day: list[0].day, season: list[0].season, numbers: list.filter((e) => e.season === list[0].season).map((e) => e.episode) } : null;

  // What the badge announces.
  let { numbers = [], text } = badge;
  if (badge.newSeason) {
    const whole = episodes.filter((e) => e.season === badgeSeason), now = out.filter((e) => e.season === badgeSeason);
    if (now.length > 1 && now.length === whole.length) badge.isWhole = true;
    else if (now.length) numbers = now.map((e) => e.episode);
    else text = `الموسم ${badgeSeason}`;
  } else if (badge.isBare) {
    // The badge has no number: the list has the episodes of today, or of the last day.
    const day = badge.when === "اليوم" ? today : episodes[lastOut]?.day;
    const found = day && groupOf(episodes.filter((e) => e.day === day));
    text = found ? name(found.season, found.numbers) : badge.when === "اليوم" ? "حلقة جديدة" : "";
  }
  if (badge.isWhole) text = `${nameSeason(badgeSeason) || "الموسم"} كامل`;
  else if (numbers.length) text = name(badgeSeason, numbers);
  const current = badge.when && text ? `${badge.when}: ${text}` : "";

  // What comes after it. The day is the one on the badge, if it has one.
  const isNamed = (e) => numbers.includes(e.episode) && (!badgeSeason || e.season === badgeSeason);
  const ahead = episodes.filter((e) => !isNamed(e) && (e.day > today || (e.day === today && e.at > nowMs && badge.when !== "اليوم")))
    .sort((a, b) => (a.day < b.day ? -1 : Number(a.day > b.day)));
  const onDay = (day) => groupOf(ahead.filter((e) => e.day === day));
  let next = ahead.length ? onDay(ahead[0].day) : null;
  const badgeDay = comingDay(page.secondaryLabel, today) || comingDay(label, today);
  if (badgeDay && next?.day !== badgeDay) {
    const near = onDay(badgeDay) || (next && Math.abs(daysBetween(next.day, badgeDay)) <= 1 ? next : null);
    next = { season: premiere, numbers: premiere ? [1] : [], ...near, day: badgeDay };
  }
  let upcoming = "";
  if (next) {
    const isSameSeason = Boolean(numbers.length) && next.season === (badgeSeason ?? next.season);
    const isFollowing = isSameSeason && next.numbers.length === 1 && next.numbers[0] === numbers.at(-1) + 1;
    const isLast = Boolean(next.numbers.length) && isFinale(next.season, next.numbers.at(-1));
    const which = !next.numbers.length ? "" : isSameSeason ? `${nameEpisodes(next.numbers)}${isLast ? " (الأخيرة)" : ""}` : name(next.season, next.numbers);
    upcoming = next.day === today ? `اليوم: ${which}` : `القادمة: ${[isFollowing ? isLast && "الأخيرة" : which, nameDay(next.day, today)].filter(Boolean).join("، ")}`;
  }

  const isAhead = !badge.when && (label.startsWith("قريباً") || (!out.length && Boolean(ahead.length)));
  const state = page.sourceStatus === "Canceled" ? "ملغى" : page.sourceStatus === "Ended" && !next ? "منتهي" : isAhead ? "قريباً" : "مستمر";
  return joinLines(joinParts(state, countEpisodes(out.length, episodes.length)), joinParts(current, upcoming), page.overview);
}

function formatDollars(amount) {
  if (amount < 1e6) return `${amount.toLocaleString("en-US")} $`;
  const millions = Math.round(amount / 1e5) / 10;
  return millions < 1000 ? `${millions} مليون $` : `${Math.round(amount / 1e8) / 10} مليار $`;
}
function describeMoney({ budget, revenue }) {
  return joinParts(...[["التكلفة", budget], ["الإيرادات", revenue]]
    .map(([name, amount]) => Number(amount) >= MIN_AMOUNT_USD && `${name} ${formatDollars(Number(amount))}`));
}

function describeMovie(page, nowMs) {
  const today = releaseDay(nowMs), label = page.label || "";
  const ahead = (day) => (day > today ? nameDay(day, today) : "");
  const digital = ahead(page.nextHomeDay) && `النسخة الرقمية: ${ahead(page.nextHomeDay)}`;
  let state = label;
  if (label === "سينما") state = joinParts("في السينما", digital);
  else if (label === "جديد") state = joinParts("جديد", page.homeDay && `صدر رقميًا ${formatArabicDayMonth(page.homeDay)}`);
  else if (label.startsWith("قريباً")) {
    const date = ahead(page.releaseDay) ? `يصدر ${ahead(page.releaseDay)}` : digital;
    // Without a date left, the film was due on a day that has come.
    state = date || label === "قريباً" ? joinParts("قريباً", date) : "";
  }
  const scene = page.hasSceneAfter && state && !label.startsWith("قريباً") && "مشهد بعد النهاية";
  return joinLines(joinParts(state, scene), describeMoney(page), page.overview);
}

export const UNVERIFIED_NOTE = "بيانات غير محدثة — تعذر التحقق";
export function describePage(page, videos, nowMs = Date.now()) {
  return joinLines(page.isUnverified && UNVERIFIED_NOTE, page.isMovie ? describeMovie(page, nowMs) : describeSeries(page, videos, nowMs));
}

// The last episode of the current season, if TMDB marks the previous or the next one as such.
function findFinale(details) {
  const found = [details.next_episode_to_air, details.last_episode_to_air].find((episode) => episode?.episode_type === "finale");
  return found ? { season: Number(found.season_number), episode: Number(found.episode_number) } : undefined;
}
// Tags that TMDB users give to films with a scene during or after the credits.
const SCENE_KEYWORDS = new Set(["aftercreditsstinger", "duringcreditsstinger"]);

// The facts of a page, kept with its saved copy.
export function readPageFacts(details, status, { isMovie, isUnverified, overview, calendar }) {
  const common = { isMovie, isUnverified: isUnverified || undefined, label: status.label || "", secondaryLabel: status.secondaryLabel || undefined, overview };
  return isMovie
    ? { ...common, releaseDay: details.release_date || undefined, homeDay: calendar.earliestHomeDate || undefined, nextHomeDay: calendar.upcomingHome || undefined, budget: details.budget, revenue: details.revenue, hasSceneAfter: (details.keywords?.keywords || []).some((keyword) => SCENE_KEYWORDS.has(keyword?.name)) || undefined }
    : { ...common, season: Number(status.season) || undefined, sourceStatus: details.status, finale: findFinale(details) };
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
