import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { dispatchScannerWorkflow, handleScheduledCron } from "../src/worker/cron-dispatcher.mjs";

test("dispatchScannerWorkflow skips cleanly when GH_DISPATCH_TOKEN is missing", async () => {
  let called = false;
  const res = await dispatchScannerWorkflow({}, {
    fetchImpl: async () => {
      called = true;
      return { ok: true, status: 204 };
    }
  });
  assert.equal(called, false);
  assert.equal(res.ok, false);
  assert.equal(res.skipped, true);
  assert.equal(res.reason, "missing_token");
});

test("dispatchScannerWorkflow posts valid workflow_dispatch request to GitHub API", async () => {
  let capturedUrl = "";
  let capturedInit = null;
  const res = await handleScheduledCron(
    { cron: "*/30 * * * *" },
    { GH_DISPATCH_TOKEN: "github_pat_test_123" },
    {
      fetchImpl: async (url, init) => {
        capturedUrl = url;
        capturedInit = init;
        return { ok: true, status: 204 };
      }
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 204);
  assert.equal(
    capturedUrl,
    "https://api.github.com/repos/Salemb1984/nuvio-scanner/actions/workflows/scanner.yml/dispatches"
  );
  assert.equal(capturedInit.method, "POST");
  assert.equal(capturedInit.headers.Authorization, "Bearer github_pat_test_123");
  assert.equal(capturedInit.headers["X-GitHub-Api-Version"], "2022-11-28");
  assert.deepEqual(JSON.parse(capturedInit.body), { ref: "main" });
});

test("dispatchScannerWorkflow handles GitHub API errors gracefully without throwing", async () => {
  const res = await dispatchScannerWorkflow(
    { GH_DISPATCH_TOKEN: "expired_token" },
    {
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        text: async () => "Bad credentials"
      })
    }
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);
  assert.ok(res.reason.includes("Bad credentials"));
});

test("production wiring: wrangler.toml has 30-min cron trigger and worker.js exports scheduled()", () => {
  const toml = fs.readFileSync("wrangler.toml", "utf8");
  assert.ok(/\[triggers\]/.test(toml), "wrangler.toml must include [triggers]");
  assert.ok(/crons\s*=\s*\[\s*["']\*\/30 \* \* \* \*["']\s*\]/.test(toml), "wrangler.toml must configure */30 * * * * cron");

  const workerSrc = fs.readFileSync("worker.js", "utf8");
  assert.ok(workerSrc.includes("handleScheduledCron"), "worker.js must import/call handleScheduledCron");
  assert.ok(/async\s+scheduled\s*\(/.test(workerSrc), "worker.js must export async scheduled(event, env, ctx)");
});
