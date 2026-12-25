import test from "node:test";
import assert from "node:assert/strict";
import {
  WORDS,
  KUFIMASKS,
  kRoute,
  kLabel,
  kPack,
  kUnpack,
  kPhotoPath,
  kURL,
  kRead,
  kFlatten,
  badge
} from "../src/poster-engine.mjs";

test("WORDS and KUFIMASKS glyph dictionaries match identically", () => {
  const wKeys = Object.keys(WORDS).sort();
  const kKeys = Object.keys(KUFIMASKS).sort();
  assert.deepEqual(wKeys, kKeys);
});

test("kLabel & badge support every production Arabic badge format and reject unknown text", () => {
  const validLabels = [
    "متوفر",
    "جديد",
    "نسخة مبكرة",
    "سينما",
    "سينما • قادم 25 ديسمبر",
    "قريباً 3 أبريل 2027",
    "أوسكار",
    "جوائز كبرى",
    "كلاسيكي",
    "منتهي",
    "ملغى",
    "مستمر • قادم 5 يناير",
    "اليوم ح8",
    "اليوم ح1-3",
    "الموسم كامل",
    "الموسم كامل مبكراً",
    "حلقة 4 مبكرة",
    "حلقات 4-6 مبكرة",
    "ح2 و ح5 مبكرة",
    "3 حلقات مبكرة",
    "موسم جديد 2",
    "جديد ح6",
    "موسم 2 قريباً 14 فبراير"
  ];
  for (const lbl of validLabels) {
    assert.ok(kLabel(lbl), `kLabel failed for: ${lbl}`);
    assert.ok(badge(lbl, "059669"), `SVG badge failed for: ${lbl}`);
  }
  assert.equal(kLabel("Unsupported English Text"), null);
  assert.equal(badge("Unsupported", "059669"), null);
});

test("kRoute selects SVG for TV agents and JPEG for iPad/iOS/Browser", () => {
  const mkReq = (ua) => new Request("https://nuvio.example/catalog/movie/mov-popular.json", { headers: { "User-Agent": ua } });
  assert.equal(kRoute(new URL("https://nuvio.example/catalog/movie/mov-popular.json"), mkReq("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)"), {}).mode, "jpeg");
  assert.equal(kRoute(new URL("https://nuvio.example/catalog/movie/mov-popular.json"), mkReq("Nuvio_TV/1.0 Android TV"), {}).mode, "svg");
  assert.equal(kRoute(new URL("https://nuvio.example/ipad/catalog/movie/mov-popular.json"), mkReq("Android TV"), {}).mode, "jpeg");
  assert.equal(kRoute(new URL("https://nuvio.example/catalog/movie/mov-popular.json"), mkReq("iPad"), { POSTER_MODE: "plain" }).mode, "plain");
});

test("kPack / kUnpack roundtrip and kURL conversion for iPad JPEG URLs", () => {
  const path = kPhotoPath("poster12345.jpg", "059669", "متوفر", "342");
  const unpacked = kUnpack(path);
  assert.ok(unpacked);
  assert.equal(unpacked[1], "poster12345.jpg");
  assert.equal(unpacked[2], "059669");
  assert.equal(decodeURIComponent(unpacked[3]), "متوفر");
  assert.equal(unpacked[4], "342");

  const svgUrl = "https://nuvio.example/art3/poster12345.jpg/059669/" + encodeURIComponent("متوفر") + ".svg?r=9.4.16";
  const converted = kURL(svgUrl, "jpeg", "https://nuvio.example", {});
  assert.ok(converted.startsWith("https://nuvio.example/p11/342/059669/"));
  assert.ok(converted.endsWith("/poster12345.jpg?r=9.4.16"));
});

test("kRead / kFlatten cleanly reject truncated, non-JPEG, and malformed bytes", () => {
  const lbl = kLabel("متوفر");
  assert.throws(() => kRead(new Uint8Array([0, 1, 2, 3])));
  assert.throws(() => kFlatten(new Uint8Array([255, 216, 255, 217]), lbl, "059669"));
  // PNG signature should be rejected
  assert.throws(() => kRead(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])));
});
