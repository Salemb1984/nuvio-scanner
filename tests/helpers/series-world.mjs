import { POSTER_JPEG } from "./poster-jpeg.mjs";
import worker from "../../worker.js";
import { SNAPSHOT_POINTER_KV_KEY, getSnapshotSlotKeys } from "../../src/shared/poster-state.mjs";
import { resetSnapshotStoreCache } from "../../src/worker/snapshot-store.mjs";

// The badge as the poster has it, or null for a poster without one.
export function badgeOf(item) {
  const [, encoded] = /\/p11\/\d+\/\w+\/([\w-]+)\//.exec(item?.poster || "") || [];
  return encoded ? Buffer.from(encoded, "base64url").toString("utf8").split("|")[0] : null;
}

export const RealDate = Date;
export const riyadhDay = (ms = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new RealDate(ms));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
export const DAY = 86400000;
export const ID = 99901, TT = "tt1234567";
export const HOME = "/catalog/series/tv-trending.json", TODAY = "/catalog/series/tv-today.json", META = `/meta/series/${TT}.json`;
export const search = (q) => `/catalog/series/tv-search/search=${q}.json`;

function useClock(ms) {
  globalThis.Date = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [ms])); }
    static now() { return ms; }
  };
}

// One series, an A/B snapshot in KV and a TMDB whose newest episode the test moves forward.
export async function withSeries(fn) {
  const prev = { fetch: globalThis.fetch, caches: globalThis.caches };
  const store = new Map(), kv = new Map();
  let now = RealDate.parse(`${riyadhDay(RealDate.now())}T09:00:00Z`);
  const w = {
    calls: [], store, kvPuts: 0, seasonDown: false, down: false, details: {}, seasons: [{ season_number: 1, episode_count: 30 }],
    get now() { return now; },
    advance(ms) { now += ms; useClock(now); },
    air(season, episodes, day = riyadhDay(now)) { w.live = { season, episodes, day }; },
    publish(slot, generationId, { label, ep, season = 1, airDate = riyadhDay(now - DAY), color = label.startsWith("اليوم") ? "0284c7" : "ea580c", catalogs = ["tv-today", "tv-trending"], catalogsFetchedAt, verifiedAt = now }) {
      const nowIso = new RealDate(now).toISOString(), keys = getSnapshotSlotKeys(slot), stateHash = `hash${ep}`;
      const row = { id: TT, type: "series", name: "Test Drama", posterPath: "/poster123.jpg", label, color, stateHash, isDynamic: color !== "ad1681", ...w.row };
      kv.set(keys.prebuiltKey, { schema: 1, day: riyadhDay(now), generationId, generatedAt: nowIso, catalogsFetchedAt, catalogs: Object.fromEntries(catalogs.map((c) => [`series:${c}`, [row]])) });
      kv.set(keys.posterStateKey, { schema: 1, generationId, verifiedAt: nowIso, updatedAt: nowIso, entries: { [ID]: { tmdbId: ID, season, lastVerifiedEp: ep, highestVerifiedEp: ep, rangeStart: ep, rangeEnd: ep, airDate, label, color, secondaryLabel: w.row?.secondaryLabel, stateHash, verifiedAt: new RealDate(verifiedAt).toISOString(), updatedAt: nowIso } } });
      kv.set(SNAPSHOT_POINTER_KV_KEY, { schema: 1, activeSlot: slot, generationId, updatedAt: nowIso });
      resetSnapshotStoreCache();
    },
    async get(path) {
      const pending = [];
      const request = Object.defineProperty(new Request("https://w.dev" + path), "cf", { value: { colo: "MRS" } });
      const res = await worker.fetch(request, env, { waitUntil(p) { pending.push(p); } });
      const body = await res.json();
      await Promise.allSettled(pending);
      return { headers: res.headers, body, item: body.meta || body.metas?.[0] };
    },
    async image(path, headers = {}) {
      const pending = [];
      const res = await worker.fetch(new Request("https://w.dev" + path, { headers }), env, { waitUntil(p) { pending.push(p); } });
      const bytes = Buffer.from(await res.arrayBuffer());
      await Promise.allSettled(pending);
      return { status: res.status, headers: res.headers, bytes };
    },
    async label(path) { return badgeOf((await w.get(path)).item); }
  };
  const env = { TMDB_API_KEY: "k", STATUS_KEY: "s", EARLY_KV: { async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; }, async put() { w.kvPuts++; } } };
  w.env = env;
  globalThis.caches = { default: {
    async match(req) {
      const hit = store.get(req.url);
      return hit && hit.until > now ? hit.res.clone() : undefined;
    },
    async put(req, res) {
      const maxAge = Number(res.headers.get("Cache-Control")?.match(/max-age=(\d+)/)?.[1] || 0);
      store.set(req.url, { res: res.clone(), until: now + maxAge * 1000 });
    }
  } };
  globalThis.fetch = async (input) => {
    const url = String(input);
    w.calls.push(url);
    if (w.down) return json({}, 503);
    if (url.includes("image.tmdb.org")) return new Response(POSTER_JPEG, { headers: { "Content-Type": "image/jpeg" } });
    if (/\/(search|trending|discover)\//.test(url)) return json({ results: [{ id: ID, name: "Test Drama", poster_path: "/poster123.jpg", original_language: "en", genre_ids: [18], vote_average: 8, first_air_date: "2025-01-01", overview: "overview text" }] });
    if (url.includes("/season/")) return w.seasonDown ? json({}, 503) : json({ season_number: w.live.season, episodes: w.live.episodes.map((n) => ({ episode_number: n, air_date: w.live.day })) });
    if (url.includes("cinemeta") && w.cinemeta) return w.cinemeta === "down" ? json({}, 503) : json({ meta: w.cinemeta });
    if (url.includes("/find/")) return json({ tv_results: [{ id: ID }] });
    if (url.includes(`/tv/${ID}`)) return json({
      id: ID, name: "Test Drama", status: "Returning Series", poster_path: "/poster123.jpg", original_language: "en", vote_average: 8, genres: [],
      first_air_date: "2025-01-01", last_air_date: w.live.day, external_ids: { imdb_id: TT }, seasons: w.seasons,
      last_episode_to_air: { season_number: w.live.season, episode_number: w.live.episodes.at(-1), air_date: w.live.day }, ...w.details
    });
    return json({}, 404);
  };
  useClock(now);
  resetSnapshotStoreCache();
  try { return await fn(w); } finally {
    globalThis.Date = RealDate;
    globalThis.fetch = prev.fetch;
    globalThis.caches = prev.caches;
    resetSnapshotStoreCache();
  }
}
