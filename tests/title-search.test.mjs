import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { editDistance, titleSpellings } from "../src/shared/search-text.mjs";
import { closestText, matchesTitle } from "../src/worker/title-search.mjs";
import { resetSnapshotStoreCache } from "../src/worker/snapshot-store.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const down = () => json({}, 503);
const work = (id, title, extra = {}) => ({ id, title, name: title, poster_path: "/p.jpg", original_language: "en", genre_ids: [18], popularity: 10, vote_average: 8, release_date: "2014-01-01", first_air_date: "2014-01-01", overview: "Story.", ...extra });

// `tmdb` maps a query to its results, `cinemeta` and `tvmaze` to the titles they suggest.
async function withSearch({ tmdb = {}, cinemeta = {}, tvmaze = {}, cinemetaMeta }, fn) {
  const prev = { fetch: globalThis.fetch, caches: globalThis.caches };
  const store = new Map(), byId = new Map(Object.values(tmdb).flat().map((item) => [item.id, item]));
  const world = { calls: [], tmdb, cinemeta, tvmaze, cinemetaMeta, store };
  let used = 0;
  globalThis.caches = { default: {
    async match(req) { used++; return store.get(req.url)?.clone(); },
    async put(req, res) { used++; store.set(req.url, res.clone()); }
  } };
  globalThis.fetch = async (input) => {
    used++;
    const url = new URL(String(input)), { hostname, pathname, searchParams } = url;
    if (hostname === "v3-cinemeta.strem.io" && pathname.startsWith("/catalog/")) {
      const text = decodeURIComponent(pathname.match(/search=(.*)\.json$/)[1]);
      world.calls.push("cinemeta:" + text);
      return typeof world.cinemeta === "function" ? world.cinemeta() : json({ metas: (world.cinemeta[text] || []).map((name) => ({ name })) });
    }
    if (hostname === "v3-cinemeta.strem.io" && world.cinemetaMeta) return world.cinemetaMeta();
    if (hostname === "api.tvmaze.com") {
      const text = searchParams.get("q");
      world.calls.push("tvmaze:" + text);
      return typeof world.tvmaze === "function" ? world.tvmaze() : json((world.tvmaze[text] || []).map((name) => ({ show: { name } })));
    }
    if (pathname.startsWith("/3/search/")) {
      const text = searchParams.get("query"), page = Number(searchParams.get("page"));
      world.calls.push(`tmdb:${text}:${page}`);
      const all = world.tmdb[text] || [];
      if (typeof all === "function") return all();
      return json({ page, results: all.slice((page - 1) * 20, page * 20), total_pages: Math.ceil(all.length / 20) });
    }
    const id = Number(pathname.match(/\/(?:movie|tv)\/(\d+)/)?.[1]);
    if (id) return json({ ...byId.get(id), status: "Released", genres: [], seasons: [], external_ids: { imdb_id: "tt" + id }, release_dates: { results: [] } });
    return json({}, 404);
  };
  const env = { TMDB_API_KEY: "k", EARLY_KV: { async get() { return null; }, async put() { throw new Error("no KV writes"); } } };
  world.search = async (text, { type = "movie", skip = 0 } = {}) => {
    world.calls.length = 0; used = 0;
    const pending = [];
    const path = `/catalog/${type}/${type === "movie" ? "mov" : "tv"}-search/search=${encodeURIComponent(text)}${skip ? `&skip=${skip}` : ""}.json`;
    const res = await worker.fetch(new Request("https://w.dev" + path), env, { waitUntil(p) { pending.push(p); } });
    const { metas } = await res.json();
    for (let i = 0; i < pending.length; i++) await pending[i];
    return { metas, names: metas.map((m) => m.name), ids: metas.map((m) => Number(m.id.slice(2))), calls: [...world.calls], used, status: res.status, degraded: res.headers.get("X-Nuvio-Degraded"), cacheControl: res.headers.get("Cache-Control") };
  };
  resetSnapshotStoreCache();
  try { return await fn(world); } finally { globalThis.fetch = prev.fetch; globalThis.caches = prev.caches; resetSnapshotStoreCache(); }
}

