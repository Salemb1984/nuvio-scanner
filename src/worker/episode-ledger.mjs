// Episodes that search, details or a live catalog verified on TMDB after the last publish.
// Home is rendered from the KV snapshot, so without this ledger it keeps the older number until
// the scanner publishes again. The ledger is one small edge-cache document per data center: it
// costs one cache read per request and never writes to KV.
import { deriveTimeAwareEpisodePresentation, extractEpisodeMetaFromLabel, getHighestVerifiedEp } from "../shared/poster-state.mjs";
import { isTodayCatalogLabel } from "../shared/calendar.mjs";

export const LEDGER_TTL_SEC = 3 * 3600;
// A confirmation renews an entry only when it is at least this old, so that visits do not each write.
const LEDGER_RENEW_AFTER_SEC = 3600;
export const LEDGER_TITLES_HEADER = "X-Nuvio-Titles";
const MAX_LEDGER_ENTRIES = 200;
const EARLY_COLOR = "f43f5e";

// This isolate's own discoveries, so that two requests recording at once do not lose one.
const _memory = new WeakMap();

const ledgerRequest = (origin) => new Request(`${origin}/__episode-ledger-v1`, { method: "GET" });
const isFresh = (d, nowMs) => Boolean(d?.entry?.label) && nowMs - d.recordedAt < LEDGER_TTL_SEC * 1000;
const versionOf = (d) => `${d.season}.${d.ep}`;

// An unknown published season is compared by episode only.
function isAhead(d, season, ep) {
  if (season && d.season !== season) return d.season > season;
  return d.ep > ep;
}

const isRenewal = (d, known) => versionOf(d) === versionOf(known) && d.recordedAt > known.recordedAt;

function mergeLedgers(lists, nowMs) {
  const merged = {};
  for (const entries of lists) {
    for (const [id, d] of Object.entries(entries || {})) {
      if (isFresh(d, nowMs) && (!merged[id] || isAhead(d, merged[id].season, merged[id].ep) || isRenewal(d, merged[id]))) merged[id] = d;
    }
  }
  const kept = Object.entries(merged).sort((a, b) => b[1].recordedAt - a[1].recordedAt).slice(0, MAX_LEDGER_ENTRIES);
  return Object.fromEntries(kept);
}

export async function readEpisodeLedger(env, cache, origin, nowMs = Date.now()) {
  if (!env?.EARLY_KV || !cache || !origin) return {};
  let stored = null;
  try { stored = await (await cache.match(ledgerRequest(origin)))?.json(); } catch {}
  return mergeLedgers([stored?.entries, _memory.get(env.EARLY_KV)], nowMs);
}

function findPublishedRow(snap, tmdbId, contentId) {
  for (const rows of Object.values(snap?.prebuilt?.catalogs || {})) {
    const row = Array.isArray(rows) ? rows.find((r) => r?.type === "series" && (r.id === contentId || r.id === `tmdb:${tmdbId}`)) : null;
    if (row) return row;
  }
  return null;
}

function publishedProgress(snap, tmdbId, contentId) {
  const published = snap?.posterState?.entries?.[String(tmdbId)] || findPublishedRow(snap, tmdbId, contentId);
  if (!published) return null;
  return {
    season: Number(published.episodeProgress?.season || published.highestVerifiedSeason || published.season || 0) || null,
    ep: getHighestVerifiedEp(published) || 0,
    isEarly: published.color === EARLY_COLOR
  };
}

// Returns a ledger record when a verified live status is newer than what the snapshot published.
export function detectEpisodeDiscovery(status, details, snap, nowMs = Date.now()) {
  if (!status?.label || !details?.id || !snap) return null;
  if (String(status.batchDecision || "").startsWith("conflict_")) return null;
  const color = String(status.pillColor || status.textColor || "").replace("#", "").toLowerCase();
  if (color === EARLY_COLOR) return null;

  const label = extractEpisodeMetaFromLabel(status.label);
  const lastEp = details.last_episode_to_air;
  const isPremiere = status.label.startsWith("موسم جديد");
  const season = Number(status.season || lastEp?.season_number || 0);
  const ep = Number(status.rangeEnd || status.lastVerifiedEp || label.lastVerifiedEp || (isPremiere ? lastEp?.episode_number : 0) || 0);
  const isEpisodeBadge = isPremiere || Boolean(status.isFullSeason) || status.label === "الموسم كامل" || label.kind === "today" || label.kind === "new";
  if (!isEpisodeBadge || !(season > 0) || !(ep > 0)) return null;

  const contentId = details.external_ids?.imdb_id || `tmdb:${details.id}`;
  const published = publishedProgress(snap, details.id, contentId);
  // When TMDB lists fewer episodes than the ledger, the status repeats the ledger's own number. That
  // is no confirmation: renewing on it would keep a number the source has corrected alive for good.
  const isConfirmed = !/^(preserved|adopted)_/.test(status.unifiedDecision || "");
  const record = { tmdbId: Number(details.id), contentId, season, ep, isConfirmed, recordedAt: nowMs };
  if (!published || published.isEarly || !isAhead(record, published.season, published.ep)) return null;

  const at = new Date(nowMs).toISOString();
  record.entry = {
    tmdbId: Number(details.id), season,
    lastVerifiedEp: status.lastVerifiedEp ?? label.lastVerifiedEp, highestVerifiedEp: ep,
    rangeStart: status.rangeStart ?? label.rangeStart, rangeEnd: status.rangeEnd ?? label.rangeEnd,
    airDate: status.airDate || lastEp?.air_date || null,
    isFullSeason: Boolean(status.isFullSeason || status.label === "الموسم كامل"),
    label: status.label, color, secondaryLabel: status.secondaryLabel || null,
    isDynamic: Boolean(status.isDynamicEarly), stateHash: status.stateHash || null,
    verifiedAt: at, updatedAt: at
  };
  return record;
}

