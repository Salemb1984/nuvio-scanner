import test from "node:test";
import assert from "node:assert/strict";
import { kFlatten, kLabel, kPaint, kRead, kWrite } from "../src/poster-engine.mjs";
import { makePoster } from "./helpers/make-poster.mjs";

// Drawing a JPEG badge used to decode and encode the whole poster, which cost most of the CPU time
// Cloudflare's free plan allows. Only the rows under the badge are redrawn now; the picture must
// stay exactly what the full redraw produced.
const LABEL = kLabel("جديد ح3-5"), COLOR = "ea580c";
const fullRedraw = (bytes) => { const frame = kRead(bytes); kPaint(frame, LABEL, COLOR); return kWrite(frame); };

test("redrawing only the badge rows gives byte for byte the same poster", () => {
  const shapes = [{}, { a: 1 }, { b: 2 }, { a: 1, b: 2 }, { w: 185, h: 278 }, { w: 300, h: 450 }, { h: 487 }];
  for (const shape of shapes) for (let seed = 1; seed <= 8; seed++) {
    const poster = makePoster({ ...shape, seed });
    assert.ok(Buffer.from(kFlatten(poster, LABEL, COLOR)).equals(Buffer.from(fullRedraw(poster))), JSON.stringify({ ...shape, seed }));
  }
});

test("only the rows under the badge are decoded", () => {
  const frame = kRead(makePoster({}), true);
  assert.ok(frame.rest, "the poster qualifies for copying");
  assert.ok(frame.rest.count < frame.nx * frame.ny * 0.2, `${frame.rest.count} of ${frame.nx * frame.ny} units`);
});

test("a poster with its own tables, and one damaged below the badge, are still handled in full", () => {
  const poster = makePoster({});
  // Swap the first table's last two symbols, which this poster never uses: it stays readable.
  const table = poster.findIndex((byte, i) => byte === 255 && poster[i + 1] === 196) + 4;
  const other = poster.slice();
  [other[table + 27], other[table + 28]] = [other[table + 28], other[table + 27]];
  assert.equal(kRead(other, true).rest, undefined);
  assert.ok(Buffer.from(kFlatten(other, LABEL, COLOR)).equals(Buffer.from(fullRedraw(poster))));

  const damaged = poster.slice();
  damaged[damaged.length - 5000] = 255;
  damaged[damaged.length - 4999] = 200;
  assert.throws(() => kFlatten(damaged, LABEL, COLOR));
});