test("a search that matches a title asks nothing else and keeps TMDB's order", async () => {
  const tmdb = { "dark kni": [work(1, "Batman: The Dark Knight Returns"), work(2, "The Dark Knight")], "fast and furious": [work(3, "Fast & Furious")], "la casa de papel": [work(4, "Money Heist", { original_name: "La casa de papel" })], "بين النجوم": [work(5, "Interstellar")] };
  await withSearch({ tmdb }, async (w) => {
    assert.deepEqual((await w.search("dark kni")).names, ["Batman: The Dark Knight Returns", "The Dark Knight"]);
    for (const query of Object.keys(tmdb)) {
      w.store.clear();
      const { calls } = await w.search(query, { type: query.startsWith("la") ? "series" : "movie" });
      assert.deepEqual(calls, [`tmdb:${query}:1`]);
    }
  });
});

test("a typing error is corrected by the closest title that Cinemeta suggests", async () => {
  await withSearch({
    tmdb: { "Interstellar": [work(1, "Interstellar"), work(2, "Interstellar Wars"), work(3, "Unrelated")], "Interstelar": [work(4, "Interstelar", { popularity: 0.1 })] },
    cinemeta: { intersteler: ["Interstellar", "Interstella 5555", "Interstelar"] }
  }, async (w) => {
    const { names, calls } = await w.search("intersteler");
    assert.deepEqual(names, ["Interstellar", "Interstellar Wars", "Interstelar"], "the famous one first, and nothing unrelated");
    assert.deepEqual(calls, ["tmdb:intersteler:1", "cinemeta:intersteler", "tmdb:Interstellar:1", "tmdb:Interstelar:1"]);
  });
});

test("for a series TVMaze is asked too, and the more popular of two corrections comes first", async () => {
  await withSearch({
    tmdb: { "Breaking Bed": [work(1, "Breaking Bed", { popularity: 0.2 })], "Breaking Bad": [work(2, "Breaking Bad", { popularity: 200 })] },
    cinemeta: { "braking bed": ["Breaking Bed"] }, tvmaze: { "braking bed": ["Breaking Bad"] }
  }, async (w) => {
    assert.deepEqual((await w.search("braking bed", { type: "series" })).names, ["Breaking Bad", "Breaking Bed"]);
  });
});

test("TMDB's own results stay after the corrected ones, once each, and nothing far from the query is added", async () => {
  await withSearch({
    tmdb: { "jokerr": [work(9, "Return of the Joker"), work(1, "Joker")], "joker": [work(1, "Joker"), work(2, "Joker: Folie à Deux")], "obscure thing": [work(8, "Some Alias")] },
    cinemeta: { jokerr: ["Joker: Folie à Deux"], "obscure thing": ["Stranger Things"], obscure: ["The Obscure"] }
  }, async (w) => {
    assert.deepEqual((await w.search("jokerr")).names, ["Joker", "Joker: Folie à Deux", "Return of the Joker"]);
    assert.deepEqual((await w.search("obscure thing")).names, ["Some Alias"]);
  });
});

test("when a misspelled word hides the others, the longest word finds the title", async () => {
  await withSearch({ tmdb: { "The Godfather": [work(1, "The Godfather")] }, cinemeta: { godfather: ["The Godfather", "Tokyo Godfathers"] } }, async (w) => {
    const { names, calls } = await w.search("teh godfather");
    assert.deepEqual(names, ["The Godfather"]);
    assert.ok(calls.includes("cinemeta:godfather"));
  });
});

test("an Arabic title is found in its other spellings, and the search stops at the first that has results", async () => {
  await withSearch({ tmdb: { "لعبة العروش": [work(1, "Game of Thrones")], "أوبنهايمر": [work(2, "Oppenheimer")], "إوبنهايمر": [work(3, "Wrong")], "الفيل الأزرق": [work(4, "The Blue Elephant")], "على كف عفريت": [work(5, "Beauty and the Dogs")] } }, async (w) => {
    assert.deepEqual((await w.search("لعبه العروش", { type: "series" })).names, ["Game of Thrones"]);
    const { names, calls } = await w.search("اوبنهايمر");
    assert.deepEqual(names, ["Oppenheimer"]);
    assert.deepEqual(calls, ["tmdb:اوبنهايمر:1", "tmdb:أوبنهايمر:1"]);
    assert.deepEqual((await w.search("الفيل الازرق")).names, ["The Blue Elephant"]);
    assert.deepEqual((await w.search("علي كف عفريت")).names, ["Beauty and the Dogs"]);
    assert.ok((await w.search("كلام لا يوجد له فيلم")).calls.every((call) => call.startsWith("tmdb:")), "other sources are for Latin text");
  });
});

