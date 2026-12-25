import test from "node:test";
import assert from "node:assert/strict";
import {
  ADDON_VERSION,
  RENDER_VERSION,
  SCANNER_VERSION,
  MOVIE_FILTER_VER,
  SERIES_LOCK_VER,
  LOCK_NAMESPACE
} from "../src/shared/constants.mjs";
import {
  releaseDay,
  episodeLabel,
  movieCalendar,
  resolveArabicOrEnglishOverview,
  formatArabicComingDate
} from "../src/shared/calendar.mjs";
import {
  validateMovieLock,
  validateSeriesLock,
  validatePrebuiltBundle,
  validateAwardsDoc
} from "../src/shared/kv-schema.mjs";

test("shared version & filter constants stay aligned", () => {
  assert.equal(ADDON_VERSION, "9.4.18");
  assert.equal(RENDER_VERSION, "9.4.18");
  assert.equal(SCANNER_VERSION, "9.4.18");
  assert.equal(LOCK_NAMESPACE, "v-lock-kv-v1");
  assert.equal(MOVIE_FILTER_VER, "strict-v12");
  assert.equal(SERIES_LOCK_VER, "seq-v13");
});

test("releaseDay aligns strictly to Asia/Riyadh (UTC+3)", () => {
  // 2026-12-19T20:59:59Z -> 23:59:59 Riyadh (still Dec 19)
  assert.equal(releaseDay(Date.parse("2026-12-19T20:59:59Z")), "2026-12-19");
  // 2026-12-19T21:00:00Z -> 00:00:00 Riyadh (rolls over to Dec 20)
  assert.equal(releaseDay(Date.parse("2026-12-19T21:00:00Z")), "2026-12-20");
});

test("episodeLabel formats single, contiguous, full season, and split episodes", () => {
  assert.equal(episodeLabel([3], 10), "حلقة 3 مبكرة");
  assert.equal(episodeLabel([1, 2, 3], 10), "حلقات 1-3 مبكرة");
  assert.equal(episodeLabel([1, 2, 3, 4], 4), "الموسم كامل مبكراً");
  assert.equal(episodeLabel([2, 5], 10), "ح2 و ح5 مبكرة");
  assert.equal(episodeLabel([1, 3, 6], 10), "3 حلقات مبكرة");
});

test("movieCalendar classifies theatrical, unreleased, and home releases accurately", () => {
  const theatricalMovie = {
    release_date: "2026-12-01",
    release_dates: {
      results: [
        {
          iso_3166_1: "US",
          release_dates: [
            { type: 3, release_date: "2026-12-01T00:00:00.000Z" },
            { type: 4, release_date: "2027-01-15T00:00:00.000Z" }
          ]
        }
      ]
    }
  };
  const cal = movieCalendar(theatricalMovie, "2026-12-19");
  assert.equal(cal.hasTheatrical, true);
  assert.equal(cal.hasHomeRelease, false);
  assert.equal(cal.isUnreleased, false);
  assert.equal(cal.upcomingHome, "2027-01-15");

  const digitalMovie = {
    release_date: "2026-11-01",
    release_dates: {
      results: [{ iso_3166_1: "US", release_dates: [{ type: 4, release_date: "2026-12-10T00:00:00.000Z" }] }]
    }
  };
  const cal2 = movieCalendar(digitalMovie, "2026-12-19");
  assert.equal(cal2.hasHomeRelease, true);
  assert.equal(cal2.daysSinceHome, 9);
});

test("resolveArabicOrEnglishOverview prefers Arabic SA/AE and falls back to English", () => {
  const details = {
    overview: "English fallback overview",
    translations: {
      translations: [
        { iso_639_1: "ar", iso_3166_1: "EG", data: { overview: "وصف قصير" } },
        { iso_639_1: "ar", iso_3166_1: "SA", data: { overview: "وصف عربي كامل ومفصل للفيلم" } }
      ]
    }
  };
  assert.equal(resolveArabicOrEnglishOverview(details), "وصف عربي كامل ومفصل للفيلم");

  const noArabic = {
    overview: "Clean English summary",
    translations: { translations: [{ iso_639_1: "ar", iso_3166_1: "SA", data: { overview: "Not Arabic" } }] }
  };
  assert.equal(resolveArabicOrEnglishOverview(noArabic), "Clean English summary");
});

test("formatArabicComingDate includes year only when in a future year", () => {
  assert.equal(formatArabicComingDate("2026-12-25", "2026-12-19"), "قريباً 25 ديسمبر");
  assert.equal(formatArabicComingDate("2027-04-03", "2026-12-19"), "قريباً 3 أبريل 2027");
});

test("KV schema validators accept valid records and reject corrupted/stale ones", () => {
  const now = Date.parse("2026-12-19T12:00:00Z");
  const goodMovieLock = {
    status: "active",
    filterVer: MOVIE_FILTER_VER,
    isNewDigital: false,
    imdbId: "tt1234567",
    distinctMatches: 2,
    strongSource: true,
    updatedAt: "2026-12-19T11:30:00Z"
  };
  assert.equal(validateMovieLock(goodMovieLock, "tt1234567", now, true), true);
  assert.equal(validateMovieLock({ ...goodMovieLock, isNewDigital: true }, "tt1234567", now, false), false);
  assert.equal(validateMovieLock({ ...goodMovieLock, distinctMatches: 1 }, "tt1234567", now, false), false);
  assert.equal(validateMovieLock(null, "tt1234567", now, false), false);

  const goodSeriesLock = {
    status: "active",
    seriesLockVer: SERIES_LOCK_VER,
    season: 2,
    imdbId: "tt7654321",
    confirmed: [{ episode: 4, airDate: "2026-12-22" }],
    updatedAt: "2026-12-19T11:30:00Z"
  };
  assert.equal(validateSeriesLock(goodSeriesLock, "tt7654321", 2, now), true);
  assert.equal(validateSeriesLock({ ...goodSeriesLock, confirmed: [] }, "tt7654321", 2, now), false);
  assert.equal(validateSeriesLock({ ...goodSeriesLock, season: 1 }, "tt7654321", 2, now), false);

  assert.equal(validateAwardsDoc({ oscarIds: [597], otherAwardIds: [12] }), true);
  assert.equal(validateAwardsDoc({ oscarIds: "bad" }), false);

  const goodBundle = {
    schema: 1,
    day: "2026-12-19",
    generatedAt: "2026-12-19T11:40:00Z",
    catalogs: { "movie:mov-trending": [] }
  };
  assert.equal(validatePrebuiltBundle(goodBundle, "2026-12-19", now), true);
  assert.equal(validatePrebuiltBundle(goodBundle, "2026-12-20", now), false);
  assert.equal(validatePrebuiltBundle({ ...goodBundle, generatedAt: "2026-12-18T00:00:00Z" }, "2026-12-19", now), false);
});
