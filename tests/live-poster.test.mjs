import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { withSeries, riyadhDay, DAY, ID, TT } from "./helpers/series-world.mjs";
import { POSTER_JPEG } from "./helpers/poster-jpeg.mjs";
import { artVersion, badge, kFlatten, kLabel } from "../src/poster-engine.mjs";
import { POSTER_ART_VERSION } from "../src/shared/constants.mjs";

const TV = { "User-Agent": "NuvioTV (Android TV)" }, PHONE = { "User-Agent": "Nuvio (iPhone; iOS 18)" };
const POSTER = `/poster?id=${TT}&type=series`;
const maxAge = (res) => Number(res.headers.get("Cache-Control").match(/max-age=(\d+)/)?.[1]);
const imageCalls = (w) => w.calls.filter((u) => u.includes("image.tmdb.org")).length;
const apiCalls = (w) => w.calls.filter((u) => u.includes("api.themoviedb.org")).length;

for (const [device, ua, type] of [["TV", TV, "image/svg+xml"], ["phone", PHONE, "image/jpeg"]]) {
  test(`/poster on the ${device} answers with a short-lived image that the app can refresh`, async () => {
    await withSeries(async (w) => {
      w.air(1, [18], riyadhDay(w.now - DAY));
      w.publish("a", "g1", { label: "جديد ح18", ep: 18 });
      const first = await w.image(POSTER, ua);
      assert.equal(first.status, 200);
      assert.ok(first.headers.get("Content-Type").startsWith(type));
      assert.ok(maxAge(first) <= 600, first.headers.get("Cache-Control"));
      assert.match(first.headers.get("Vary"), /User-Agent/);
      const etag = first.headers.get("ETag");
      assert.ok(etag);

      w.calls.length = 0;
      const same = await w.image(POSTER, { ...ua, "If-None-Match": etag });
      assert.equal(same.status, 304);
      assert.equal(same.headers.get("ETag"), etag);
      assert.ok(maxAge(same) <= 600);
      assert.equal(same.bytes.length, 0);
      const again = await w.image(POSTER, ua);
      assert.deepEqual(again.bytes, first.bytes);
      assert.equal(imageCalls(w), 0, "drawn once");

      w.publish("b", "g2", { label: "جديد ح19", ep: 19 });
      const newer = await w.image(POSTER, { ...ua, "If-None-Match": etag });
      assert.equal(newer.status, 200);
      assert.notEqual(newer.headers.get("ETag"), etag);
      assert.notDeepEqual(newer.bytes, first.bytes);
    });
  });
}

test("/poster shows the badge Home shows, without asking TMDB about a published title", async () => {
  await withSeries(async (w) => {
    w.air(1, [18], riyadhDay(w.now - DAY));
    w.publish("a", "g1", { label: "جديد ح18", ep: 18 });
    const home = await w.get("/catalog/series/tv-trending.json");
    w.calls.length = 0;
    const poster = await w.image(POSTER, PHONE);
    assert.equal(poster.headers.get("Content-Location"), home.item.poster);
    assert.equal(apiCalls(w), 0);
  });
});

test("a title without a badge is served by the worker, so its first badge is not delayed", async () => {
  await withSeries(async (w) => {
    w.publish("a", "g1", { label: "جديد ح18", ep: 18 });
    w.air(1, [18]);
    w.publish("b", "g2", { label: "", ep: 18, catalogs: ["tv-trending"] });
    const plain = await w.image(POSTER, TV);
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get("Content-Type"), "image/jpeg");
    assert.ok(maxAge(plain) <= 600);
    assert.ok(plain.headers.get("ETag"));
    assert.deepEqual(plain.bytes, POSTER_JPEG);
  });
});

test("catalog posters keep their long lifetime", async () => {
  await withSeries(async (w) => {
    w.publish("a", "g1", { label: "جديد ح18", ep: 18 });
    const { item } = await w.get("/catalog/series/tv-trending.json");
    const image = await w.image(new URL(item.poster).pathname + new URL(item.poster).search, PHONE);
    assert.equal(image.headers.get("Content-Type"), "image/jpeg");
    assert.equal(maxAge(image), 604800);
  });
});

test("a failed image falls back to TMDB and is not kept", async () => {
  await withSeries(async (w) => {
    w.publish("a", "g1", { label: "جديد ح18", ep: 18 });
    w.down = true;
    const res = await w.image(POSTER, TV);
    assert.equal(res.status, 302);
    assert.match(res.headers.get("Location"), /^https:\/\/image\.tmdb\.org\//);
    assert.match(res.headers.get("Cache-Control"), /no-store/);
  });
});

// Drawn posters survive releases, so a changed drawing must say so.
test("the version of a drawing is raised whenever the drawing changes", () => {
  const digest = (label) => createHash("sha256").update(badge(label, "ea580c")).update(kFlatten(new Uint8Array(POSTER_JPEG), kLabel(label), "ea580c")).digest("hex").slice(0, 16);
  const drawings = Object.fromEntries(["جديد ح35", "جديد ح3-5"].map((label) => [artVersion(label), digest(label)]));
  assert.deepEqual(drawings, { "2": "69e14ad62d9c45df", "2r": "16800043f3258e21" }, "raise the version in artVersion or POSTER_ART_VERSION, and update the digest");
});

test("only posters with a range of episodes have a drawing of their own", async () => {
  for (const label of ["جديد ح1-7", "اليوم ح1150-1160", "حلقات 4-6 مبكرة", encodeURIComponent("جديد ح1-7")]) assert.equal(artVersion(label), POSTER_ART_VERSION + "r", label);
  for (const label of ["جديد ح7", "ح2 و ح5 مبكرة", "موسم 2 قريباً 14 فبراير", "متوفر"]) assert.equal(artVersion(label), POSTER_ART_VERSION, label);
  for (const [label, version] of [["جديد ح5-6", "2r"], ["جديد ح6", "2"]]) for (const [agent, key] of [[TV, `art-${version}`], [PHONE, `art-${version}-w342`]]) {
    await withSeries(async (w) => {
      w.publish("a", "g1", { label, ep: 6 });
      assert.equal((await w.image(POSTER, agent)).status, 200);
      const keys = [...w.store.keys()].filter((address) => address.includes("?render=")).map((address) => address.split("?render=")[1]);
      assert.deepEqual(keys, [key], label);
    });
  }
});