test("vowel marks are sent as typed, because TMDB has titles that are found only with them", async () => {
  await withSearch({ tmdb: { "لعبة الحبّار": [work(1, "Squid Game")], "حراس المجرة": [work(2, "Guardians of the Galaxy")] } }, async (w) => {
    assert.deepEqual((await w.search("لعبة الحبّار", { type: "series" })).names, ["Squid Game"]);
    assert.deepEqual((await w.search("حُراس المجرة")).names, ["Guardians of the Galaxy"]);
  });
});

test("fewer than four letters are never corrected, because the apps search while the user types", async () => {
  await withSearch({ cinemeta: { xyz: ["Xyzz"] } }, async (w) => {
    assert.deepEqual((await w.search("xyz")).calls, ["tmdb:xyz:1"]);
    assert.deepEqual((await w.search("لعب")).calls, ["tmdb:لعب:1"]);
  });
});

test("the pages of a corrected search agree: no title is repeated or lost, and the sources are asked once", async () => {
  const batman = Array.from({ length: 45 }, (_, i) => work(100 + i, `Batman ${i}`));
  await withSearch({ tmdb: { "batmn": [work(1, "Alias One"), work(110, "Batman 10")], "Batman": batman }, cinemeta: { batmn: ["Batman"] } }, async (w) => {
    const ids = [];
    for (let page = 0; page < 6; page++) {
      const { ids: found, calls } = await w.search("batmn", { skip: ids.length });
      if (page) assert.ok(calls.every((call) => call.startsWith("tmdb:")), calls.join());
      if (!found.length) break;
      ids.push(...found);
    }
    assert.equal(ids.length, 46);
    assert.equal(new Set(ids).size, 46);
    assert.deepEqual(ids.slice(0, 20), batman.slice(0, 20).map((item) => item.id));
  });
});

// Reads page after page as the apps do, until one is empty. `before(n)` runs ahead of page n.
async function readPages(w, query, before = () => {}, type = "movie") {
  const pages = [], ids = [];
  for (let n = 1; n < 9; n++) {
    before(n);
    const page = await w.search(query, { skip: ids.length, type });
    if (!page.ids.length) break;
    pages.push(page); ids.push(...page.ids);
  }
  return { pages, ids };
}
const series = (from, count, title) => Array.from({ length: count }, (_, i) => work(from + i, `${title} ${i}`));

test("a match on a later page of TMDB's own answer does not interrupt a corrected search", async () => {
  // The query itself matches a title on its second page only.
  const latin = { tmdb: { "batmn": [...series(500, 20, "Alias"), work(600, "Batmn")], "Batman": series(100, 60, "Batman") }, cinemeta: { batmn: ["Batman"] } };
  const arabic = { tmdb: { "لعبه العروش": [...series(500, 20, "Alias").map((item) => ({ ...item, poster_path: null })), work(600, "لعبه العروش")], "لعبة العروش": series(100, 60, "Thrones") } };
  for (const [query, world, count] of [["batmn", latin, 80], ["لعبه العروش", arabic, 80]]) {
    await withSearch(world, async (w) => {
      const { pages, ids } = await readPages(w, query);
      assert.equal(pages.length, count / 20, query);
      assert.deepEqual(ids.filter((id) => id < 500), Array.from({ length: 60 }, (_, i) => 100 + i), "all of them, in order");
      assert.equal(new Set(ids).size, ids.length);
      assert.equal(ids.length, count);
      for (const page of pages.slice(1)) assert.ok(!page.calls.some((call) => call.startsWith(`tmdb:${query}:`)), page.calls.join());
    });
  }
});

test("without the saved correction a later page decides by the first one, and agrees with the pages before it", async () => {
  const world = { tmdb: { "batmn": [...series(500, 20, "Alias"), ...series(600, 40, "Batmn")], "Batman": series(100, 60, "Batman") }, cinemeta: { batmn: ["Batman"] } };
  await withSearch(world, async (w) => {
    const forget = (n) => { if (n === 3) for (const key of [...w.store.keys()]) if (key.includes("__title-correction")) w.store.delete(key); };
    const { pages, ids } = await readPages(w, "batmn", forget);
    assert.ok(pages[2].calls.includes("tmdb:batmn:1") && !pages[2].calls.includes("tmdb:batmn:3"));
    assert.equal(ids.length, 80);
    assert.equal(new Set(ids).size, 80);
  });
});

