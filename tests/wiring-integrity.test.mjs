import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ADDON_VERSION, RENDER_VERSION, SCANNER_VERSION, STATIC_ADDON_ID } from "../src/shared/constants.mjs";

test("production wiring: scanner.mjs actively uses createPriorSeasonPurgeController with no direct priorSeasonKeys deletion loop", () => {
  const scannerSrc = fs.readFileSync("scanner.mjs", "utf8");
  assert.ok(scannerSrc.includes("createPriorSeasonPurgeController"), "scanner.mjs must import/call createPriorSeasonPurgeController");
  assert.ok(scannerSrc.includes("lockTransition.purgeIfImmediate()"), "scanner.mjs must invoke purgeIfImmediate()");
  assert.ok(scannerSrc.includes("lockTransition.finalizeAfterSeasonCheck("), "scanner.mjs must finalize prior-season purge safely");
  assert.equal(
    /for\s*\(\s*const\s+staleKey\s+of\s+priorSeasonKeys\s*\)/.test(scannerSrc),
    false,
    "scanner.mjs must not keep an unguarded direct priorSeasonKeys deletion loop"
  );
  assert.ok(scannerSrc.includes("getCachedTvMazeSeasonData"), "scanner.mjs should share TVMaze season rescue");
});

test("production wiring: worker.js uses Unified Episode Resolver and preserves STATIC_ADDON_ID", () => {
  const workerSrc = fs.readFileSync("worker.js", "utf8");
  assert.ok(workerSrc.includes("mergeTvMazeRescueVideos"), "worker.js must use mergeTvMazeRescueVideos");
  assert.ok(workerSrc.includes("isCinemetaVideoListComplete"), "worker.js must enforce Cinemeta completeness gate");
  assert.ok(typeof STATIC_ADDON_ID === "string" && STATIC_ADDON_ID.length > 0);
});

test("project housekeeping: versions are synced to 9.4.8 and npm run check covers all shared modules", () => {
  assert.equal(ADDON_VERSION, "9.4.8");
  assert.equal(RENDER_VERSION, "9.4.8");
  assert.equal(SCANNER_VERSION, "9.4.8");

  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  assert.equal(pkg.version, "9.4.8");
  for (const mod of [
    "src/shared/cinemeta-client.mjs",
    "src/shared/cinemeta-series.mjs",
    "src/shared/tvmaze-client.mjs",
    "src/shared/episode-resolver.mjs",
    "src/worker/cinemeta-videos.mjs"
  ]) {
    assert.ok(pkg.scripts.check.includes(mod), `package.json check script missing ${mod}`);
  }

  const workerHead = fs.readFileSync("worker.js", "utf8").split("\n").slice(0, 5).join("\n");
  const readmeHead = fs.readFileSync("README.md", "utf8").split("\n").slice(0, 5).join("\n");
  assert.ok(workerHead.includes("9.4.8"), "worker.js header should reference 9.4.8");
  assert.ok(readmeHead.includes("9.4.8"), "README.md header should reference 9.4.8");

  for (const wf of [".github/workflows/scanner.yml", ".github/workflows/aio-check.yml"]) {
    if (fs.existsSync(wf)) {
      const wfText = fs.readFileSync(wf, "utf8");
      assert.equal(wfText.includes("9.4.3"), false, `${wf} still contains stale 9.4.3 reference`);
    }
  }
});
