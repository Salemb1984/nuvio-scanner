import test from "node:test";
import assert from "node:assert/strict";
import { isUnwantedWork } from "../src/shared/content-filter.mjs";
import { META, riyadhDay, search, withSeries } from "./helpers/series-world.mjs";
import { json, runScan } from "./helpers/scan-run.mjs";

const film = (votes, { keywords = [], ...details } = {}) => isUnwantedWork({ id: 1, vote_count: votes, keywords: { keywords: keywords.map((name) => ({ name })) }, ...details }, null, true);
const series = (votes, { keywords = [], ...details } = {}) => isUnwantedWork({ id: 1, vote_count: votes, keywords: { results: keywords.map((name) => ({ name })) }, ...details }, null, false);

test("a work about a same-sex relationship stays only if it is well known", () => {
  for (const name of ["boys' love (bl)", "Boys’ Love", "girls' love (gl)", "gay romance", "lesbian relationship", "same-sex romance", "yaoi", "bl"]) {
    assert.ok(film(149, { keywords: [name] }) && series(99, { keywords: [name] }), name);
    assert.ok(!film(150, { keywords: [name] }) && !series(100, { keywords: [name] }), name);
  }
  assert.ok(series(20, { overview: "A Thai boys’ love series about two rivals." }));
});

test("a work with such a character stays unless hardly anybody knows it", () => {
  for (const name of ["lgbt", "lgbtq+", "gay", "lesbian", "homosexuality"]) {
    assert.ok(film(49, { keywords: [name] }) && series(49, { keywords: [name] }), name);
    assert.ok(!film(50, { keywords: [name] }) && !series(50, { keywords: [name] }), name);
  }
});

test("a work that lives on sex stays only if it is well known, an adult film never", () => {
  for (const name of ["erotic movie", "softcore", "pink film", "sexploitation", "adult film", "hentai"]) {
    assert.ok(film(99, { keywords: [name] }) && series(69, { keywords: [name] }), name);
    assert.ok(!film(100, { keywords: [name] }) && !series(70, { keywords: [name] }), name);
  }
  for (const overview of [
    "Get ready for another sultry movie about a bored housewife.", "A titillating film about a young woman.", "She secretly satisfies her sexual desires with a thief.",
    "A sexually charged family drama.", "She retires from the adult film industry.", "An erotic thriller."
  ]) assert.ok(film(10, { overview }) && !film(100, { overview }), overview);
  assert.ok(film(90000, { adult: true }));
  assert.ok(isUnwantedWork({ id: 1, vote_count: 90000 }, { adult: true }, true));
});

test("the works of a company that makes only such films are always left out", () => {
  assert.ok(film(90000, { production_companies: [{ name: "Warner Bros." }, { name: "VMX" }] }));
  assert.ok(series(90000, { networks: [{ name: "Vivamax" }] }));
  assert.ok(film(90000, { homepage: "https://www.vivamax.net/movie/1" }));
  assert.ok(film(90000, { release_dates: { results: [{ iso_3166_1: "PH", release_dates: [{ type: 4, note: "VMX" }] }] } }));
  for (const name of ["Viva Films", "Rebecca Films", "Columbia Pictures"]) assert.ok(!film(0, { production_companies: [{ name }] }), name);
  assert.ok(!film(0, { release_dates: { results: [{ release_dates: [{ type: 4, note: "Netflix" }, {}] }, null] } }));
});

test("an Arabic work is not left out for its votes, its keywords or its story", () => {
  const original_language = "ar";
  for (const votes of [0, 42, 76]) {
    for (const name of ["gay theme", "lgbt", "erotic movie"]) assert.ok(!film(votes, { original_language, keywords: [name] }) && !series(votes, { original_language, keywords: [name] }), name);
    assert.ok(!film(votes, { original_language, overview: "Three friends are determined to watch a porno video." }));
  }
  assert.ok(!isUnwantedWork({ id: 1, vote_count: 0, keywords: { keywords: [{ name: "gay theme" }] } }, { original_language }, true));
  assert.ok(film(42, { original_language: "en", keywords: ["gay theme"] }), "other languages keep the rule");
  assert.ok(film(0, { original_language, adult: true }) && film(0, { original_language, external_ids: { imdb_id: "tt50731160" } }), "an adult film and a title left out by hand");
});

test("ordinary works are left alone, however few votes they have", () => {
  for (const keywords of [["yuri gagarin", "space"], ["ballet", "gaylord"], ["romance", "love triangle"], ["sex education"], ["sexual abuse"]]) assert.ok(!film(0, { keywords }), keywords[0]);
  for (const overview of [
    "A detective investigates the sexual abuse of a child.", "On a sultry summer night, two families meet.", "The adult son of a farmer returns home.", "A carnival comes to town.",
    "A romance between a singer and her bodyguard.", "He teaches sexual education at a school.", "The gay capital of the twenties was Berlin."
  ]) assert.ok(!film(0, { overview }), overview);
  assert.ok(!isUnwantedWork(null, null, true) && !film(0) && !series(0));
});

test("a title without keywords can be left out by hand", () => {
  assert.ok(series(5000, { external_ids: { imdb_id: "tt39039439" } }));
  assert.ok(isUnwantedWork({ id: 1873175, vote_count: 3 }, null, true));
});

test("lists leave such a series out, a search by title finds it, and its page opens", async () => {
  await withSeries(async (w) => {
    w.air(1, [1, 2], riyadhDay(w.now - 400 * 86400000));
    w.details = { status: "Ended", vote_count: 99, keywords: { results: [{ name: "boys' love (bl)" }] } };
    const LIST = "/catalog/series/tv-popular/genre=Asian.json";
    assert.equal((await w.get(LIST)).body.metas.length, 0);
    assert.equal((await w.get(search("test"))).body.metas.length, 1);
    assert.equal((await w.get(META)).item.name, "Test Drama");
    w.store.clear();
    w.details.vote_count = 100;
    assert.equal((await w.get(LIST)).body.metas.length, 1);
    // The same for a country that the lists leave out.
    w.store.clear();
    w.details = { origin_country: ["IN"], original_language: "hi" };
    assert.equal((await w.get(LIST)).body.metas.length, 0);
    assert.equal((await w.get(search("test"))).body.metas.length, 1);
  });
});

test("the scanner does not publish such a title", async () => {
  const { snap } = await runScan({ intercept: (url) => (url.pathname.endsWith("/3/movie/100002") ? json({
    id: 100002, title: "Film", status: "Released", poster_path: "/p.jpg", original_language: "tl", release_date: "2010-01-01", overview: "A sultry movie.", external_ids: {}, release_dates: { results: [] }, genres: []
  }) : null) });
  const ids = snap.prebuilt.catalogs["movie:mov-popular"].map((row) => row.id);
  assert.deepEqual(ids, ["tt100001"]);
});