test("once TMDB answers the query itself, every page forgets the saved correction", async () => {
  for (const [query, corrected, title] of [["batmn", "Batman", "Batmn"], ["لعبه العروش", "لعبة العروش", "Thrones"]]) {
    const learned = series(500, 45, title);
    const world = { tmdb: { [corrected]: series(100, 60, "Batman"), learned }, cinemeta: { batmn: ["Batman"] } };
    await withSearch(world, async (w) => {
      assert.deepEqual((await readPages(w, query)).ids, series(100, 60, "").map((item) => item.id), "corrected at first");
      const saved = [...w.store].filter(([key]) => key.includes("__title-correction"));
      assert.equal(saved.length, 1);
      w.store.clear();
      w.store.set(...saved[0]);
      w.tmdb[query] = learned;
      const { ids, pages } = await readPages(w, query);
      assert.deepEqual(ids, learned.map((item) => item.id), query);
      assert.deepEqual(pages.map((page) => page.calls), [1, 2, 3].map((n) => [`tmdb:${query}:${n}`]));
    });
  }
});

test("a correct search reads the saved correction once, and writes none", async () => {
  await withSearch({ tmdb: { batman: series(100, 5, "Batman") } }, async (w) => {
    await w.search("batman");
    assert.equal([...w.store.keys()].filter((key) => key.includes("__title-correction")).length, 0);
  });
});

test("a query that nothing corrects keeps TMDB's own pages, and an outage on a later page is still one", async () => {
  await withSearch({ tmdb: { "zzqqx": series(500, 25, "Alias") } }, async (w) => {
    const { ids } = await readPages(w, "zzqqx");
    assert.deepEqual(ids, series(500, 25, "").map((item) => item.id));
    w.store.clear();
    w.tmdb.zzqqx = down;
    assert.equal((await w.search("zzqqx", { skip: 20 })).status, 503);
  });
});

test("a later page of a correct search is not mistaken for a typing error", async () => {
  const tmdb = { matrix: [...Array.from({ length: 20 }, (_, i) => work(1 + i, `Matrix ${i}`)), work(50, "Alias")] };
  await withSearch({ tmdb, cinemeta: { matrix: ["Matrix"] } }, async (w) => {
    await w.search("matrix");
    const { names, calls } = await w.search("matrix", { skip: 20 });
    assert.deepEqual(names, ["Alias"]);
    assert.ok(!calls.some((call) => call.startsWith("cinemeta")));
  });
});

test("with Cinemeta and TVMaze down the search answers as TMDB did, and asks them again soon", async () => {
  await withSearch({ tmdb: { "strnger things": [work(9, "Some Alias")], "Stranger Things": [work(1, "Stranger Things")] }, cinemeta: down, tvmaze: () => { throw new Error("timeout"); } }, async (w) => {
    const first = await w.search("strnger things", { type: "series" });
    assert.deepEqual([first.status, first.degraded, first.names], [200, null, ["Some Alias"]]);
    for (const [url, res] of w.store) if (/__title-correction|__catalog-cache/.test(url)) assert.ok(Number(res.headers.get("Cache-Control").match(/max-age=(\d+)/)[1]) <= 600, url);
    w.store.clear();
    w.tvmaze = { "strnger things": ["Stranger Things"] };
    assert.deepEqual((await w.search("strnger things", { type: "series" })).names, ["Stranger Things", "Some Alias"], "one source is enough");
    w.store.clear();
    w.tmdb["Stranger Things"] = down;
    const last = await w.search("strnger things", { type: "series" });
    assert.deepEqual([last.status, last.degraded, last.names], [200, null, ["Some Alias"]]);
    // TMDB itself failing on the query is an outage, as before.
    w.store.clear();
    w.tmdb["strnger things"] = down;
    assert.equal((await w.search("strnger things", { type: "series" })).status, 503);
  });
});

