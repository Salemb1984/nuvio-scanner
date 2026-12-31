import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  ADDON_VERSION,
  RENDER_VERSION,
  SCANNER_VERSION,
  STATIC_ADDON_ID,
  DATA_SOURCES_ATTRIBUTION
} from "../src/shared/constants.mjs";

test("production wiring: scanner.mjs uses lock controller, TVMaze IMDb rescue, and unified season matching", () => {
  const scannerSrc = fs.readFileSync("scanner.mjs", "utf8");
  assert.ok(scannerSrc.includes("createPriorSeasonPurgeController"), "scanner.mjs must import/call createPriorSeasonPurgeController");
  assert.ok(scannerSrc.includes("lockTransition.purgeIfImmediate()"), "scanner.mjs must invoke purgeIfImmediate()");
  assert.ok(scannerSrc.includes("lockTransition.finalizeAfterSeasonCheck("), "scanner.mjs must finalize prior-season purge safely");
  assert.equal(
    /for\s*\(\s*const\s+staleKey\s+of\s+priorSeasonKeys\s*\)/.test(scannerSrc),
    false,
    "scanner.mjs must not keep an unguarded direct priorSeasonKeys deletion loop"
  );
  assert.ok(scannerSrc.includes("getCachedTvMazeRescue("), "scanner.mjs must attempt TVMaze IMDb/data rescue before skipping missing-IMDb series");
  assert.ok(scannerSrc.includes("shouldScannerRescueSeasonWithTvMaze"), "scanner.mjs must use episode_count-aware TVMaze rescue check");
  assert.ok(scannerSrc.includes("mergeSeasonDataWithTvMaze"), "scanner.mjs must merge TVMaze seasonData with unified matching");
});

test("production wiring: worker.js uses Unified Episode Resolver and preserves STATIC_ADDON_ID", () => {
  const workerSrc = fs.readFileSync("worker.js", "utf8");
  assert.ok(workerSrc.includes("mergeTvMazeRescueVideos"), "worker.js must use mergeTvMazeRescueVideos");
  assert.ok(workerSrc.includes("findActiveSeasonNeedingSupplement"), "worker.js must supplement incomplete/stale active seasons");
  assert.ok(workerSrc.includes("isCinemetaVideoListComplete"), "worker.js must enforce Cinemeta completeness gate");
  assert.ok(typeof STATIC_ADDON_ID === "string" && STATIC_ADDON_ID.length > 0);
});

test("npm run check covers every module of src/", () => {
  const { check } = JSON.parse(fs.readFileSync("package.json", "utf8")).scripts;
  const modules = fs.readdirSync("src", { recursive: true }).filter((file) => file.endsWith(".mjs")).map((file) => "src/" + file.replaceAll("\\", "/"));
  assert.ok(modules.length > 20, "the modules are found");
  const checked = new Set(check.split("&&").map((step) => step.trim().replace(/^node --check /, "")));
  assert.deepEqual(modules.filter((file) => !checked.has(file)), []);
});

test("project housekeeping: versions synced to 9.5.10, npm run check covers shared modules, and TVMaze attribution is present", () => {
  assert.equal(ADDON_VERSION, "9.5.10");
  assert.equal(RENDER_VERSION, "9.5.10");
  assert.equal(SCANNER_VERSION, "9.5.10");
  assert.ok(DATA_SOURCES_ATTRIBUTION.some((s) => s.name === "TVMaze" && s.url.includes("tvmaze.com")));

  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  assert.equal(pkg.version, "9.5.10");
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
  const readmeText = fs.readFileSync("README.md", "utf8");
  assert.ok(workerHead.includes("9.5.10"), "worker.js header should reference 9.5.10");
  assert.ok(readmeText.split("\n").slice(0, 5).join("\n").includes("9.5.10"), "README.md header should reference 9.5.10");
  assert.ok(readmeText.includes("https://www.tvmaze.com"), "README.md must include TVMaze attribution URL");
  assert.ok(readmeText.includes("CC BY-SA"), "README.md must mention TVMaze CC BY-SA license");

  for (const wf of [".github/workflows/scanner.yml", ".github/workflows/aio-check.yml"]) {
    if (fs.existsSync(wf)) {
      const wfText = fs.readFileSync(wf, "utf8");
      assert.equal(/9\.4\.[0-9](?!\d)/.test(wfText), false, `${wf} contains stale version reference`);
    }
  }
});
