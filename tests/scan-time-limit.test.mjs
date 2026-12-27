import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { SCAN_BUDGET_MS } from "../src/shared/constants.mjs";
import { resolveScanBudgetMs } from "../scanner.mjs";

// GitHub kills the job at its limit, and publishing is the last step. On 2026-12-26 AIOStreams
// stopped answering, so three runs in a row were killed and nothing was published.
test("a hanging AIOStreams cannot stop the catalogs from being published", async () => {
  const { code, killed, out } = await new Promise((resolve) => {
    execFile(process.execPath, ["--import", "./tests/helpers/scanner-mock.mjs", "scanner.mjs"], {
      env: { ...process.env, NODE_TEST_CONTEXT: "", GITHUB_EVENT_NAME: "", MOCK_SCENARIO: "aio-hang", SCAN_BUDGET_MS: "3000", TMDB_API_KEY: "k", CF_ACCOUNT_ID: "a", CF_KV_NAMESPACE_ID: "n", CF_API_TOKEN: "t", AIOSTREAMS_URL: "https://aio.test" },
      maxBuffer: 1 << 26, timeout: 20000
    }, (err, stdout) => resolve({ code: err ? err.code : 0, killed: Boolean(err?.killed), out: stdout }));
  });
  assert.equal(killed, false, "the scanner must finish on its own");
  const puts = [...out.matchAll(/^PUT (\S+) (.*)$/gm)].map((m) => ({ key: m[1], doc: JSON.parse(m[2]) }));
  const last = (part) => puts.filter((p) => p.key.includes(part)).at(-1)?.doc;

  assert.ok(last("prebuilt")?.catalogs["series:tv-trending"].length > 0);
  assert.ok(last("active_snapshot"), "the pointer moved to the new snapshot");
  assert.equal(code, 0, "a published run is not a failed run");

  const hb = last("heartbeat");
  assert.equal(hb.publishHealthy, true);
  assert.equal(hb.healthy, false, "a cut-short scan is not a healthy one");
  assert.ok(hb.scanCutShort > 0, "the skipped titles are counted");
  assert.ok(hb.seriesScanned > 0, "slow movies must not use up the time of the series");

  // The stored lock already has two misses: one more would delete it. No answer is not a miss.
  assert.match(out, /^AIO .*tt200001/m, "the locked movie was asked about");
  assert.doesNotMatch(out, /^DELETE /m);
  assert.equal(puts.some((p) => /:(movie|tv):\d/.test(p.key)), false);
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