test("the costliest corrected search stays within the subrequest limit", async () => {
  const many = (from, title) => Array.from({ length: 20 }, (_, i) => work(from + i, `${title} ${i}`));
  await withSearch({ tmdb: { "brakng bedd": [], "Breaking Bed": many(100, "Breaking Bed"), "Breaking Bad": many(200, "Breaking Bad") }, cinemeta: { brakng: ["Breaking Bed"] }, tvmaze: { brakng: ["Breaking Bad"] } }, async (w) => {
    const { names, used } = await w.search("brakng bedd", { type: "series" });
    assert.equal(names.length, 20);
    assert.ok(used <= 45, `${used} calls`);
  });
  await withSearch({ tmdb: { "إلإ إلإ": [] } }, async (w) => {
    const { calls } = await w.search("اوراق اشجار اخيره");
    assert.ok(calls.length <= 6, calls.join(" | "));
  });
});

test("letters, words and spellings are compared as people type them", () => {
  assert.equal(editDistance("gmae", "game"), 1);
  assert.equal(editDistance("avatr", "avatar"), 1);
  assert.equal(editDistance("", "abc"), 3);
  assert.equal(closestText("wensday", "Wednesday").distance, 2);
  assert.equal(closestText("godfahter", "The Godfather").text, "The Godfather");
  assert.equal(closestText("wensday", "The Wendy Williams Show"), null);
  assert.ok(matchesTitle("spiderman no", { title: "Spider-Man: No Way Home" }));
  assert.ok(!matchesTitle("batmn", { title: "Batman" }));
  assert.equal(titleSpellings("لعبه العروش")[0], "لعبة العروش");
  assert.equal(titleSpellings("الفيل الازرق")[0], "الفيل الأزرق");
  assert.ok(titleSpellings("ليالى الحلميه").includes("ليالي الحلمية"));
  assert.ok(titleSpellings("الاختيار الاول").includes("الاختيار الأول"), "\"اختيار\" has no hamza");
  assert.deepEqual(titleSpellings("batman"), []);
});

// In the later pages of a corrected search only the works that match the correction are kept.
// Series, because a list of films needs the awards to count as complete.
test("a page with nothing to show does not hide the pages after it", async () => {
  const corrected = [...series(100, 20, "Batman"), ...series(200, 20, "Unrelated"), ...series(300, 25, "Batman"), ...series(400, 35, "Unrelated")];
  await withSearch({ tmdb: { Batman: corrected }, cinemeta: { batmn: ["Batman"] } }, async (w) => {
    const expected = [...series(100, 20, ""), ...series(300, 25, "")].map((item) => item.id);
    const { ids, pages } = await readPages(w, "batmn", undefined, "series");
    assert.deepEqual(ids, expected);
    assert.deepEqual(pages.slice(1).map((page) => page.calls), [["tmdb:Batman:2", "tmdb:Batman:3"], ["tmdb:Batman:4"]], "the next page follows the last one that was read, and the correction is read once");
    assert.ok(pages.every((page) => page.used <= 45));
    assert.deepEqual((await readPages(w, "batmn", undefined, "series")).ids, expected, "from the cache as well");

    // The saved pages are gone, only their last good copies are left, and TMDB is down.
    for (const key of [...w.store.keys()]) if (/__catalog-c/.test(key)) w.store.delete(key);
    w.tmdb.Batman = down;
    assert.deepEqual((await readPages(w, "batmn", undefined, "series")).ids, expected, "and from the last good copies");
  });
});

test("at most two further pages are asked for, and none when one title is left", async () => {
  const pagesOf = (...titles) => titles.flatMap((title, i) => series(100 * (i + 1), 20, title));
  for (const [titles, left, calls] of [
    [["Batman", "Unrelated", "Unrelated", "Unrelated", "Batman"], 0, ["tmdb:Batman:2", "tmdb:Batman:3", "tmdb:Batman:4"]],
    [["Batman", "Unrelated", "Unrelated"], 1, ["tmdb:Batman:2"]]
  ]) {
    const corrected = pagesOf(...titles);
    if (left) corrected[25] = work(999, "Batman Returns");
    await withSearch({ tmdb: { Batman: corrected }, cinemeta: { batmn: ["Batman"] } }, async (w) => {
      await w.search("batmn");
      const second = await w.search("batmn", { skip: 20 });
      assert.deepEqual([second.ids.length, second.status, second.calls], [left, 200, calls]);
    });
  }
});

