import { LOCK_NAMESPACE } from "./constants.mjs";
import { daysBetweenIsoDates } from "./cinemeta-client.mjs";

export const POSTER_STATE_KV_KEY = `${LOCK_NAMESPACE}:poster_state:v1`;
export const POSTER_HISTORY_KV_KEY = `${LOCK_NAMESPACE}:poster_history:v1`;
export const POSTER_STATE_SCHEMA_VERSION = 1;
export const POSTER_STATE_TTL_SEC = 14 * 86400;
export const POSTER_STATE_MAX_AGE_MS = 72 * 3600 * 1000;
export const POSTER_STATE_REFRESH_INTERVAL_MS = 12 * 3600 * 1000;
export const DEFAULT_PRESERVE_REGRESSION_MS = 14 * 86400 * 1000;
export const DEFAULT_PRESERVE_ERROR_MS = 48 * 3600 * 1000;
export const POSTER_STATE_PRUNE_MS = 30 * 86400 * 1000;
export const MAX_HISTORY_EVENTS_PER_SERIES = 5;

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

export function resolveTodayAnchorAndFloor(details, seasonData, activeSeason, todayStr) {
  const lastEp = details?.last_episode_to_air || null;
  const nextEp = details?.next_episode_to_air || null;

  let todayAnchorEp = null;
  if (nextEp && nextEp.air_date === todayStr && Number(nextEp.episode_number) > 0) {
    todayAnchorEp = Number(nextEp.episode_number);
  } else if (lastEp && lastEp.air_date === todayStr && Number(lastEp.episode_number) > 0) {
    todayAnchorEp = Number(lastEp.episode_number);
  }

  let priorAiredFloor = 0;
  if (
    lastEp && lastEp.air_date && lastEp.air_date < todayStr &&
    Number(lastEp.season_number) === Number(activeSeason) && Number(lastEp.episode_number) > 0
  ) {
    priorAiredFloor = Math.max(priorAiredFloor, Number(lastEp.episode_number));
  }
  if (Array.isArray(seasonData?.episodes)) {
    for (const ep of seasonData.episodes) {
      const epNum = Number(ep?.episode_number || 0);
      if (epNum > 0 && ep?.air_date && ep.air_date < todayStr && epNum > priorAiredFloor) {
        priorAiredFloor = epNum;
      }
    }
  }

  return { todayAnchorEp, minFloorEp: priorAiredFloor > 0 ? priorAiredFloor : null };
}

