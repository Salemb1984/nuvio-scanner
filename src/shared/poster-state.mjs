import { LOCK_NAMESPACE } from "./constants.mjs";

export const POSTER_STATE_KV_KEY = `${LOCK_NAMESPACE}:poster_state:v1`;
export const POSTER_STATE_SCHEMA_VERSION = 1;
export const POSTER_STATE_TTL_SEC = 14 * 86400;
export const POSTER_STATE_MAX_AGE_MS = 48 * 3600 * 1000;
export const DEFAULT_PRESERVE_REGRESSION_MS = 14 * 86400 * 1000;
export const DEFAULT_PRESERVE_ERROR_MS = 7 * 86400 * 1000;
export const POSTER_STATE_PRUNE_MS = 30 * 86400 * 1000;

function fnv1aHex(input) {
  let h = 0x811c9dc5;
  const str = String(input || "");
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function computePosterFingerprint(meta = {}) {
  if (typeof meta === "string" && /^[a-f0-9]{6,12}$/i.test(meta.trim())) {
    return meta.trim().toLowerCase().slice(0, 8);
  }
  const m = meta && typeof meta === "object" ? meta : {};
  if (typeof m.stateHash === "string" && /^[a-f0-9]{6,12}$/i.test(m.stateHash.trim())) {
    return m.stateHash.trim().toLowerCase().slice(0, 8);
  }
  const canonical = [
    m.tmdbId ?? m.id ?? "",
    m.file ?? "",
    m.season ?? "",
    m.rangeStart ?? m.epStart ?? "",
    m.rangeEnd ?? m.epEnd ?? "",
    m.lastVerifiedEp ?? "",
    m.airDate ?? "",
    m.label ?? "",
    String(m.color || "").replace("#", "").toLowerCase(),
    m.secondary ?? m.secondaryLabel ?? "",
    m.renderVersion ?? ""
  ].join("|");
  return fnv1aHex(canonical).slice(0, 8);
}

export function validateEpisodeBatchRange(batchInfo, anchorEpNum = null, { allowExceedAnchor = false } = {}) {
  const anchor = Number.isInteger(Number(anchorEpNum)) && Number(anchorEpNum) > 0
    ? Number(anchorEpNum)
    : null;

  const rawList = Array.isArray(batchInfo?.sameDayEps) ? batchInfo.sameDayEps : [];
  const eps = [...new Set(rawList.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
    .sort((a, b) => a - b);

  if (eps.length === 0) {
    return { valid: false, reason: "empty_batch", rawEps: [], minEp: anchor, maxEp: anchor, isRange: false };
  }

  for (let i = 1; i < eps.length; i++) {
    if (eps[i] !== eps[i - 1] + 1) {
      return {
        valid: false,
        reason: "non_sequential_range",
        rawEps: eps,
        minEp: anchor ?? eps[eps.length - 1],
        maxEp: anchor ?? eps[eps.length - 1],
        isRange: false
      };
    }
  }

  const minEp = eps[0];
  const maxEp = eps[eps.length - 1];

  if (anchor !== null) {
    if (!allowExceedAnchor && maxEp > anchor) {
      return { valid: false, reason: "exceeds_confirmed_anchor", rawEps: eps, minEp: anchor, maxEp: anchor, isRange: false };
    }
    if (!eps.includes(anchor)) {
      return { valid: false, reason: "anchor_not_in_batch", rawEps: eps, minEp: anchor, maxEp: anchor, isRange: false };
    }
  }

  return { valid: true, reason: "ok", rawEps: eps, minEp, maxEp, isRange: eps.length >= 2 };
}

export function buildValidatedSeriesBadge({
  prefix,
  batchInfo = null,
  anchorEpNum = null,
  allowExceedAnchor = false,
  color = "ea580c",
  isDynamic = true,
  fullSeasonLabel = null,
  season = null,
  airDate = null
} = {}) {
  const check = validateEpisodeBatchRange(batchInfo, anchorEpNum, { allowExceedAnchor });
  const fallbackEp = Number.isInteger(Number(anchorEpNum)) && Number(anchorEpNum) > 0
    ? Number(anchorEpNum)
    : (check.maxEp || 1);

  if (batchInfo?.isFullSeasonSingleDrop && fullSeasonLabel && check.valid) {
    return {
      label: fullSeasonLabel,
      color,
      isDynamic,
      season,
      airDate,
      rangeStart: check.minEp,
      rangeEnd: check.maxEp,
      lastVerifiedEp: check.maxEp,
      batchDecision: "full_season",
      batchCheck: check
    };
  }

  if (check.valid && check.isRange) {
    return {
      label: `${prefix} ح${check.minEp}-${check.maxEp}`,
      color,
      isDynamic,
      season,
      airDate,
      rangeStart: check.minEp,
      rangeEnd: check.maxEp,
      lastVerifiedEp: check.maxEp,
      batchDecision: "accepted_range",
      batchCheck: check
    };
  }

  const singleEp = check.valid ? check.maxEp : fallbackEp;
  return {
    label: `${prefix} ح${singleEp}`,
    color,
    isDynamic,
    season,
    airDate,
    rangeStart: singleEp,
    rangeEnd: singleEp,
    lastVerifiedEp: singleEp,
    batchDecision: check.valid ? "single_episode" : `fallback_${check.reason}`,
    batchCheck: check
  };
}

export function extractEpisodeMetaFromLabel(label) {
  if (typeof label !== "string" || !label.trim()) {
    return { kind: "none", rangeStart: null, rangeEnd: null, lastVerifiedEp: null };
  }
  const s = label.trim();
  const rangeMatch = s.match(/ح\s*(\d+)\s*[-–]\s*(\d+)/);
  const singleMatch = !rangeMatch ? s.match(/ح\s*(\d+)/) : null;

  let kind = "other";
  if (s.startsWith("اليوم")) kind = "today";
  else if (s.startsWith("جديد")) kind = "new";
  else if (s.includes("تسريب") || s.includes("مبكر")) kind = "early";
  else if (s.includes("موسم")) kind = "season";
  else if (s === "منتهي") kind = "ended";
  else if (s === "مستمر") kind = "ongoing";
  else if (s.startsWith("قريب") || s.startsWith("قادم")) kind = "upcoming";

  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    return { kind, rangeStart: Math.min(a, b), rangeEnd: Math.max(a, b), lastVerifiedEp: Math.max(a, b) };
  }
  if (singleMatch) {
    const n = Number(singleMatch[1]);
    return { kind, rangeStart: n, rangeEnd: n, lastVerifiedEp: n };
  }
  return { kind, rangeStart: null, rangeEnd: null, lastVerifiedEp: null };
}

function normalizeEntry(raw, nowIso) {
  if (!raw || typeof raw !== "object" || !raw.label) return null;
  const parsed = extractEpisodeMetaFromLabel(raw.label);
  const season = Number.isInteger(Number(raw.season)) && Number(raw.season) > 0 ? Number(raw.season) : null;
  const lastVerifiedEp = Number.isInteger(Number(raw.lastVerifiedEp)) && Number(raw.lastVerifiedEp) > 0
    ? Number(raw.lastVerifiedEp)
    : parsed.lastVerifiedEp;
  const rangeStart = Number.isInteger(Number(raw.rangeStart)) && Number(raw.rangeStart) > 0
    ? Number(raw.rangeStart)
    : (parsed.rangeStart ?? lastVerifiedEp);
  const rangeEnd = Number.isInteger(Number(raw.rangeEnd)) && Number(raw.rangeEnd) > 0
    ? Number(raw.rangeEnd)
    : (parsed.rangeEnd ?? lastVerifiedEp);
  const color = String(raw.color || raw.pillColor || "059669").replace("#", "").toLowerCase();
  const entry = {
    tmdbId: Number(raw.tmdbId) || raw.tmdbId || null,
    season,
    lastVerifiedEp,
    rangeStart,
    rangeEnd,
    airDate: raw.airDate || null,
    label: String(raw.label),
    color,
    secondaryLabel: raw.secondaryLabel || null,
    isDynamic: Boolean(raw.isDynamic),
    updatedAt: raw.updatedAt || nowIso
  };
  entry.stateHash = computePosterFingerprint(entry);
  return entry;
}

export function reconcileSeriesPosterState(
  prevEntry,
  candidateRaw,
  {
    nowMs = Date.now(),
    maxPreserveAgeMs = DEFAULT_PRESERVE_REGRESSION_MS,
    maxErrorPreserveMs = DEFAULT_PRESERVE_ERROR_MS
  } = {}
) {
  const nowIso = new Date(nowMs).toISOString();
  const prev = prevEntry && typeof prevEntry === "object" && prevEntry.label ? prevEntry : null;
  const prevTs = prev?.updatedAt ? Date.parse(prev.updatedAt) : NaN;
  const prevAgeMs = Number.isFinite(prevTs) ? Math.max(0, nowMs - prevTs) : Infinity;

  const cand = normalizeEntry(candidateRaw, nowIso);
  if (!cand) {
    if (prev && prevAgeMs <= maxErrorPreserveMs) {
      return { changed: false, decision: "preserved_on_source_error", entry: { ...prev, decision: "preserved_on_source_error" } };
    }
    return null;
  }

  if (!prev) {
    return {
      changed: true,
      decision: "initial_accepted",
      entry: { ...cand, prevLabel: null, decision: "initial_accepted", rejectedCandidateLabel: null }
    };
  }

  const candMeta = extractEpisodeMetaFromLabel(cand.label);
  const prevMeta = extractEpisodeMetaFromLabel(prev.label);
  const isEpisodeBadge = (k) => k === "today" || k === "new";
  const isTerminalTransition = candMeta.kind === "ended" || candMeta.kind === "season" || candMeta.kind === "upcoming";

  if (!isTerminalTransition && prevAgeMs <= maxPreserveAgeMs) {
    if (prev.season && cand.season && cand.season < prev.season) {
      return {
        changed: false,
        decision: "preserved_season_regression",
        entry: { ...prev, decision: "preserved_season_regression", rejectedCandidateLabel: cand.label }
      };
    }

    const sameSeason = !prev.season || !cand.season || prev.season === cand.season;
    if (
      sameSeason &&
      isEpisodeBadge(prevMeta.kind) &&
      isEpisodeBadge(candMeta.kind) &&
      prev.lastVerifiedEp &&
      cand.lastVerifiedEp &&
      cand.lastVerifiedEp < prev.lastVerifiedEp
    ) {
      return {
        changed: prev.rejectedCandidateLabel !== cand.label || prev.decision !== "preserved_against_regression",
        decision: "preserved_against_regression",
        entry: { ...prev, decision: "preserved_against_regression", rejectedCandidateLabel: cand.label }
      };
    }
  }

  const seasonReset = Boolean(prev.season && cand.season && cand.season > prev.season);
  const labelChanged = prev.label !== cand.label || prev.color !== cand.color || (prev.secondaryLabel || null) !== cand.secondaryLabel;
  const decision = seasonReset
    ? "season_reset"
    : (isTerminalTransition && prev.label !== cand.label ? "status_transition" : (labelChanged ? "updated" : "unchanged"));

  const finalEntry = {
    ...cand,
    prevLabel: labelChanged ? prev.label : (prev.prevLabel || null),
    decision,
    rejectedCandidateLabel: null,
    updatedAt: labelChanged ? nowIso : (prev.updatedAt || nowIso)
  };
  finalEntry.stateHash = computePosterFingerprint(finalEntry);

  return {
    changed: labelChanged || prev.stateHash !== finalEntry.stateHash || prev.decision !== decision,
    decision,
    entry: finalEntry
  };
}

export function applyUnifiedPosterStateToLive(liveStatus, centralEntry, details = null, { nowMs = Date.now() } = {}) {
  const central = centralEntry && typeof centralEntry === "object" && centralEntry.label ? centralEntry : null;

  if (!liveStatus || !liveStatus.label) {
    if (!central) return liveStatus;
    const ts = central.updatedAt ? Date.parse(central.updatedAt) : NaN;
    const fresh = Number.isFinite(ts) && (nowMs - ts) <= 24 * 3600 * 1000;
    if (fresh && central.color !== "f43f5e") {
      return {
        label: central.label,
        pillColor: central.color,
        textColor: central.color,
        secondaryLabel: central.secondaryLabel || undefined,
        isDynamicEarly: Boolean(central.isDynamic),
        season: central.season,
        airDate: central.airDate,
        lastVerifiedEp: central.lastVerifiedEp,
        rangeStart: central.rangeStart,
        rangeEnd: central.rangeEnd,
        stateHash: central.stateHash,
        unifiedDecision: "adopted_central_fallback"
      };
    }
    return liveStatus;
  }

  const liveColor = String(liveStatus.pillColor || liveStatus.textColor || "059669").replace("#", "").toLowerCase();
  const liveMeta = extractEpisodeMetaFromLabel(liveStatus.label);
  const liveEp = liveStatus.lastVerifiedEp ?? liveMeta.lastVerifiedEp;
  const liveSeason = liveStatus.season ?? (Number(details?.last_episode_to_air?.season_number || 0) || null);

  if (central) {
    const centralMeta = extractEpisodeMetaFromLabel(central.label);
    const sameSeason = !central.season || !liveSeason || central.season === liveSeason;
    const bothEpisode = (liveMeta.kind === "today" || liveMeta.kind === "new") && (centralMeta.kind === "today" || centralMeta.kind === "new");
    const ts = central.updatedAt ? Date.parse(central.updatedAt) : NaN;
    const fresh = Number.isFinite(ts) && (nowMs - ts) <= DEFAULT_PRESERVE_REGRESSION_MS;

    if (fresh && sameSeason && bothEpisode && central.lastVerifiedEp && liveEp && liveEp < central.lastVerifiedEp) {
      return {
        ...liveStatus,
        label: central.label,
        pillColor: central.color,
        textColor: central.color,
        secondaryLabel: central.secondaryLabel || liveStatus.secondaryLabel,
        season: central.season,
        airDate: central.airDate || liveStatus.airDate,
        lastVerifiedEp: central.lastVerifiedEp,
        rangeStart: central.rangeStart,
        rangeEnd: central.rangeEnd,
        stateHash: central.stateHash,
        unifiedDecision: "preserved_central_against_live_regression",
        rejectedLiveLabel: liveStatus.label
      };
    }

    if (liveStatus.label === central.label && liveColor === central.color) {
      return { ...liveStatus, stateHash: central.stateHash, unifiedDecision: "synced_with_central" };
    }
  }

  const computedHash = computePosterFingerprint({
    tmdbId: details?.id || null,
    season: liveSeason,
    lastVerifiedEp: liveEp,
    rangeStart: liveStatus.rangeStart ?? liveMeta.rangeStart,
    rangeEnd: liveStatus.rangeEnd ?? liveMeta.rangeEnd,
    airDate: liveStatus.airDate || details?.last_episode_to_air?.air_date || null,
    label: liveStatus.label,
    color: liveColor,
    secondaryLabel: liveStatus.secondaryLabel || null
  });

  return {
    ...liveStatus,
    stateHash: computedHash,
    unifiedDecision: central ? "live_newer_than_central" : "live_only"
  };
}

export function validatePosterStateBundle(doc, nowMs = Date.now()) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
  if (doc.schema !== POSTER_STATE_SCHEMA_VERSION) return false;
  if (!doc.entries || typeof doc.entries !== "object" || Array.isArray(doc.entries)) return false;
  if (typeof doc.updatedAt !== "string") return false;
  const ts = Date.parse(doc.updatedAt);
  if (!Number.isFinite(ts) || (nowMs - ts) > POSTER_STATE_MAX_AGE_MS || (ts - nowMs) > 300000) return false;
  return true;
}

export function prunePosterStateEntries(entries = {}, nowMs = Date.now(), maxAgeMs = POSTER_STATE_PRUNE_MS) {
  const out = {};
  for (const [k, v] of Object.entries(entries || {})) {
    if (!v || typeof v !== "object" || !v.label) continue;
    const ts = v.updatedAt ? Date.parse(v.updatedAt) : NaN;
    if (Number.isFinite(ts) && (nowMs - ts) > maxAgeMs) continue;
    out[k] = v;
  }
  return out;
}
