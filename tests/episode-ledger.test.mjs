import test from "node:test";
import assert from "node:assert/strict";
import { DAY, HOME, META, TODAY, riyadhDay, search, withSeries } from "./helpers/series-world.mjs";

test("home, search, details, home: every path shows the episode search discovered, with one poster", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    assert.equal(await w.label(HOME), "جديد ح18");
    const found = (await w.get(search("abc"))).item;
    assert.match(found.description, /^اليوم ح20/);
    const details = (await w.get(META)).item;
    assert.match(details.description, /\nاليوم: الحلقة 20/);
    const before = w.calls.length;
    const home = await w.get(HOME);
    assert.match(home.item.description, /^اليوم ح20/);
    assert.match((await w.get(TODAY)).item.description, /^اليوم ح20/);
    assert.equal(w.calls.length, before, "home must not call TMDB");
    assert.equal(home.item.poster, found.poster);
    assert.equal(home.item.poster, details.poster);
    assert.equal(w.kvPuts, 0);
    assert.equal(home.headers.get("X-Nuvio-Titles"), null);
  });
});

test("details discover an episode: cached home and cached search pages both catch up", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [18], riyadhDay(w.now - DAY));
    assert.equal(await w.label(HOME), "جديد ح18");
    assert.equal(await w.label(search("abc")), "جديد ح18");
    w.air(1, [20]);
    assert.equal(await w.label(META), "اليوم ح20");
    assert.equal(await w.label(HOME), "اليوم ح20");
    assert.equal(await w.label(search("abc")), "اليوم ح20");
  });
});

test("a page that already reflects the discovery is served from cache again", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    for (const path of [search("abc"), META, HOME]) {
      await w.get(path);
      assert.equal((await w.get(path)).headers.get("X-Nuvio-Cache"), "HIT", path);
    }
  });
});

test("the next publish takes over, and an older publish never rolls the episode back", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    await w.get(search("abc"));
    w.publish("b", "genB", { label: "جديد ح19", ep: 19 });
    assert.equal(await w.label(HOME), "اليوم ح20");
    w.publish("a", "genC", { label: "اليوم ح21", ep: 21, airDate: riyadhDay(w.now) });
    assert.equal(await w.label(HOME), "اليوم ح21");
    assert.equal(await w.label(search("abc")), "اليوم ح21");
  });
});

test("after Riyadh midnight the discovered 'today' badge becomes 'new' and leaves the Today row", async () => {
  await withSeries(async (w) => {
    w.advance(11 * 3600000); // 23:00 in Riyadh
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    assert.equal(await w.label(search("abc")), "اليوم ح20");
    w.advance(70 * 60000);
    assert.equal(await w.label(HOME), "جديد ح20");
    assert.equal((await w.get(TODAY)).body.metas.length, 0);
    assert.equal(await w.label(META), "جديد ح20");
  });
});

test("a new season beats a higher episode number of the previous season", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.seasons = [{ season_number: 1, episode_count: 18 }, { season_number: 2, episode_count: 10 }];
    w.air(2, [1], riyadhDay(w.now - DAY));
    const found = (await w.get(search("abc"))).item;
    assert.match(found.description, /^موسم جديد 2/);
    const home = (await w.get(HOME)).item;
    assert.match(home.description, /^موسم جديد 2/);
    assert.equal(home.poster, found.poster);
  });
});

test("a discovery expires after three hours", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    await w.get(search("abc"));
    w.advance(3 * 3600000 + 1000);
    w.publish("b", "genB", { label: "جديد ح18", ep: 18 });
    assert.equal(await w.label(HOME), "جديد ح18");
  });
});

const LEDGER_KEY = "https://w.dev/__episode-ledger-v1", HOUR = 3600000;
const publish18 = (w, slot) => w.publish(slot, "gen" + w.now, { label: "جديد ح18", ep: 18 });

test("a discovery confirmed again after two hours lasts three hours from that confirmation", async () => {
  await withSeries(async (w) => {
    publish18(w, "a");
    w.air(1, [20]);
    await w.get(search("abc"));
    w.advance(2 * HOUR);
    publish18(w, "b");
    await w.get(search("abc"));
    w.advance(2 * HOUR);
    publish18(w, "a");
    assert.equal(await w.label(HOME), "اليوم ح20");
    w.advance(HOUR + 1000);
    publish18(w, "b");
    assert.equal(await w.label(HOME), "جديد ح18");
  });
});

test("a number the source has corrected is not kept alive by the ledger itself", async () => {
  await withSeries(async (w) => {
    publish18(w, "a");
    w.air(1, [20]);
    await w.get(search("abc"));
    w.air(1, [18], riyadhDay(w.now - DAY));
    w.advance(2 * HOUR);
    publish18(w, "b");
    await w.get(search("abc"));
    await w.get(META);
    w.advance(HOUR + 1000);
    publish18(w, "a");
    assert.equal(await w.label(HOME), "جديد ح18");
  });
});

test("confirming within the first hour writes nothing", async () => {
  await withSeries(async (w) => {
    publish18(w, "a");
    w.air(1, [20]);
    await w.get(search("abc"));
    const stored = w.store.get(LEDGER_KEY);
    w.advance(HOUR / 2);
    await w.get(search("other"));
    await w.get(META);
    assert.equal(w.store.get(LEDGER_KEY), stored);
  });
});

test("incomplete season data and early-release badges never touch home", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "جديد ح18", ep: 18 });
    w.air(1, [20]);
    w.seasonDown = true;
    await w.get(search("abc"));
    await w.get(META);
    assert.equal(await w.label(HOME), "جديد ح18");
  });
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "مبكرة ح19", ep: 19, color: "f43f5e" });
    w.air(1, [20]);
    await w.get(search("abc"));
    assert.equal(await w.label(HOME), "مبكرة ح19");
  });
});

test("home asks the app to keep the first page five minutes at most", async () => {
  await withSeries(async (w) => {
    w.publish("a", "genA", { label: "مستمر", ep: 18, color: "ad1681" });
    w.air(1, [18], riyadhDay(w.now - DAY));
    assert.ok((await w.get(HOME)).body.cacheMaxAge <= 300);
  });
});
