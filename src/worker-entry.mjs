// The entry point on Cloudflare. Node cannot import a .wasm file this way, so the tests import
// worker.js and load src/poster.wasm themselves.
import worker from "../worker.js";
import posterWasm from "./poster.wasm";
import { setPosterWasm } from "./poster-engine.mjs";

setPosterWasm(posterWasm);

export default worker;