// Adds discoveries to `ledger` and stores them; nothing is written when none of them is new or renews
// an old entry. The one read and one write are part of CATALOG_CLOSING_CALLS. Each new episode logs
// one line, so that the daily number per data center can be counted.
export function recordEpisodeDiscoveries({ env, cache, ctx, origin, ledger, discoveries, colo, nowMs = Date.now() }) {
  const isNew = (d, known) => !known || isAhead(d, known.season, known.ep);
  const isWorthStoring = (d, known) => isNew(d, known) ||
    (d.isConfirmed && isRenewal(d, known) && nowMs - known.recordedAt >= LEDGER_RENEW_AFTER_SEC * 1000);
  const fresh = discoveries.filter((d) => d && isWorthStoring(d, ledger[d.tmdbId]));
  if (!fresh.length || !env?.EARLY_KV || !cache || !origin) return ledger;
  for (const d of fresh) {
    if (isNew(d, ledger[d.tmdbId])) console.log(`[Nuvio] episode-discovered colo=${colo || "unknown"} id=${d.contentId} S${d.season}E${d.ep}`);
  }
  const added = Object.fromEntries(fresh.map((d) => [d.tmdbId, d]));
  _memory.set(env.EARLY_KV, mergeLedgers([_memory.get(env.EARLY_KV), added], nowMs));
  ctx?.waitUntil?.((async () => {
    try {
      const entries = await readEpisodeLedger(env, cache, origin, nowMs);
      await cache.put(ledgerRequest(origin), new Response(JSON.stringify({ entries }), {
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${LEDGER_TTL_SEC}` }
      }));
    } catch {}
  })());
  return mergeLedgers([ledger, added], nowMs);
}

// The snapshot with every discovery that is still ahead of it. `ledger` holds just those.
export function applyEpisodeLedger(snap, ledger, todayStr) {
  const active = {};
  for (const [id, d] of Object.entries(ledger || {})) {
    const published = publishedProgress(snap, id, d.contentId);
    if (!published || published.isEarly || !isAhead(d, published.season, published.ep)) continue;
    const rolled = deriveTimeAwareEpisodePresentation(d.entry, todayStr);
    if (!rolled.expired && rolled.entry) active[id] = { ...d, entry: rolled.entry };
  }
  const list = Object.values(active);
  if (!list.length) return { snap, ledger: active };

  const byContentId = new Map(list.flatMap((d) => [[d.contentId, d], [`tmdb:${d.tmdbId}`, d]]));
  const overlayRow = (row, isToday) => {
    const d = row?.type === "series" && row.color !== EARLY_COLOR ? byContentId.get(row.id) : null;
    if (!d) return row;
    const { label, color, secondaryLabel, stateHash, airDate, season, rangeStart, rangeEnd, lastVerifiedEp } = d.entry;
    if (isToday && !isTodayCatalogLabel(label, color)) return null;
    return { ...row, label, color, secondaryLabel, stateHash, airDate, season, rangeStart, rangeEnd, lastVerifiedEp, isDynamic: true };
  };
  const overlayRows = ([key, rows]) => [key, Array.isArray(rows) ? rows.map((r) => overlayRow(r, key === "series:tv-today")).filter(Boolean) : rows];
  return {
    ledger: active,
    snap: {
      ...snap,
      posterState: snap.posterState && { ...snap.posterState, entries: { ...snap.posterState.entries, ...Object.fromEntries(list.map((d) => [d.tmdbId, d.entry])) } },
      prebuilt: snap.prebuilt && { ...snap.prebuilt, catalogs: Object.fromEntries(Object.entries(snap.prebuilt.catalogs || {}).map(overlayRows)) }
    }
  };
}

// Cached pages remember their titles and the discoveries they were built with ("tt1,tt2=1.20"),
// so a hit is refused only when a later discovery concerns one of its own titles.
export function describeLedgerTitles(contentIds, ledger) {
  const versions = new Map(Object.values(ledger || {}).map((d) => [d.contentId, versionOf(d)]));
  return contentIds.filter(Boolean).map((id) => versions.has(id) ? `${id}=${versions.get(id)}` : id).join(",");
}

export function isBehindLedger(response, ledger) {
  const active = Object.values(ledger || {});
  if (!active.length) return false;
  const seen = new Map(String(response.headers.get(LEDGER_TITLES_HEADER) || "").split(",").map((t) => t.split("=")));
  return active.some((d) => seen.has(d.contentId) && seen.get(d.contentId) !== versionOf(d));
}
