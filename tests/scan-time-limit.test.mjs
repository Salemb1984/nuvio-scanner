import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { SCAN_BUDGET_MS } from "../src/shared/constants.mjs";
import { resolveScanBudgetMs } from "../scanner.mjs";

// GitHub kills the job at its limit, and publishing is the last step. On 2026-12-26 AIOStreams
// stopped answering, so three runs in a row were killed and nothing was published.
const runScanner = (scenario) => new Promise((resolve) => {
  execFile(process.execPath, ["--import", "./tests/helpers/scanner-mock.mjs", "scanner.mjs"], {
    env: { ...process.env, NODE_TEST_CONTEXT: "", GITHUB_EVENT_NAME: "", MOCK_SCENARIO: scenario, SCAN_BUDGET_MS: "3000", TMDB_API_KEY: "k", CF_ACCOUNT_ID: "a", CF_KV_NAMESPACE_ID: "n", CF_API_TOKEN: "t", AIOSTREAMS_URL: "https://aio.test" },
    maxBuffer: 1 << 26, timeout: 20000
  }, (err, stdout) => {
    const puts = [...stdout.matchAll(/^PUT (\S+) (.*)$/gm)].map((m) => ({ key: m[1], doc: JSON.parse(m[2]) }));
    resolve({ code: err ? err.code : 0, killed: Boolean(err?.killed), out: stdout, puts, last: (part) => puts.filter((p) => p.key.includes(part)).at(-1)?.doc });
  });
});
const PHASES = ["locks", "discovery", "movies", "series", "catalogs", "publish"];

test("a hanging AIOStreams cannot stop the catalogs from being published", async () => {
  const { code, killed, out, puts, last } = await runScanner("aio-hang");
  assert.equal(killed, false, "the scanner must finish on its own");

  assert.ok(last("prebuilt")?.catalogs["series:tv-trending"].length > 0);
  assert.ok(last("active_snapshot"), "the pointer moved to the new snapshot");
  assert.equal(code, 0, "a published run is not a failed run");

  const hb = last("heartbeat");
  assert.equal(hb.publishHealthy, true);
  assert.equal(hb.healthy, false, "a cut-short scan is not a healthy one");
  assert.ok(hb.scanCutShort > 0, "the skipped titles are counted");
  assert.ok(hb.seriesScanned > 0, "slow movies must not use up the time of the series");

  assert.deepEqual(Object.keys(hb.phaseSec), PHASES);
  assert.ok(hb.phaseSec.movies > 1 && hb.phaseSec.series > 1, "the slow phases stand out");
  assert.ok(Math.abs(hb.oldestDeferredAge - 5 * 3600) < 60, `an unanswered title stays overdue: ${hb.oldestDeferredAge}`);

  // The stored lock already has two misses: one more would delete it. No answer is not a miss.
  assert.match(out, /^AIO .*tt200001/m, "the locked movie was asked about");
  assert.doesNotMatch(out, /^DELETE /m);
  assert.equal(puts.some((p) => /:(movie|tv):\d/.test(p.key)), false);
});

test("a finished scan reports no overdue title, and the measurements cost no extra KV write", async () => {
  const run = await runScanner("due-title");
  const hb = run.last("heartbeat");
  assert.equal(hb.oldestDeferredAge, 0);
  assert.deepEqual(Object.keys(hb.phaseSec), PHASES);
  assert.equal(run.puts.filter((p) => p.key.includes("heartbeat")).length, 1);

  const rows = run.last("prebuilt").catalogs["movie:mov-trending"];
  const backdrops = Object.fromEntries(rows.map((row) => [row.id, row.backdropPath]));
  assert.equal(backdrops.tt100001, "/backdrop100001.jpg");
  assert.ok("tt100002" in backdrops && backdrops.tt100002 === undefined, "a title without a backdrop has no field");
  assert.equal(run.puts.length, hb.kvWrites + 1, "every write is a known one; the heartbeat cannot count itself");
});

test("the scan budget leaves room to publish before GitHub stops the job", () => {
  const minutes = Number(fs.readFileSync(".github/workflows/scanner.yml", "utf8").match(/timeout-minutes: (\d+)/)[1]);
  assert.ok(SCAN_BUDGET_MS <= (minutes - 5) * 60000);
});

test("an unusable SCAN_BUDGET_MS falls back to the default, and none can exceed it", () => {
  for (const bad of [undefined, "", "abc", "-5000", "0", "Infinity", "NaN"]) assert.equal(resolveScanBudgetMs(bad), SCAN_BUDGET_MS, String(bad));
  assert.equal(resolveScanBudgetMs("99999999"), SCAN_BUDGET_MS);
  assert.equal(resolveScanBudgetMs("3000"), 3000);
});
