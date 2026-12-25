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
export const POSTER_HISTORY_RETENTION_MS = 7 * 86400 * 1000;
export const MAX_HISTORY_EVENTS_PER_SERIES = 8;

const ERROR_SOURCE_STATES = new Set(["error", "source_error", "timeout", "incomplete"]);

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

export function getExpectedSeasonEpisodeCount(details, seasonNum) {
  const sNum = Number(seasonNum);
  if (!Number.isInteger(sNum) || sNum <= 0 || !Array.isArray(details?.seasons)) return null;
  const match = details.seasons.find((s) => Number(s?.season_number) === sNum);
  const count = Number(match?.episode_count || 0);
  return Number.isInteger(count) && count > 0 ? count : null;
}

export function resolveTodayAnchorAndFloor(details, seasonData, activeSeason, todayStr) {
  const lastEp = details?.last_episode_to_air || null;
  const nextEp = details?.next_episode_to_air || null;
  const seasonNum = Number(activeSeason) || 1;

  let priorAiredFloor = 0;
  if (
    lastEp && lastEp.air_date && lastEp.air_date < todayStr &&
    (!lastEp.season_number || Number(lastEp.season_number) === seasonNum) &&
    Number(lastEp.episode_number) > 0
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

  let candidateAnchor = null;
  if (
    nextEp && nextEp.air_date === todayStr && Number(nextEp.episode_number) > 0 &&
    (!nextEp.season_number || Number(nextEp.season_number) === seasonNum)
  ) {
    candidateAnchor = Number(nextEp.episode_number);
  } else if (
    lastEp && lastEp.air_date === todayStr && Number(lastEp.episode_number) > 0 &&
    (!lastEp.season_number || Number(lastEp.season_number) === seasonNum)
  ) {
    candidateAnchor = Number(lastEp.episode_number);
  }

  const rejectedAnchorEp = candidateAnchor !== null && priorAiredFloor > 0 && candidateAnchor <= priorAiredFloor
    ? candidateAnchor
    : null;
  const todayAnchorEp = rejectedAnchorEp !== null ? null : candidateAnchor;

  return { todayAnchorEp, minFloorEp: priorAiredFloor > 0 ? priorAiredFloor : null, rejectedAnchorEp };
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

  if (anchor !== null && floor !== null && anchor <= floor) {
    return { valid: false, reason: "anchor_below_prior_aired_floor", rawEps: eps, minEp: null, maxEp: null, isRange: false };
  }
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

  if (floor !== null && minEp <= floor) {
    return { valid: false, reason: "below_prior_aired_floor", rawEps: eps, minEp: null, maxEp: null, isRange: false };
  }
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
  minFloorEp = null,
  allowExceedAnchor = false,
  conflictFallbackLabel = null,
  color = "ea580c",
  isDynamic = true,
  fullSeasonLabel = null,
  season = null,
  airDate = null
} = {}) {
  const floor = Number.isInteger(Number(minFloorEp)) && Number(minFloorEp) > 0 ? Number(minFloorEp) : null;
  const rawAnchor = Number.isInteger(Number(anchorEpNum)) && Number(anchorEpNum) > 0 ? Number(anchorEpNum) : null;
  const anchorBelowFloor = rawAnchor !== null && floor !== null && rawAnchor <= floor;
  const effectiveAnchor = anchorBelowFloor ? null : rawAnchor;

  const check = validateEpisodeBatchRange(batchInfo, effectiveAnchor, { allowExceedAnchor, minFloorEp: floor });
  const hasAnchor = effectiveAnchor !== null;
  const fallbackEp = hasAnchor ? effectiveAnchor : (check.valid ? check.maxEp : null);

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
      season, airDate, rangeStart: check.minEp, rangeEnd: check.maxEp, lastVerifiedEp: check.maxEp,
      batchDecision: anchorBelowFloor ? "accepted_range_ignored_corrupt_anchor" : "accepted_range",
      batchCheck: check
    };
  }
  if (!check.valid && !hasAnchor && conflictFallbackLabel) {
    return {
      label: conflictFallbackLabel, color, isDynamic, isFullSeason: false,
      season, airDate, rangeStart: null, rangeEnd: null, lastVerifiedEp: null,
      batchDecision: `conflict_generic_${anchorBelowFloor ? "anchor_below_prior_aired_floor" : check.reason}`,
      batchCheck: check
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
  else if (s === "ملغي") kind = "canceled";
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
  const airDate = entry.airDate || entry.highestVerifiedAirDate || null;
  if (!todayStr || !airDate) return { expired: false, timeShifted: false, entry };

  const meta = extractEpisodeMetaFromLabel(entry.label);
  const isTimeSensitiveEp = meta.kind === "today" || meta.kind === "new" || Boolean(entry.isFullSeason);
  if (!isTimeSensitiveEp) return { expired: false, timeShifted: false, entry };

  const diffDays = daysBetweenIsoDates(todayStr, airDate);
  if (diffDays === null) return { expired: false, timeShifted: false, entry };
  if (diffDays < 0) return { expired: true, timeShifted: true, entry: null, reason: "future_air_date" };

  const windowDays = Number.isInteger(newBadgeWindowDays) ? newBadgeWindowDays : (entry.isFullSeason ? 4 : 7);
  if (diffDays > windowDays) return { expired: true, timeShifted: true, entry: null };

  const start = entry.rangeStart ?? entry.highestVerifiedRangeStart ?? entry.highestVerifiedEp ?? entry.lastVerifiedEp ?? meta.rangeStart;
  const end = entry.rangeEnd ?? entry.highestVerifiedRangeEnd ?? entry.highestVerifiedEp ?? entry.lastVerifiedEp ?? meta.rangeEnd;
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

function getEntryFreshnessTs(entry) {
  if (!entry || typeof entry !== "object") return NaN;
  const raw = entry.verifiedAt || entry.lastSuccessfulFetchAt || entry.changedAt || entry.updatedAt;
  return raw ? Date.parse(raw) : NaN;
}

function getHighestVerifiedEp(entry) {
  if (!entry || typeof entry !== "object") return null;
  const h = Number(entry.highestVerifiedEp || 0);
  const l = Number(entry.lastVerifiedEp || 0);
  const parsed = extractEpisodeMetaFromLabel(entry.label).lastVerifiedEp || 0;
  const best = Math.max(
    Number.isInteger(h) && h > 0 ? h : 0,
    Number.isInteger(l) && l > 0 ? l : 0,
    Number.isInteger(parsed) && parsed > 0 ? parsed : 0
  );
  return best > 0 ? best : null;
}

function buildExpiredFallbackStatus(prev, seriesStatus, nowIso, decision, rejectedLabel) {
  const prevHighestEp = getHighestVerifiedEp(prev);
  const prevHighestSeason = Number(prev.highestVerifiedSeason || prev.season || 0) || null;
  const label = seriesStatus === "Ended" ? "منتهي" : (seriesStatus === "Canceled" ? "ملغي" : "مستمر");
  const color = seriesStatus === "Canceled" ? "dc2626" : "059669";
  const fallback = {
    ...prev,
    season: prevHighestSeason,
    lastVerifiedEp: prevHighestEp,
    highestVerifiedEp: prevHighestEp,
    highestVerifiedSeason: prevHighestSeason,
    highestVerifiedRangeStart: prev.highestVerifiedRangeStart ?? prev.rangeStart ?? prevHighestEp,
    highestVerifiedRangeEnd: prev.highestVerifiedRangeEnd ?? prev.rangeEnd ?? prevHighestEp,
    highestVerifiedAirDate: prev.highestVerifiedAirDate || prev.airDate || null,
    displayEpisode: null,
    rangeStart: null,
    rangeEnd: null,
    isFullSeason: false,
    label,
    color,
    secondaryLabel: null,
    isDynamic: false,
    verificationStatus: "conflict",
    prevLabel: prev.label !== label ? prev.label : (prev.prevLabel || null),
    decision,
    rejectedCandidateLabel: rejectedLabel || null,
    lastSuccessfulFetchAt: nowIso,
    updatedAt: prev.label !== label ? nowIso : (prev.updatedAt || nowIso),
    changedAt: prev.label !== label ? nowIso : (prev.changedAt || prev.updatedAt || nowIso),
    stateHash: null
  };
  fallback.stateHash = computePosterFingerprint(fallback);
  return fallback;
}

function normalizeEntry(raw, nowIso) {
  if (!raw || typeof raw !== "object" || !raw.label) return null;
  const parsed = extractEpisodeMetaFromLabel(raw.label);
  const season = Number.isInteger(Number(raw.season)) && Number(raw.season) > 0 ? Number(raw.season) : null;
  const displayEp = Number.isInteger(Number(raw.lastVerifiedEp)) && Number(raw.lastVerifiedEp) > 0
    ? Number(raw.lastVerifiedEp) : parsed.lastVerifiedEp;
  const rangeStart = Number.isInteger(Number(raw.rangeStart)) && Number(raw.rangeStart) > 0
    ? Number(raw.rangeStart) : (parsed.rangeStart ?? displayEp);
  const rangeEnd = Number.isInteger(Number(raw.rangeEnd)) && Number(raw.rangeEnd) > 0
    ? Number(raw.rangeEnd) : (parsed.rangeEnd ?? displayEp);
  const highestVerifiedEp = Math.max(
    Number.isInteger(Number(raw.highestVerifiedEp)) && Number(raw.highestVerifiedEp) > 0 ? Number(raw.highestVerifiedEp) : 0,
    displayEp || 0
  ) || null;
  const color = String(raw.color || raw.pillColor || "059669").replace("#", "").toLowerCase();
  const entry = {
    tmdbId: Number(raw.tmdbId) || raw.tmdbId || null,
    season,
    lastVerifiedEp: displayEp,
    highestVerifiedEp,
    highestVerifiedSeason: season,
    highestVerifiedRangeStart: rangeStart,
    highestVerifiedRangeEnd: rangeEnd,
    highestVerifiedAirDate: raw.airDate || null,
    displayEpisode: displayEp,
    rangeStart, rangeEnd,
    airDate: raw.airDate || null,
    isFullSeason: Boolean(raw.isFullSeason || raw.label === "الموسم كامل"),
    label: String(raw.label),
    color,
    secondaryLabel: raw.secondaryLabel || null,
    isDynamic: Boolean(raw.isDynamic),
    verificationStatus: "verified",
    changedAt: raw.changedAt || raw.updatedAt || nowIso,
    verifiedAt: raw.verifiedAt || nowIso,
    lastSuccessfulFetchAt: raw.lastSuccessfulFetchAt || nowIso,
    updatedAt: raw.updatedAt || nowIso
  };
  entry.stateHash = computePosterFingerprint(entry);
  return entry;
}

export function evaluateUnifiedPosterDecision(
  prevEntry,
  candidateRaw,
  {
    nowMs = Date.now(),
    todayStr = null,
    sourceState = "auto",
    dataCompleteness = "complete",
    rangeSplitConfirmed = false,
    seriesStatus = null,
    maxPreserveAgeMs = DEFAULT_PRESERVE_REGRESSION_MS,
    maxErrorPreserveMs = DEFAULT_PRESERVE_ERROR_MS
  } = {}
) {
  const nowIso = new Date(nowMs).toISOString();
  const prev = prevEntry && typeof prevEntry === "object" && prevEntry.label ? prevEntry : null;
  const prevFreshTs = getEntryFreshnessTs(prev);
  const prevFreshAgeMs = Number.isFinite(prevFreshTs) ? Math.max(0, nowMs - prevFreshTs) : Infinity;

  const isErrorState = ERROR_SOURCE_STATES.has(sourceState) || (sourceState === "auto" && !candidateRaw);
  const isOfficialCorrection = sourceState === "corrected";
  const cand = normalizeEntry(candidateRaw, nowIso);

  if (!cand || isErrorState) {
    if (isErrorState && prev && prevFreshAgeMs <= maxErrorPreserveMs) {
      const derived = deriveTimeAwareEpisodePresentation(prev, todayStr);
      if (derived.expired || !derived.entry) {
        return { changed: true, decision: "expired_naturally", entry: null, historyEvent: { at: nowIso, incoming: null, final: null, decision: "expired_naturally" } };
      }
      const nextEntry = { ...derived.entry, decision: "preserved_on_source_error", verificationStatus: "source_error" };
      const changed = derived.timeShifted || prev.decision !== "preserved_on_source_error";
      return {
        changed, decision: "preserved_on_source_error", entry: nextEntry,
        historyEvent: changed ? { at: nowIso, incoming: null, final: nextEntry.label, decision: "preserved_on_source_error" } : null
      };
    }
    if (prev && (sourceState === "ok" || sourceState === "expired")) {
      return { changed: true, decision: "expired_naturally", entry: null, historyEvent: { at: nowIso, incoming: null, final: null, decision: "expired_naturally" } };
    }
    return null;
  }

  if (!prev) {
    const entry = {
      ...cand,
      verificationStatus: sourceState === "conflict" ? "conflict" : (dataCompleteness === "partial_no_season" ? "partial" : "verified"),
      prevLabel: null, decision: "initial_accepted", rejectedCandidateLabel: null
    };
    return {
      changed: true, decision: "initial_accepted", entry,
      historyEvent: { at: nowIso, incoming: cand.label, final: entry.label, decision: "initial_accepted" }
    };
  }

  const prevHighestEp = getHighestVerifiedEp(prev);
  const prevHighestSeason = Number(prev.highestVerifiedSeason || prev.season || 0) || null;
  const prevRangeStart = prev.highestVerifiedRangeStart ?? prev.rangeStart ?? prevHighestEp;
  const prevRangeEnd = prev.highestVerifiedRangeEnd ?? prev.rangeEnd ?? prevHighestEp;
  const prevAirDate = prev.highestVerifiedAirDate || prev.airDate || null;

  const candMeta = extractEpisodeMetaFromLabel(cand.label);
  const prevMeta = extractEpisodeMetaFromLabel(prev.label);
  const isEpisodeBadge = (k) => k === "today" || k === "new";
  const isTerminalTransition = candMeta.kind === "ended" || candMeta.kind === "canceled" || candMeta.kind === "season" || candMeta.kind === "upcoming";
  const sameSeason = !prevHighestSeason || !cand.season || prevHighestSeason === cand.season;
  const seasonReset = Boolean(prevHighestSeason && cand.season && cand.season > prevHighestSeason);

  if (!isOfficialCorrection && !isTerminalTransition && prevFreshAgeMs <= maxPreserveAgeMs) {
    const seasonRegressed = Boolean(prevHighestSeason && cand.season && cand.season < prevHighestSeason);
    const epRegressed = Boolean(
      sameSeason && isEpisodeBadge(candMeta.kind) && prevHighestEp && cand.displayEpisode && cand.displayEpisode < prevHighestEp
    );

    if (seasonRegressed || epRegressed) {
      const decision = seasonRegressed ? "preserved_season_regression" : "preserved_against_regression";
      const restoreBase = (prev.displayEpisode || prevMeta.lastVerifiedEp)
        ? prev
        : { ...prev, rangeStart: prevRangeStart, rangeEnd: prevRangeEnd, lastVerifiedEp: prevHighestEp, airDate: prevAirDate };

      const derived = (isEpisodeBadge(prevMeta.kind) || prev.isFullSeason)
        ? deriveTimeAwareEpisodePresentation(restoreBase, todayStr)
        : { expired: false, timeShifted: false, entry: prev };

      if (!derived.expired && derived.entry) {
        const preserved = {
          ...derived.entry,
          highestVerifiedEp: prevHighestEp,
          highestVerifiedSeason: prevHighestSeason,
          highestVerifiedRangeStart: prevRangeStart,
          highestVerifiedRangeEnd: prevRangeEnd,
          highestVerifiedAirDate: prevAirDate,
          prevLabel: derived.timeShifted ? prev.label : (prev.prevLabel || null),
          decision,
          timeRolled: Boolean(derived.timeShifted),
          verificationStatus: "conflict",
          rejectedCandidateLabel: cand.label,
          lastSuccessfulFetchAt: nowIso
        };
        const changed = derived.timeShifted || prev.rejectedCandidateLabel !== cand.label || prev.decision !== decision;
        return {
          changed, decision, entry: preserved,
          historyEvent: changed ? { at: nowIso, incoming: cand.label, final: preserved.label, decision } : null
        };
      }

      const safeExpired = buildExpiredFallbackStatus(prev, seriesStatus, nowIso, decision, cand.label);
      const changed = prev.label !== safeExpired.label || prev.rejectedCandidateLabel !== cand.label || prev.decision !== decision;
      return {
        changed, decision, entry: safeExpired,
        historyEvent: changed ? { at: nowIso, incoming: cand.label, final: safeExpired.label, decision } : null
      };
    }

    const isRangeShrinkage = Boolean(
      sameSeason &&
      isEpisodeBadge(candMeta.kind) &&
      prevHighestEp &&
      cand.displayEpisode === prevHighestEp &&
      prevRangeStart && prevRangeEnd && prevRangeStart < prevRangeEnd &&
      cand.rangeStart && cand.rangeEnd === prevRangeEnd && cand.rangeStart > prevRangeStart &&
      (!cand.airDate || !prevAirDate || cand.airDate === prevAirDate) &&
      (dataCompleteness === "partial_no_season" || !rangeSplitConfirmed)
    );

    if (isRangeShrinkage) {
      const rangeBase = {
        ...prev,
        label: candMeta.kind === "today" ? `اليوم ح${prevRangeStart}-${prevRangeEnd}` : `جديد ح${prevRangeStart}-${prevRangeEnd}`,
        color: cand.color,
        rangeStart: prevRangeStart,
        rangeEnd: prevRangeEnd,
        lastVerifiedEp: prevHighestEp,
        airDate: cand.airDate || prevAirDate,
        stateHash: null
      };
      const derived = deriveTimeAwareEpisodePresentation(rangeBase, todayStr);
      if (!derived.expired && derived.entry) {
        const preservedRange = {
          ...derived.entry,
          highestVerifiedEp: prevHighestEp,
          highestVerifiedSeason: prevHighestSeason,
          highestVerifiedRangeStart: prevRangeStart,
          highestVerifiedRangeEnd: prevRangeEnd,
          highestVerifiedAirDate: cand.airDate || prevAirDate,
          displayEpisode: prevHighestEp,
          decision: "preserved_range_against_shrinkage",
          verificationStatus: dataCompleteness === "partial_no_season" ? "partial" : "verified",
          rejectedCandidateLabel: cand.label,
          lastSuccessfulFetchAt: nowIso,
          stateHash: null
        };
        preservedRange.stateHash = computePosterFingerprint(preservedRange);
        const changed = prev.label !== preservedRange.label || prev.rejectedCandidateLabel !== cand.label || prev.decision !== preservedRange.decision;
        return {
          changed,
          decision: "preserved_range_against_shrinkage",
          entry: preservedRange,
          historyEvent: changed ? { at: nowIso, incoming: cand.label, final: preservedRange.label, decision: "preserved_range_against_shrinkage" } : null
        };
      }
    }
  }

  const keepMonotonicMemory = !isOfficialCorrection && !seasonReset && sameSeason && prevHighestEp && (!cand.displayEpisode || cand.displayEpisode < prevHighestEp);
  const nextHighestEp = keepMonotonicMemory ? prevHighestEp : (cand.highestVerifiedEp ?? (seasonReset ? null : prevHighestEp));
  const nextHighestSeason = keepMonotonicMemory ? prevHighestSeason : (cand.season || prevHighestSeason);
  const nextHighestRangeStart = keepMonotonicMemory ? prevRangeStart : (cand.rangeStart ?? cand.highestVerifiedEp ?? null);
  const nextHighestRangeEnd = keepMonotonicMemory ? prevRangeEnd : (cand.rangeEnd ?? cand.highestVerifiedEp ?? null);
  const nextHighestAirDate = keepMonotonicMemory ? prevAirDate : (cand.airDate || null);

  const labelChanged = prev.label !== cand.label || prev.color !== cand.color || (prev.secondaryLabel || null) !== cand.secondaryLabel;
  const decision = isOfficialCorrection
    ? "official_correction"
    : (seasonReset
        ? "season_reset"
        : (sourceState === "conflict"
            ? "conflict_masked_preserved_floor"
            : (isTerminalTransition && prev.label !== cand.label ? "status_transition" : (labelChanged ? "updated" : "unchanged"))));

  const finalEntry = {
    ...cand,
    lastVerifiedEp: nextHighestEp,
    highestVerifiedEp: nextHighestEp,
    highestVerifiedSeason: nextHighestSeason,
    highestVerifiedRangeStart: nextHighestRangeStart,
    highestVerifiedRangeEnd: nextHighestRangeEnd,
    highestVerifiedAirDate: nextHighestAirDate,
    displayEpisode: cand.displayEpisode,
    verificationStatus: sourceState === "conflict" ? "conflict" : (dataCompleteness === "partial_no_season" ? "partial" : "verified"),
    prevLabel: labelChanged ? prev.label : (prev.prevLabel || null),
    decision, rejectedCandidateLabel: null,
    changedAt: labelChanged ? nowIso : (prev.changedAt || prev.updatedAt || nowIso),
    verifiedAt: (sourceState === "conflict" || dataCompleteness === "partial_no_season") ? (prev.verifiedAt || nowIso) : nowIso,
    lastSuccessfulFetchAt: nowIso,
    updatedAt: labelChanged ? nowIso : (prev.updatedAt || nowIso),
    stateHash: null
  };
  finalEntry.stateHash = computePosterFingerprint(finalEntry);

  const changed = labelChanged || prev.stateHash !== finalEntry.stateHash || prev.decision !== decision;
  return {
    changed, decision, entry: finalEntry,
    historyEvent: (decision !== "unchanged" && (labelChanged || decision === "conflict_masked_preserved_floor" || decision === "official_correction"))
      ? { at: nowIso, incoming: cand.label, final: finalEntry.label, decision }
      : null
  };
}

export function reconcileSeriesPosterState(prevEntry, candidateRaw, options = {}) {
  return evaluateUnifiedPosterDecision(prevEntry, candidateRaw, options);
}

export function appendPosterHistoryEvent(historyMap = {}, tmdbId, event, maxEvents = MAX_HISTORY_EVENTS_PER_SERIES) {
  if (!event || !tmdbId) return false;
  const key = String(tmdbId);
  const list = Array.isArray(historyMap[key]) ? historyMap[key] : [];
  const last = list[list.length - 1];
  if (last && last.decision === event.decision && last.incoming === event.incoming && last.final === event.final) return false;
  historyMap[key] = [...list, event].slice(-maxEvents);
  return true;
}

export function prunePosterHistoryEntries(historyEntries = {}, nowMs = Date.now(), retentionMs = POSTER_HISTORY_RETENTION_MS) {
  const out = {};
  for (const [k, events] of Object.entries(historyEntries || {})) {
    if (!Array.isArray(events) || events.length === 0) continue;
    const fresh = events.filter((ev) => {
      const ts = ev?.at ? Date.parse(ev.at) : NaN;
      return !Number.isFinite(ts) || (nowMs - ts) <= retentionMs;
    });
    if (fresh.length > 0) out[k] = fresh.slice(-MAX_HISTORY_EVENTS_PER_SERIES);
  }
  return out;
}

export function applyUnifiedPosterStateToLive(
  liveStatus,
  centralEntry,
  details = null,
  { nowMs = Date.now(), todayStr = null, sourceFailed = false, dataCompleteness = "complete", rangeSplitConfirmed = false } = {}
) {
  const central = centralEntry && typeof centralEntry === "object" && centralEntry.label ? centralEntry : null;

  if (!liveStatus || !liveStatus.label) {
    if (!central || !sourceFailed) return liveStatus;
    const rec = evaluateUnifiedPosterDecision(central, null, {
      nowMs, todayStr, sourceState: "source_error", seriesStatus: details?.status || null
    });
    if (!rec?.entry || rec.entry.color === "f43f5e") return liveStatus;
    const e = rec.entry;
    return {
      label: e.label, pillColor: e.color, textColor: e.color,
      secondaryLabel: e.secondaryLabel || undefined, isDynamicEarly: Boolean(e.isDynamic),
      season: e.season, airDate: e.airDate, lastVerifiedEp: e.lastVerifiedEp,
      rangeStart: e.rangeStart, rangeEnd: e.rangeEnd, stateHash: e.stateHash,
      unifiedDecision: "adopted_central_on_source_error"
    };
  }

  const liveColor = String(liveStatus.pillColor || liveStatus.textColor || "059669").replace("#", "").toLowerCase();
  const liveMeta = extractEpisodeMetaFromLabel(liveStatus.label);
  const liveEp = liveStatus.lastVerifiedEp ?? liveMeta.lastVerifiedEp;
  const liveSeason = liveStatus.season ?? (Number(details?.last_episode_to_air?.season_number || 0) || null);

  if (!central) {
    const computedHash = computePosterFingerprint({
      tmdbId: details?.id || null, season: liveSeason, lastVerifiedEp: liveEp,
      rangeStart: liveStatus.rangeStart ?? liveMeta.rangeStart,
      rangeEnd: liveStatus.rangeEnd ?? liveMeta.rangeEnd,
      airDate: liveStatus.airDate || details?.last_episode_to_air?.air_date || null,
      label: liveStatus.label, color: liveColor, secondaryLabel: liveStatus.secondaryLabel || null
    });
    return { ...liveStatus, stateHash: computedHash, unifiedDecision: "live_only" };
  }

  const candidate = {
    tmdbId: details?.id || central.tmdbId || null,
    season: liveSeason,
    lastVerifiedEp: liveEp,
    rangeStart: liveStatus.rangeStart ?? liveMeta.rangeStart,
    rangeEnd: liveStatus.rangeEnd ?? liveMeta.rangeEnd,
    airDate: liveStatus.airDate || details?.last_episode_to_air?.air_date || null,
    isFullSeason: Boolean(liveStatus.isFullSeason || liveStatus.label === "الموسم كامل"),
    label: liveStatus.label,
    color: liveColor,
    secondaryLabel: liveStatus.secondaryLabel || null,
    isDynamic: Boolean(liveStatus.isDynamicEarly ?? liveStatus.isDynamic)
  };

  const rec = evaluateUnifiedPosterDecision(central, candidate, {
    nowMs, todayStr,
    sourceState: liveStatus.batchDecision?.startsWith("conflict_") ? "conflict" : "ok",
    dataCompleteness, rangeSplitConfirmed,
    seriesStatus: details?.status || null
  });

  if (!rec?.entry) return liveStatus;
  const e = rec.entry;

  if (
    rec.decision === "preserved_against_regression" ||
    rec.decision === "preserved_season_regression" ||
    rec.decision === "preserved_range_against_shrinkage"
  ) {
    const unifiedDecision = rec.decision === "preserved_range_against_shrinkage"
      ? "preserved_central_range_against_shrinkage"
      : (rec.entry.timeRolled
          ? "preserved_central_time_rolled"
          : (rec.decision === "preserved_season_regression"
              ? "preserved_central_against_season_regression"
              : "preserved_central_against_live_regression"));
    return {
      ...liveStatus,
      label: e.label, pillColor: e.color, textColor: e.color,
      secondaryLabel: e.secondaryLabel || liveStatus.secondaryLabel,
      isDynamicEarly: Boolean(e.isDynamic),
      season: e.season, airDate: e.airDate || liveStatus.airDate,
      lastVerifiedEp: e.highestVerifiedEp ?? e.lastVerifiedEp,
      rangeStart: e.rangeStart, rangeEnd: e.rangeEnd,
      stateHash: e.stateHash,
      unifiedDecision,
      rejectedLiveLabel: liveStatus.label
    };
  }

  if (liveStatus.label === central.label && liveColor === central.color) {
    return { ...liveStatus, stateHash: central.stateHash, unifiedDecision: "synced_with_central" };
  }

  return { ...liveStatus, stateHash: e.stateHash, unifiedDecision: "live_newer_than_central" };
}

export function canPersistPosterStateEntries({
  entryCount = 0,
  prevEntryCount = 0,
  catalogsBuilt = 0,
  checkedCount = 0,
  errorCount = 0,
  consecutiveMassDrops = 0
} = {}) {
  const errorRatio = checkedCount > 0 ? errorCount / checkedCount : (errorCount > 0 ? 1 : 0);

  if (entryCount === 0) {
    if (catalogsBuilt <= 0) return { allowed: false, reason: "skip_empty_no_catalogs_built" };
    if (errorCount > 0 && errorRatio >= 0.25) return { allowed: false, reason: "skip_empty_mass_outage_guard" };
    if (prevEntryCount >= 10 && consecutiveMassDrops < 1) {
      return { allowed: false, reason: "require_second_cycle_empty_confirm" };
    }
    return { allowed: true, reason: "legitimate_empty_state" };
  }

  if (prevEntryCount >= 20) {
    const dropRatio = (prevEntryCount - entryCount) / prevEntryCount;
    if (dropRatio >= 0.5 && errorRatio >= 0.2) {
      return { allowed: false, reason: "skip_mass_drop_with_errors" };
    }
    if (dropRatio >= 0.75 && consecutiveMassDrops < 1) {
      return { allowed: false, reason: "require_second_cycle_mass_drop_confirm" };
    }
  }

  return { allowed: true, reason: "non_empty" };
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
    const ts = getEntryFreshnessTs(v);
    if (Number.isFinite(ts) && (nowMs - ts) > maxAgeMs) continue;
    out[k] = v;
  }
  return out;
}
