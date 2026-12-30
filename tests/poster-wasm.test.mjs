import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { KUFIMASKS, WORDS, kFlatten, kLabel, posterEngine, setPosterHooks, setPosterWasm } from "../src/poster-engine.mjs";
import { createWasmPainter } from "../src/poster-wasm.mjs";
import { makePoster } from "./helpers/make-poster.mjs";
import { SAMPLES } from "./helpers/poster-samples.mjs";
import { POSTER_JPEG } from "./helpers/poster-jpeg.mjs";

const read = (path) => fs.readFileSync(new URL(path, import.meta.url));
const MODULE = new WebAssembly.Module(read("../src/poster.wasm"));
const TEXTS = ["متوفر", "اليوم ح20", "جديد ح15-16", "نسخة مبكرة", "مستمر • قادم 31 ديسمبر", "الموسم كامل", "ح1 ".repeat(30)];

function draw(engine, bytes, text, color) {
  setPosterWasm(engine === "wasm" ? MODULE : null);
  assert.equal(posterEngine(), engine);
  try { return Buffer.from(kFlatten(bytes, kLabel(text), color)); } catch { return "refused"; }
  finally { setPosterWasm(null); }
}
function assertSame(bytes, text, color, name) {
  const [js, wasm] = ["js", "wasm"].map((engine) => draw(engine, bytes, text, color));
  assert.ok(js === wasm || (Buffer.isBuffer(js) && Buffer.isBuffer(wasm) && js.equals(wasm)), `${name}, ${text}`);
  return js !== "refused";
}

test("WebAssembly draws every form of poster byte for byte like JavaScript", () => {
  const posters = { ...SAMPLES, real: new Uint8Array(POSTER_JPEG) };
  for (const shape of [{}, { a: 1 }, { b: 2 }, { a: 1, b: 2 }, { w: 185, h: 278 }, { w: 300, h: 450 }]) posters[JSON.stringify(shape)] = makePoster(shape);
  let drawn = 0;
  for (const [name, bytes] of Object.entries(posters)) TEXTS.forEach((text, i) => {
    drawn += assertSame(bytes, text, ["059669", "0284c7", "f43f5e"][i % 3], name);
  });
  assert.equal(drawn, Object.keys(posters).length * TEXTS.length);
});

test("every word of the dictionary looks the same", () => {
  const poster = makePoster({ w: 185, h: 278 });
  for (const word of Object.keys(WORDS)) assert.ok(assertSame(poster, word, "ea580c", "word"));
});

test("damaged posters are refused alike, and the next poster is not affected", () => {
  const whole = [makePoster({ w: 185, h: 278 }), ...Object.values(SAMPLES)];
  let state = 9, refused = 0;
  const random = (n) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n; };
  setPosterHooks({ recordTelemetry() {} });
  const painter = createWasmPainter(MODULE, KUFIMASKS), label = kLabel("اليوم ح20");
  for (let i = 0; i < 300; i++) {
    const bytes = whole[i % whole.length].slice();
    for (let n = 1 + random(3); n > 0; n--) bytes[i % 2 ? random(bytes.length) : random(700)] = random(256);
    const js = draw("js", bytes, "اليوم ح20", "059669");
    let wasm;
    try { wasm = Buffer.from(painter.draw(bytes, label, "059669").data); } catch { wasm = "refused"; }
    assert.ok(js === wasm || (Buffer.isBuffer(js) && Buffer.isBuffer(wasm) && js.equals(wasm)), `case ${i}`);
    refused += js === "refused";
  }
  assert.ok(refused > 50 && refused < 290, `${refused} refused`);
});

test("without a usable module, JavaScript draws the posters", () => {
  const warnings = [];
  setPosterHooks({ warnOnce: (code) => warnings.push(code) });
  setPosterWasm({});
  assert.equal(posterEngine(), "js");
  assert.deepEqual(warnings, ["poster-wasm-unavailable"]);
  assert.ok(kFlatten(makePoster({}), kLabel("متوفر"), "059669").length > 1000);
});

test("poster.wasm was built from the sources beside it", () => {
  const sources = Buffer.concat([read("../src/poster-wasm/poster.c"), read("../src/poster-wasm/tables.h")]);
  const id = parseInt(createHash("sha256").update(sources).digest("hex").slice(0, 8), 16);
  assert.equal(createWasmPainter(MODULE, KUFIMASKS).sourceId, id, "run src/poster-wasm/build.sh");
});

test("Cloudflare starts from the entry that loads poster.wasm", () => {
  assert.match(read("../wrangler.toml").toString(), /^main = "src\/worker-entry\.mjs"$/m);
  const entry = read("../src/worker-entry.mjs").toString();
  for (const line of ['import worker from "../worker.js"', 'import posterWasm from "./poster.wasm"', "setPosterWasm(posterWasm)", "export default worker"]) assert.ok(entry.includes(line), line);
});
