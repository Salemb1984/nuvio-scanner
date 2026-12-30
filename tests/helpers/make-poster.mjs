import { kWrite } from "../../src/poster-engine.mjs";

// A noisy poster, encoded with the standard tables TMDB uses.
export function makePoster({ w = 342, h = 513, a = 2, b = 1, seed = 1 }) {
  let state = seed;
  const random = (n) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n; };
  const nx = Math.ceil(w / (8 * a)), ny = Math.ceil(h / (8 * b));
  const parts = [[a, b], [1, 1], [1, 1]].map(([ca, cb]) => {
    const stride = nx * ca, blocks = stride * ny * cb, coef = new Int16Array(blocks * 64);
    for (let i = 0; i < blocks; i++) {
      coef[i * 64] = random(200) - 100;
      for (let n = random(12); n > 0; n--) coef[i * 64 + 1 + random(62)] = random(31) - 15;
    }
    return { a: ca, b: cb, q: new Uint8Array(64).fill(8), coef, stride, pred: 0 };
  });
  return kWrite({ w, h, nx, ny, parts });
}
