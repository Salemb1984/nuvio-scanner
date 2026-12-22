export const DEFAULT_GH_REPO = "Salemb1984/nuvio-scanner";
export const DEFAULT_GH_WORKFLOW = "scanner.yml";
export const DEFAULT_GH_REF = "main";

export async function dispatchScannerWorkflow(env = {}, {
  fetchImpl = fetch,
  timeoutMs = 8000
} = {}) {
  const token = typeof env?.GH_DISPATCH_TOKEN === "string"
    ? env.GH_DISPATCH_TOKEN.trim()
    : "";
  if (!token) {
    return { ok: false, skipped: true, reason: "missing_token" };
  }

  const repo = (typeof env?.GH_REPO === "string" && env.GH_REPO.trim())
    ? env.GH_REPO.trim()
    : DEFAULT_GH_REPO;
  const workflow = (typeof env?.GH_WORKFLOW_FILE === "string" && env.GH_WORKFLOW_FILE.trim())
    ? env.GH_WORKFLOW_FILE.trim()
    : DEFAULT_GH_WORKFLOW;
  const ref = (typeof env?.GH_WORKFLOW_REF === "string" && env.GH_WORKFLOW_REF.trim())
    ? env.GH_WORKFLOW_REF.trim()
    : DEFAULT_GH_REF;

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

    if (res?.status === 204 || res?.ok) {
      return { ok: true, status: res.status };
    }
    const errText = typeof res?.text === "function" ? (await res.text()).slice(0, 200) : "";
    return { ok: false, status: res?.status || 0, reason: errText || "github_api_error" };
  } catch (err) {
    return { ok: false, status: 0, reason: String(err?.message || err || "fetch_failed") };
  }
}

export async function handleScheduledCron(event, env, options = {}) {
  const result = await dispatchScannerWorkflow(env, options);
  if (result.skipped) {
    console.warn("[CRON] Skipped scanner dispatch: GH_DISPATCH_TOKEN secret is not configured in Cloudflare.");
  } else if (!result.ok) {
    console.error(`[CRON] Scanner dispatch failed (status=${result.status}): ${result.reason}`);
  } else {
    console.log(`[CRON] Scanner dispatch triggered successfully (cron=${event?.cron || "manual"}, status=${result.status})`);
  }
  return result;
}