export function validateEpisodeBatchRange(
  batchInfo,
  anchorEpNum = null,
  { allowExceedAnchor = false, minFloorEp = null } = {}
) {
  const anchor = Number.isInteger(Number(anchorEpNum)) && Number(anchorEpNum) > 0 ? Number(anchorEpNum) : null;
  const floor = Number.isInteger(Number(minFloorEp)) && Number(minFloorEp) > 0 ? Number(minFloorEp) : null;

  const rawList = Array.isArray(batchInfo?.sameDayEps) ? batchInfo.sameDayEps : [];
  const eps = [...new Set(rawList.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
    .sort((a, b) => a - b);

  if (eps.length === 0) {
    return { valid: false, reason: "empty_batch", rawEps: [], minEp: anchor, maxEp: anchor, isRange: false };
  }

  for (let i = 1; i < eps.length; i++) {
    if (eps[i] !== eps[i - 1] + 1) {
      return { valid: false, reason: "non_sequential_range", rawEps: eps, minEp: anchor, maxEp: anchor, isRange: false };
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
  } else if (floor !== null && minEp <= floor) {
    return { valid: false, reason: "below_prior_aired_floor", rawEps: eps, minEp: null, maxEp: null, isRange: false };
  }

  return { valid: true, reason: "ok", rawEps: eps, minEp, maxEp, isRange: eps.length >= 2 };
}

export function buildValidatedSeriesBadge({
  prefix,
  batchInfo = null,
  anchorEpNum = null,
  minFloorEp = null,
  allowExceedAnchor = false,
  conflictFallbackLabel = null,
  color = "ea580c",
  isDynamic = true,
  fullSeasonLabel = null,
  season = null,
  airDate = null
} = {}) {
  const check = validateEpisodeBatchRange(batchInfo, anchorEpNum, { allowExceedAnchor, minFloorEp });
  const hasAnchor = Number.isInteger(Number(anchorEpNum)) && Number(anchorEpNum) > 0;
  const fallbackEp = hasAnchor ? Number(anchorEpNum) : (check.valid ? check.maxEp : null);

  if (batchInfo?.isFullSeasonSingleDrop && fullSeasonLabel && check.valid) {
    return {
      label: fullSeasonLabel, color, isDynamic, isFullSeason: true,
      season, airDate, rangeStart: check.minEp, rangeEnd: check.maxEp,
      lastVerifiedEp: check.maxEp, batchDecision: "full_season", batchCheck: check
    };
  }

  if (check.valid && check.isRange) {
    return {
      label: `${prefix} ح${check.minEp}-${check.maxEp}`, color, isDynamic, isFullSeason: false,
      season, airDate, rangeStart: check.minEp, rangeEnd: check.maxEp,
      lastVerifiedEp: check.maxEp, batchDecision: "accepted_range", batchCheck: check
    };
  }

  if (!check.valid && !hasAnchor && conflictFallbackLabel) {
    return {
      label: conflictFallbackLabel, color, isDynamic, isFullSeason: false,
      season, airDate, rangeStart: null, rangeEnd: null, lastVerifiedEp: null,
      batchDecision: `conflict_generic_${check.reason}`, batchCheck: check
    };
  }

  const singleEp = check.valid ? check.maxEp : (fallbackEp || 1);
  return {
    label: `${prefix} ح${singleEp}`, color, isDynamic, isFullSeason: false,
    season, airDate, rangeStart: singleEp, rangeEnd: singleEp, lastVerifiedEp: singleEp,
    batchDecision: check.valid ? "single_episode" : `fallback_${check.reason}`, batchCheck: check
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
    const a = Number(rangeMatch[1]), b = Number(rangeMatch[2]);
    return { kind, rangeStart: Math.min(a, b), rangeEnd: Math.max(a, b), lastVerifiedEp: Math.max(a, b) };
  }
  if (singleMatch) {
    const n = Number(singleMatch[1]);
    return { kind, rangeStart: n, rangeEnd: n, lastVerifiedEp: n };
  }
  return { kind, rangeStart: null, rangeEnd: null, lastVerifiedEp: null };
}

export function deriveTimeAwareEpisodePresentation(entry, todayStr, { newBadgeWindowDays = null } = {}) {
  if (!entry || typeof entry !== "object" || !entry.label) {
    return { expired: true, timeShifted: false, entry: null };
  }
  if (!todayStr || !entry.airDate) return { expired: false, timeShifted: false, entry };

  const meta = extractEpisodeMetaFromLabel(entry.label);
  const isTimeSensitiveEp = meta.kind === "today" || meta.kind === "new" || Boolean(entry.isFullSeason);
  if (!isTimeSensitiveEp) return { expired: false, timeShifted: false, entry };

  const diffDays = daysBetweenIsoDates(todayStr, entry.airDate);
  if (diffDays === null) return { expired: false, timeShifted: false, entry };

  const windowDays = Number.isInteger(newBadgeWindowDays) ? newBadgeWindowDays : (entry.isFullSeason ? 4 : 7);
  if (diffDays > windowDays) return { expired: true, timeShifted: true, entry: null };

  const start = entry.rangeStart ?? entry.lastVerifiedEp ?? meta.rangeStart;
  const end = entry.rangeEnd ?? entry.lastVerifiedEp ?? meta.rangeEnd;
  const epText = start && end ? (end > start ? `ح${start}-${end}` : `ح${end}`) : "";

  let nextLabel = entry.label;
  let nextColor = entry.color || "059669";

  if (diffDays === 0) {
    nextLabel = entry.isFullSeason ? "الموسم كامل" : (epText ? `اليوم ${epText}` : "اليوم");
    nextColor = "0284c7";
  } else if (diffDays >= 1) {
    if (entry.isFullSeason) {
      nextLabel = entry.season && entry.season > 1 ? `موسم ${entry.season} جديد` : "موسم 1 جديد";
      nextColor = "7c3aed";
    } else if (epText) {
      nextLabel = `جديد ${epText}`;
      nextColor = "ea580c";
    } else {
      return { expired: true, timeShifted: true, entry: null };
    }
  }

  const timeShifted = nextLabel !== entry.label || nextColor !== entry.color;
  if (!timeShifted) return { expired: false, timeShifted: false, entry };

  const updated = { ...entry, label: nextLabel, color: nextColor, stateHash: null };
  updated.stateHash = computePosterFingerprint(updated);
  return { expired: false, timeShifted: true, entry: updated };
}

function normalizeEntry(raw, nowIso) {
  if (!raw || typeof raw !== "object" || !raw.label) return null;
  const parsed = extractEpisodeMetaFromLabel(raw.label);
  const season = Number.isInteger(Number(raw.season)) && Number(raw.season) > 0 ? Number(raw.season) : null;
  const lastVerifiedEp = Number.isInteger(Number(raw.lastVerifiedEp)) && Number(raw.lastVerifiedEp) > 0
    ? Number(raw.lastVerifiedEp) : parsed.lastVerifiedEp;
  const rangeStart = Number.isInteger(Number(raw.rangeStart)) && Number(raw.rangeStart) > 0
    ? Number(raw.rangeStart) : (parsed.rangeStart ?? lastVerifiedEp);
  const rangeEnd = Number.isInteger(Number(raw.rangeEnd)) && Number(raw.rangeEnd) > 0
    ? Number(raw.rangeEnd) : (parsed.rangeEnd ?? lastVerifiedEp);
  const color = String(raw.color || raw.pillColor || "059669").replace("#", "").toLowerCase();
  const entry = {
    tmdbId: Number(raw.tmdbId) || raw.tmdbId || null,
    season, lastVerifiedEp, rangeStart, rangeEnd,
    airDate: raw.airDate || null,
    isFullSeason: Boolean(raw.isFullSeason || raw.label === "الموسم كامل"),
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
    todayStr = null,
    sourceState = "auto",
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
    const isError = sourceState === "error" || sourceState === "auto";
    if (isError && prev && prevAgeMs <= maxErrorPreserveMs) {
      const derived = deriveTimeAwareEpisodePresentation(prev, todayStr);
      if (derived.expired || !derived.entry) {
        return { changed: true, decision: "expired_naturally", entry: null, historyEvent: { at: nowIso, incoming: null, final: null, decision: "expired_naturally" } };
      }
      const nextEntry = { ...derived.entry, decision: "preserved_on_source_error" };
      const changed = derived.timeShifted || prev.decision !== "preserved_on_source_error";
      return {
        changed,
        decision: "preserved_on_source_error",
        entry: nextEntry,
        historyEvent: changed ? { at: nowIso, incoming: null, final: nextEntry.label, decision: "preserved_on_source_error" } : null
      };
    }
    if (prev && (sourceState === "ok" || sourceState === "expired")) {
      return { changed: true, decision: "expired_naturally", entry: null, historyEvent: { at: nowIso, incoming: null, final: null, decision: "expired_naturally" } };
    }
    return null;
  }

  if (!prev) {
    const entry = { ...cand, prevLabel: null, decision: "initial_accepted", rejectedCandidateLabel: null };
    return {
      changed: true,
      decision: "initial_accepted",
      entry,
      historyEvent: { at: nowIso, incoming: cand.label, final: entry.label, decision: "initial_accepted" }
    };
  }

  const candMeta = extractEpisodeMetaFromLabel(cand.label);
  const prevMeta = extractEpisodeMetaFromLabel(prev.label);
  const isEpisodeBadge = (k) => k === "today" || k === "new";
  const isTerminalTransition = candMeta.kind === "ended" || candMeta.kind === "season" || candMeta.kind === "upcoming";

  if (!isTerminalTransition && prevAgeMs <= maxPreserveAgeMs) {
    const seasonRegressed = Boolean(prev.season && cand.season && cand.season < prev.season);
    const sameSeason = !prev.season || !cand.season || prev.season === cand.season;
    const epRegressed = Boolean(
      sameSeason && isEpisodeBadge(prevMeta.kind) && isEpisodeBadge(candMeta.kind) &&
      prev.lastVerifiedEp && cand.lastVerifiedEp && cand.lastVerifiedEp < prev.lastVerifiedEp
    );

    if (seasonRegressed || epRegressed) {
      const decision = seasonRegressed ? "preserved_season_regression" : "preserved_against_regression";
      const derived = deriveTimeAwareEpisodePresentation(prev, todayStr);
      if (!derived.expired && derived.entry) {
        const preserved = {
          ...derived.entry,
          prevLabel: derived.timeShifted ? prev.label : (prev.prevLabel || null),
          decision,
          rejectedCandidateLabel: cand.label
        };
        const changed = derived.timeShifted || prev.rejectedCandidateLabel !== cand.label || prev.decision !== decision;
        return {
          changed,
          decision,
          entry: preserved,
          historyEvent: changed ? { at: nowIso, incoming: cand.label, final: preserved.label, decision } : null
        };
      }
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
    updatedAt: labelChanged ? nowIso : (prev.updatedAt || nowIso),
    stateHash: null
  };
  finalEntry.stateHash = computePosterFingerprint(finalEntry);

  const changed = labelChanged || prev.stateHash !== finalEntry.stateHash || prev.decision !== decision;
  return {
    changed,
    decision,
    entry: finalEntry,
    historyEvent: (decision !== "unchanged" && labelChanged)
      ? { at: nowIso, incoming: cand.label, final: finalEntry.label, decision }
      : null
  };
}

export function appendPosterHistoryEvent(historyMap = {}, tmdbId, event, maxEvents = MAX_HISTORY_EVENTS_PER_SERIES) {
  if (!event || !tmdbId) return false;
  const key = String(tmdbId);
  const list = Array.isArray(historyMap[key]) ? historyMap[key] : [];
  const last = list[list.length - 1];
  if (last && last.decision === event.decision && last.incoming === event.incoming && last.final === event.final) {
    return false;
  }
  historyMap[key] = [...list, event].slice(-maxEvents);
  return true;
}

export function applyUnifiedPosterStateToLive(
  liveStatus,
  centralEntry,
  details = null,
  { nowMs = Date.now(), todayStr = null, sourceFailed = false } = {}
) {
  const central = centralEntry && typeof centralEntry === "object" && centralEntry.label ? centralEntry : null;

  if (!liveStatus || !liveStatus.label) {
    if (!central || !sourceFailed) return liveStatus;
    const ts = central.updatedAt ? Date.parse(central.updatedAt) : NaN;
    const fresh = Number.isFinite(ts) && (nowMs - ts) <= DEFAULT_PRESERVE_ERROR_MS;
    if (fresh && central.color !== "f43f5e") {
      const derived = deriveTimeAwareEpisodePresentation(central, todayStr);
      if (derived.expired || !derived.entry) return liveStatus;
      const e = derived.entry;
      return {
        label: e.label, pillColor: e.color, textColor: e.color,
        secondaryLabel: e.secondaryLabel || undefined, isDynamicEarly: Boolean(e.isDynamic),
        season: e.season, airDate: e.airDate, lastVerifiedEp: e.lastVerifiedEp,
        rangeStart: e.rangeStart, rangeEnd: e.rangeEnd, stateHash: e.stateHash,
        unifiedDecision: "adopted_central_on_source_error"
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
      const derived = deriveTimeAwareEpisodePresentation(central, todayStr);
      if (!derived.expired && derived.entry) {
        const e = derived.entry;
        return {
          ...liveStatus,
          label: e.label, pillColor: e.color, textColor: e.color,
          secondaryLabel: e.secondaryLabel || liveStatus.secondaryLabel,
          season: e.season, airDate: e.airDate || liveStatus.airDate,
          lastVerifiedEp: e.lastVerifiedEp, rangeStart: e.rangeStart, rangeEnd: e.rangeEnd,
          stateHash: e.stateHash,
          unifiedDecision: derived.timeShifted ? "preserved_central_time_rolled" : "preserved_central_against_live_regression",
          rejectedLiveLabel: liveStatus.label
        };
      }
    }

    if (liveStatus.label === central.label && liveColor === central.color) {
      return { ...liveStatus, stateHash: central.stateHash, unifiedDecision: "synced_with_central" };
    }
  }

  const computedHash = computePosterFingerprint({
    tmdbId: details?.id || null, season: liveSeason, lastVerifiedEp: liveEp,
    rangeStart: liveStatus.rangeStart ?? liveMeta.rangeStart,
    rangeEnd: liveStatus.rangeEnd ?? liveMeta.rangeEnd,
    airDate: liveStatus.airDate || details?.last_episode_to_air?.air_date || null,
    label: liveStatus.label, color: liveColor, secondaryLabel: liveStatus.secondaryLabel || null
  });

  return { ...liveStatus, stateHash: computedHash, unifiedDecision: central ? "live_newer_than_central" : "live_only" };
}

export function shouldPersistPosterStateDoc(prevDoc, changed, nowMs = Date.now(), refreshIntervalMs = POSTER_STATE_REFRESH_INTERVAL_MS) {
  if (changed) return { persist: true, reason: "state_changed" };
  if (!prevDoc || typeof prevDoc !== "object") return { persist: true, reason: "initial_doc" };
  const verifiedRaw = prevDoc.verifiedAt || prevDoc.generatedAt || prevDoc.updatedAt || null;
  const ts = verifiedRaw ? Date.parse(verifiedRaw) : NaN;
  if (!Number.isFinite(ts) || (nowMs - ts) >= refreshIntervalMs) {
    return { persist: true, reason: "periodic_verification_refresh" };
  }
  return { persist: false, reason: "fresh_unchanged" };
}

export function validatePosterStateBundle(doc, nowMs = Date.now()) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
  if (doc.schema !== POSTER_STATE_SCHEMA_VERSION) return false;
  if (!doc.entries || typeof doc.entries !== "object" || Array.isArray(doc.entries)) return false;
  const freshStamp = doc.verifiedAt || doc.generatedAt || doc.updatedAt;
  if (typeof freshStamp !== "string") return false;
  const ts = Date.parse(freshStamp);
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
