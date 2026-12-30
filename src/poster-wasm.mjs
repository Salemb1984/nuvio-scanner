// The JavaScript side of src/poster.wasm, which draws the badge on a JPEG poster. It gives the same
// bytes as kFlatten in poster-engine.mjs, for a fraction of the CPU time while a server instance is new.

const encoder = new TextEncoder();
const LABEL_HEAD_BYTES = 40, GLYPH_BYTES = 40; // the layout of `label` in poster-wasm/poster.c

// Two small patterns, progressive and baseline. Drawing them once while a server instance starts makes
// V8 compile the module there, instead of during the first requests, which have 10 ms of CPU time.
const WARM_UP_POSTERS = [
  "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"
];

// The poster cannot be redrawn. JavaScript would refuse it too.
export class PosterRefused extends Error {}

export function createWasmPainter(module, glyphMasks) {
  let wasm, memory;
  const start = () => {
    wasm = new WebAssembly.Instance(module, {}).exports;
    memory = wasm.memory.buffer;
  };

  function load(bytes, label, color) {
    new Uint8Array(memory, wasm.src_ptr(), bytes.length).set(bytes);
    const at = wasm.label_ptr(), text = new Uint8Array(memory, wasm.text_ptr(), wasm.text_size());
    new Float64Array(memory, at, 4).set([label.s, label.width, label.tx, label.ty]);
    new Int32Array(memory, at + 32, 2).set([parseInt(color, 16), label.items.length]);
    const saved = new Map();
    let used = 0;
    label.items.forEach(({ key, x, opacity }, i) => {
      const [width, top, height, mask] = glyphMasks[key], item = at + LABEL_HEAD_BYTES + i * GLYPH_BYTES;
      if (!saved.has(key)) {
        saved.set(key, used);
        used += encoder.encodeInto(mask, text.subarray(used)).written;
      }
      new Float64Array(memory, item, 2).set([x, opacity]);
      new Int32Array(memory, item + 16, 5).set([width, top, height, saved.get(key), mask.length]);
    });
  }

  // Runs without waiting for anything, so posters never share the memory.
  function draw(bytes, label, color) {
    if (bytes.length > wasm.src_size() || label.items.length > wasm.max_items()) throw new PosterRefused("Unsupported poster JPEG");
    // First only the rows under the badge, then in full, as in kFlatten.
    for (const rowsOnly of [1, 0]) {
      load(bytes, label, color);
      try {
        const size = wasm.draw(bytes.length, rowsOnly);
        return { data: new Uint8Array(memory, wasm.out_ptr(), size).slice(), isFull: Boolean(wasm.is_full()) };
      } catch (error) {
        if (!(error instanceof WebAssembly.RuntimeError)) throw error;
        start();
      }
    }
    throw new PosterRefused("Unsupported poster JPEG");
  }

  // Also shows that the module works here at all: an error means that it is not used.
  function warmUp(label, color) {
    for (const text of WARM_UP_POSTERS) draw(Uint8Array.from(atob(text), (char) => char.charCodeAt(0)), label, color);
  }

  start();
  return { draw, warmUp, sourceId: wasm.source_id() >>> 0 };
}
