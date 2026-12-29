import test from "node:test";
import assert from "node:assert/strict";
import { HOME, search, withSeries } from "./helpers/series-world.mjs";

const URL_OF = "https://image.tmdb.org/t/p/w1280";

test("a list sends each title's background when built live, from saved titles and from the snapshot", async () => {
  await withSeries(async (w) => {
    w.air(1, [18, 19]);
    w.details = { backdrop_path: "/wide.jpg" };
    assert.equal((await w.get(search("test"))).item.background, URL_OF + "/wide.jpg");
    for (const key of [...w.store.keys()]) if (!key.includes("__list-items")) w.store.delete(key);
    w.calls.length = 0;
    assert.equal((await w.get(search("test"))).item.background, URL_OF + "/wide.jpg");
    assert.equal(w.calls.filter((url) => /\/tv\/\d+\?/.test(url)).length, 0, "the title came from the saved page");

    w.row = { backdropPath: "/published.jpg" };
    w.publish("a", "g1", { label: "جديد ح19", ep: 19 });
    assert.equal((await w.get(HOME)).item.background, URL_OF + "/published.jpg");
  });
});

test("a title without a background, or a snapshot row from an older version, has no such field", async () => {
  await withSeries(async (w) => {
    w.air(1, [18, 19]);
    const live = (await w.get(search("test"))).item;
    w.publish("a", "g1", { label: "جديد ح19", ep: 19 });
    const published = (await w.get(HOME)).item;
    for (const item of [live, published]) {
      assert.ok(item.poster);
      assert.ok(!("background" in item));
    }
  });
});
