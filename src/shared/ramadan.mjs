// The "رمضان" catalog: Arabic series of which a season began in Ramadan. It shows the last Ramadan
// until ten days before the next one.

// First and last day by the Umm al-Qura calendar. The moon can shift them by a day, so a season
// may begin up to two days earlier. tests/ramadan.test.mjs compares them with Intl.
const RAMADANS = [
  ["2025-03-01", "2025-03-29"],
  ["2026-02-18", "2026-03-19"],
  ["2027-02-08", "2027-03-08"],
  ["2028-01-28", "2028-02-25"],
  ["2029-01-16", "2029-02-13"],
  ["2030-01-05", "2030-02-03"],
  ["2030-12-26", "2031-01-23"],
  ["2031-12-16", "2032-01-13"],
  ["2032-12-04", "2033-01-02"],
  ["2033-11-23", "2033-12-22"],
  ["2034-11-12", "2034-12-11"],
  ["2035-11-01", "2035-11-30"],
  ["2036-10-21", "2036-11-18"],
  ["2037-10-10", "2037-11-08"],
  ["2038-09-30", "2038-10-28"],
  ["2039-09-19", "2039-10-18"],
  ["2040-09-08", "2040-10-06"]
];
const ANNOUNCED_DAYS_BEFORE = 10;
const EARLY_START_DAYS = 2;
// News and talk shows stay out; reality (prank shows) and soap operas stay in.
const EXCLUDED_GENRES = [10763, 10767];

const addDays = (day, count) => new Date(Date.parse(day) + count * 86400000).toISOString().slice(0, 10);

export const RAMADAN_CATALOG_ID = "tv-ramadan";
export const isRamadanGenre = (genreIds) => !(genreIds || []).some((id) => EXCLUDED_GENRES.includes(Number(id)));

// The Ramadan to show on this day, as the days on which its series can begin.
export function ramadanSeason(todayStr) {
  const [start, end] = RAMADANS.findLast(([first]) => addDays(first, -ANNOUNCED_DAYS_BEFORE) <= todayStr) || RAMADANS[0];
  return { from: addDays(start, -EARLY_START_DAYS), to: end };
}

// `dateField`: "air_date" finds series with an episode in that month, old ones included;
// "first_air_date" also finds new ones whose episodes are not listed yet.
export function ramadanListUrl(todayStr, apiKey, page, dateField = "air_date") {
  const { from, to } = ramadanSeason(todayStr);
  return `https://api.themoviedb.org/3/discover/tv?api_key=${apiKey}&sort_by=popularity.desc&with_original_language=ar&${dateField}.gte=${from}&${dateField}.lte=${to}&without_genres=${EXCLUDED_GENRES.join(",")}&page=${page}&language=en-US`;
}

// A daily series that has been running since before Ramadan is not a Ramadan series.
export function beganInRamadan(details, todayStr) {
  const { from, to } = ramadanSeason(todayStr);
  const seasons = (details?.seasons || []).filter((season) => Number(season?.season_number) > 0);
  return [details?.first_air_date, ...seasons.map((season) => season.air_date)].some((day) => day >= from && day <= to);
}

// Series with an episode today come first; the others keep their order.
export const sortRamadanFirst = (rows, labelOf) => {
  const isToday = (row) => /^(?:اليوم|الموسم كامل)/.test(labelOf(row) || "");
  return [...rows.filter(isToday), ...rows.filter((row) => !isToday(row))];
};
