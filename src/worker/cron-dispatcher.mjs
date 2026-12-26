import { LOCK_NAMESPACE } from "../shared/constants.mjs";
import { computeNextHalfHourIso } from "../shared/cron-guard.mjs";

export const DEFAULT_GH_REPO = "Salemb1984/nuvio-scanner";
export const DEFAULT_GH_WORKFLOW = "scanner.yml";
export const DEFAULT_GH_REF = "main";
export const CRON_STATE_KV_KEY = `${LOCK_NAMESPACE}:worker:cron_state`;

export async function dispatchScannerWorkflow(env = {}, {
  fetchImpl = fetch,
  timeoutMs = 8000
} = {}) {
  const token = typeof env?.GH_DISPATCH_TOKEN === "string" ? env.GH_DISPATCH_TOKEN.trim() : "";
  if (!token) return { ok: false, skipped: true, reason: "missing_token" };

  const repo = (typeof env?.GH_REPO === "string" && env.GH_REPO.trim()) ? env.GH_REPO.trim() : DEFAULT_GH_REPO;
  const workflow = (typeof env?.GH_WORKFLOW_FILE === "string" && env.GH_WORKFLOW_FILE.trim()) ? env.GH_WORKFLOW_FILE.trim() : DEFAULT_GH_WORKFLOW;
  const ref = (typeof env?.GH_WORKFLOW_REF === "string" && env.GH_WORKFLOW_REF.trim()) ? env.GH_WORKFLOW_REF.trim() : DEFAULT_GH_REF;
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "Accept": "application/vnd.github+json",
        "Authorization": `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "nuvio-worker-cron",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ ref })
    });
    if (res?.status === 204 || res?.ok) return { ok: true, status: res.status };
    const errText = typeof res?.text === "function" ? (await res.text()).slice(0, 200) : "";
    return { ok: false, status: res?.status || 0, reason: errText || "github_api_error" };
  } catch (err) {
    return { ok: false, status: 0, reason: String(err?.message || err || "fetch_failed") };
  }
}

export async function recordCronDispatchState(env, event, result, nowIso = new Date().toISOString()) {
  if (!env?.EARLY_KV || typeof env.EARLY_KV.get !== "function" || typeof env.EARLY_KV.put !== "function") {
    return null;
  }
  let prev = null;
  try { prev = await env.EARLY_KV.get(CRON_STATE_KV_KEY, { type: "json" }); } catch {}

  const nextState = {
    cron: event?.cron || "*/30 * * * *",
    lastAttemptAt: nowIso,
    lastAcceptedAt: result?.ok ? nowIso : (prev?.lastAcceptedAt || null),
    lastStatus: result?.ok ? "accepted" : (result?.skipped ? "skipped" : "failed"),
    lastHttpStatus: result?.status ?? null,
    lastError: result?.ok ? null : (result?.reason || "unknown_error"),
    consecutiveFailures: result?.ok ? 0 : (Number(prev?.consecutiveFailures || 0) + 1)
  };
  try {
    await env.EARLY_KV.put(CRON_STATE_KV_KEY, JSON.stringify(nextState), { expirationTtl: 7 * 86400 });
  } catch {}
  return nextState;
}

export function buildCronStatusReport(cronState, scannerHeartbeat, env = {}, nowMs = Date.now()) {
  const tokenConfigured = Boolean(typeof env?.GH_DISPATCH_TOKEN === "string" && env.GH_DISPATCH_TOKEN.trim());
  return {
    primaryTrigger: "Cloudflare Worker Cron (*/30 * * * *)",
    backupTrigger: "GitHub Actions Schedule (17,47 * * * *, skips if heartbeat < 40m)",
    tokenConfigured,
    lastCloudflareAttemptAt: cronState?.lastAttemptAt || null,
    lastGithubAcceptedAt: cronState?.lastAcceptedAt || null,
    lastDispatchStatus: cronState?.lastStatus || (tokenConfigured ? "pending_first_run" : "missing_token"),
    lastDispatchError: cronState?.lastError || null,
    consecutiveDispatchFailures: Number(cronState?.consecutiveFailures || 0),
    lastHealthyScanAt: scannerHeartbeat?.healthy === false ? null : (scannerHeartbeat?.finishedAt || scannerHeartbeat?.ranAt || null),
    lastScanDurationSec: scannerHeartbeat?.durationSec ?? null,
    nextExpectedRunAt: computeNextHalfHourIso(nowMs)
  };
}

export async function handleScheduledCron(event, env, options = {}) {
  const result = await dispatchScannerWorkflow(env, options);
  if (result.skipped) console.warn("[CRON] Skipped scanner dispatch: GH_DISPATCH_TOKEN missing.");
  else if (!result.ok) console.error(`[CRON] Scanner dispatch failed (status=${result.status}): ${result.reason}`);
  else console.log(`[CRON] Scanner dispatch triggered (cron=${event?.cron || "manual"}, status=${result.status})`);
  await recordCronDispatchState(env, event, result);
  return result;
}
