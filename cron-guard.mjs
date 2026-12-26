export const DEFAULT_BACKUP_FRESH_MS = 50 * 60 * 1000;

export function getHeartbeatTimestampMs(heartbeat) {
  if (!heartbeat || typeof heartbeat !== "object") return null;
  const raw = heartbeat.finishedAt || heartbeat.ranAt || heartbeat.startedAt || null;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function shouldSkipBackupScheduledRun(
  heartbeat,
  nowMs = Date.now(),
  { eventName = "schedule", maxFreshMs = DEFAULT_BACKUP_FRESH_MS, forceScan = false } = {}
) {
  if (forceScan) return { skip: false, reason: "force_scan_enabled", ageMinutes: null };
  if (eventName !== "schedule") return { skip: false, reason: `event_${eventName || "manual"}`, ageMinutes: null };
  if (!heartbeat || heartbeat.healthy === false) {
    return { skip: false, reason: "no_healthy_heartbeat", ageMinutes: null };
  }
  const hbMs = getHeartbeatTimestampMs(heartbeat);
  if (hbMs === null) return { skip: false, reason: "missing_heartbeat_timestamp", ageMinutes: null };

  const ageMs = nowMs - hbMs;
  if (ageMs < 0) return { skip: false, reason: "clock_skew_future_heartbeat", ageMinutes: 0 };
  const ageMinutes = Math.round(ageMs / 60000);
  if (ageMs < maxFreshMs) {
    return {
      skip: true,
      reason: `Healthy scan finished ${ageMinutes}m ago (< ${Math.round(maxFreshMs / 60000)}m threshold)`,
      ageMinutes
    };
  }
  return { skip: false, reason: `Heartbeat stale (${ageMinutes}m ago)`, ageMinutes };
}

export function computeNextHalfHourIso(nowMs = Date.now()) {
  const halfHourMs = 30 * 60 * 1000;
  return new Date(Math.floor(nowMs / halfHourMs) * halfHourMs + halfHourMs).toISOString();
}
