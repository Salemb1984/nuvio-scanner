import test from "node:test";
import assert from "node:assert/strict";
import { DAY, META, TODAY, badgeOf, riyadhDay, search, withSeries } from "./helpers/series-world.mjs";

const HOUR = 3600000;
const SEARCH = search("abc");
const outageAfter = async (w, ms) => { w.advance(ms); w.down = true; };
const ENDED = { status: "Ended", last_air_date: "2020-01-01", last_episode_to_air: { season_number: 1, episode_number: 5, air_date: "2020-01-01" } };

test("backup copies: Today lasts six hours, not a full day", async () => {
  for (const [hours, expected] of [[5, 1], [7, 0]]) await withSeries(async (w) => {
    w.air(1, [20]);
    assert.equal((await w.get(TODAY)).body.metas.length, 1);
    await outageAfter(w, hours * HOUR);
    assert.equal((await w.get(TODAY)).body.metas.length, expected, `${hours}h`);
  });
});

test("backup copies: an ongoing series lasts 24 hours, a finished one seven days", async () => {
  for (const [details, hours, served] of [[{}, 23, true], [{}, 25, false], [ENDED, 6 * 24, true], [ENDED, 7 * 24 + 1, false]]) await withSeries(async (w) => {
    w.details = details;
    w.air(1, [20], riyadhDay(w.now - DAY));
    await w.get(SEARCH);
    await w.get(META);
    await outageAfter(w, hours * HOUR);
    const at = `${details.status || "ongoing"} after ${hours}h`;
    assert.equal((await w.get(SEARCH)).body.metas.length, served ? 1 : 0, at);
    assert.equal((await w.get(META)).headers.get("X-Nuvio-Cache") === "STALE", served, at);
  });
});

test("backup copies: a date that has passed is not announced as upcoming, a later one still is", async () => {
  const nextEpisode = (day) => ({ next_episode_to_air: { season_number: 1, episode_number: 21, air_date: day } });
  const premiere = (day) => ({ first_air_date: day, last_air_date: null, last_episode_to_air: null, next_episode_to_air: { season_number: 1, episode_number: 1, air_date: day } });
  const onPage = /القادمة: /; // the details page names the day of the week
  for (const [details, announced] of [[nextEpisode, /^مستمر • قادم \d/], [premiere, /^قريباً \d/]]) {
    for (const [daysAhead, kept] of [[1, false], [5, true]]) await withSeries(async (w) => {
      w.details = details(riyadhDay(w.now + daysAhead * DAY));
      w.air(1, [10], riyadhDay(w.now - 12 * DAY));
      const live = (await w.get(SEARCH)).item;
      assert.match(live.description, announced);
      await w.get(META);
      await outageAfter(w, 20 * HOUR);
      for (const path of [SEARCH, META]) {
        const { item, headers } = await w.get(path);
        assert.equal(headers.get("X-Nuvio-Cache"), "STALE");
        assert.equal((path === META ? onPage : announced).test(item.description), kept, `${path} in ${daysAhead} days`);
        if (kept) assert.equal(item.poster, live.poster);
        else assert.match(item.poster, /^https:\/\/image\.tmdb\.org\//);
      }
    });
  }
});

// A film in cinemas since last month whose digital release is some days ahead.
async function withFilm(daysAhead, fn) {
  await withSeries(async (w) => {
    const date = (type, days) => ({ type, release_date: `${riyadhDay(w.now + days * DAY)}T00:00:00.000Z` });
    const film = { id: 55, title: "Film", overview: "Story.", status: "Released", release_date: riyadhDay(w.now - 30 * DAY), poster_path: "/poster123.jpg", original_language: "en", vote_average: 7, genres: [], genre_ids: [18],
      external_ids: { imdb_id: "tt55" }, release_dates: { results: [{ iso_3166_1: "US", release_dates: [date(3, -30), date(4, daysAhead)] }] } };
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (w.down) return reply({}, 503);
      if (url.includes("cinemeta")) return reply({ meta: { imdbRating: "7.0" } });
      if (url.includes("/find/")) return reply({ movie_results: [film] });
      return reply(/\/movie\/55\b/.test(url) ? film : { results: [film] });
    };
    w.store.set("https://w.dev/__awards-cache/tmdb-awards-v1", { until: Infinity, res: reply({ oscarIds: [1], otherAwardIds: [2] }) });
    await fn(w);
  });
}

test("backup copies: a film loses the digital release date that has come, and keeps its cinema badge", async () => {
  const LIST = "/catalog/movie/mov-top.json", PAGE = "/meta/movie/tt55.json";
  for (const [daysAhead, kept] of [[1, false], [5, true]]) await withFilm(daysAhead, async (w) => {
    const live = (await w.get(LIST)).item;
    assert.match(live.description, /^سينما • قادم \d+ \S+ • Story\.$/);
    assert.equal(badgeOf((await w.get(PAGE)).item), badgeOf(live));
    await outageAfter(w, 20 * HOUR);
    for (const path of [LIST, PAGE]) {
      const { item, headers } = await w.get(path), at = `${path} in ${daysAhead} days`;
      assert.equal(headers.get("X-Nuvio-Cache"), "STALE", at);
      if (kept) assert.equal(item.poster, live.poster, at);
      else assert.equal(badgeOf(item), "سينما", at);
      if (path === LIST) assert.equal(item.description, kept ? live.description : "سينما • Story.", at);
      else assert.match(item.description, kept ? /^في السينما • النسخة الرقمية: [^\n]+\nStory\.$/ : /^في السينما\nStory\.$/, at);
    }
  });
});

test("the next-page cursor lives two hours and its key does not depend on the snapshot", async () => {
  await withSeries(async (w) => {
    w.air(1, [20]);
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    await w.get(SEARCH);
    const [[url, { res }], ...others] = [...w.store].filter(([key]) => key.includes("/__last-good-v1/cursor/"));
    assert.equal(others.length, 0);
    assert.equal(res.headers.get("Cache-Control"), "public, max-age=7200");
    assert.doesNotMatch(url, /genA/);
  });
});