test("a search by title leaves no work out: any genre, without a poster, and under its own name if it has no other", async () => {
  const noPoster = { poster_path: null };
  const tmdb = {
    survivor: [work(1, "Survivor Lost", noPoster), work(2, "Survivor", { genre_ids: [10764] }), work(3, "Survivor News", { genre_ids: [10763] }), work(4, "Survivor Talk", { genre_ids: [10767] }), work(5, "生存者", { original_language: "ja" })],
    "رامز": [work(6, "رامز القادم", { ...noPoster, original_language: "ar" })]
  };
  for (const type of ["series", "movie"]) {
    await withSearch({ tmdb }, async (w) => {
      const { names, metas } = await w.search("survivor", { type });
      assert.deepEqual(names, ["Survivor", "Survivor News", "Survivor Talk", "生存者", "Survivor Lost"], "without a poster comes last");
      assert.ok(metas.slice(0, 4).every((meta) => meta.poster) && !metas[4].poster, "and no broken picture address");
      assert.deepEqual((await w.search("survivor", { type })).names, names, "from the cache as well");
      assert.deepEqual((await w.search("رامز", { type })).names, ["رامز القادم"]);
    });
  }
});

test("a name that could not be looked up does not hide the work, and is asked for again soon", async () => {
  await withSearch({ tmdb: { survivor: [work(1, "Survivor"), work(5, "生存者", { original_language: "ja" })] }, cinemetaMeta: down }, async (w) => {
    const first = await w.search("survivor", { type: "series" });
    assert.deepEqual(first.names, ["Survivor", "生存者"]);
    const [, page] = [...w.store].find(([key]) => /__catalog-c/.test(key));
    assert.equal(page.headers.get("Cache-Control"), "public, max-age=60");
    for (const key of [...w.store.keys()]) if (/__catalog-c/.test(key)) w.store.delete(key);
    w.cinemetaMeta = () => json({ meta: { name: "The Survivor" } });
    assert.deepEqual((await w.search("survivor", { type: "series" })).names, ["Survivor", "The Survivor"]);
  });
});

test("a corrected search keeps what TMDB found without a poster, and such a work does not stop a correction", async () => {
  const noPoster = { poster_path: null };
  const tmdb = { batmn: [work(1, "Batmn", noPoster)], Batman: [work(2, "Batman Lost", noPoster), work(3, "Batman")], "لعبه": [work(4, "لعبه", noPoster)], "لعبة": [work(5, "لعبة")] };
  await withSearch({ tmdb, cinemeta: { batmn: ["Batman"] } }, async (w) => {
    assert.deepEqual((await w.search("batmn", { type: "series" })).ids, [3, 2, 1]);
    assert.deepEqual((await w.search("لعبه", { type: "series" })).ids, [5, 4]);
  });
});

test("a request that crashes is logged without the text of the search", async () => {
  const prev = console.error, lines = [];
  console.error = (line) => lines.push(String(line));
  try {
    const crash = { get TMDB_API_KEY() { throw new Error("boom"); } };
    for (const path of ["search=private%20words.json", "search=private%20words&skip=20.json", "search%3Dprivate%20words.json", "search=safe/private%20words.json", "search=safe&private%20words.json"]) {
      const res = await worker.fetch(new Request(`https://w.dev/catalog/movie/mov-search/${path}`), crash, {});
      assert.equal(res.status, 503);
    }
  } finally { console.error = prev; }
  assert.equal(lines.length, 5);
  for (const line of lines) {
    assert.doesNotMatch(line, /private|words/);
    assert.match(line, /\/catalog\/movie\/mov-search\/search/, "the rest of the path still helps");
  }
});

test("/status reports a search that failed without its text", async () => {
  await withSearch({ tmdb: { "private words": down, "كلمات خاصة": down } }, async (w) => {
    for (const query of ["private words", "كلمات خاصة"]) assert.equal((await w.search(query)).status, 503);
    const env = { STATUS_KEY: "s", TMDB_API_KEY: "k", EARLY_KV: { async get() { return null; }, async put() {} } };
    const res = await worker.fetch(new Request("https://w.dev/status", { headers: { "X-Status-Key": "s" } }), env, { waitUntil() {} });
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.doesNotMatch(decodeURIComponent(body.replace(/%(?![0-9a-f]{2})/gi, "")), /private|words|كلمات|خاصة/);
    const notes = JSON.parse(body).diagnostics.recentEvents.filter((event) => event.metric === "catalogDegraded").map((event) => event.note);
    assert.ok(notes.length >= 2 && notes.slice(-2).every((note) => note.includes("/mov-search/")), "which list failed still shows");
  });
});
