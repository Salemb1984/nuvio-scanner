// Preloaded (node --import) before scanner.mjs: replaces every network call with a scripted one.
// MOCK_SCENARIO selects the failure. Each KV write is printed as "PUT <key> <json>".
const scenario = process.env.MOCK_SCENARIO || "ok";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new Date());
const attempts = new Map();
const storedAwards = {
  version: 1, oscarIds: [1, 2, 3], otherAwardIds: Array.from({ length: 150 }, (_, i) => 9000 + i),
  updatedAt: new Date(Date.now() - 25 * 3600000).toISOString()
};
// "aio-hang": AIOStreams accepts every request and never answers, as it did on 2026-12-26.
const hang = scenario === "aio-hang";
// Node's timers can fire a moment early: a request then ends while its phase has a little time left.
if (hang) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = (ms) => timeout(Math.max(1, ms - 3));
}
const inDays = (n) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new Date(Date.now() + n * 86400000));
const LOCK = hang ? "movie:200001" : null;
const show = (id, extra = {}) => ({
  id, name: "Show " + id, title: "Film " + id, status: "Ended", poster_path: "/poster" + id + ".jpg", ...(id % 2 ? { backdrop_path: "/backdrop" + id + ".jpg" } : {}), original_language: "en",
  release_date: "2010-01-01", first_air_date: "2010-01-01", last_air_date: "2010-02-01", vote_average: 7,
  external_ids: { imdb_id: "tt" + id }, release_dates: { results: [] }, seasons: [], genres: [], ...extra
});

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.includes("api.cloudflare.com")) {
    if (url.includes("/keys")) {
      const prefix = new URL(url).searchParams.get("prefix") || "";
      return json({ result: LOCK ? [{ name: prefix + LOCK }] : [], result_info: {} });
    }
    const key = decodeURIComponent(url.split("/values/")[1] || "").split("?")[0];
    if ((init.method || "GET") === "PUT") {
      const n = (attempts.get(key) || 0) + 1;
      attempts.set(key, n);
      const isPrebuilt = key.includes("prebuilt");
      if (isPrebuilt && (scenario === "kv-down" || (scenario === "kv-blip" && n === 1))) {
        throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
      }
      console.log("PUT " + key + " " + init.body);
      return json({ success: true });
    }
    if (init.method === "DELETE") { console.log("DELETE " + key); return json({ success: true }); }
    if (LOCK && key.endsWith(LOCK)) {
      return json({ status: "active", confirmHits: 2, missStreak: 2, label: "نسخة مبكرة", filterVer: "strict-v12", isNewDigital: false, imdbId: "tt200001", title: "Film 200001", updatedAt: new Date().toISOString() });
    }
    if (key.includes("schedule") && (hang || scenario === "due-title")) {
      // Due since five hours: a title each scenario asks about ("aio-hang" gets no answer).
      const nextAt = Date.now() - 5 * 3600000;
      const row = { fingerprint: "old", checkedAt: nextAt - 3600000, nextAt, seenAt: nextAt - 3600000 };
      return json({ schema: 1, entries: [[hang ? "movie:200001" : "movie:100002", row]] });
    }
    if (scenario === "awards-partial" && key.includes(":awards:")) return json(storedAwards);
    return json({}, 404);
  }
  if (url.includes("aio.test")) {
    if (scenario === "aio-down") return json({}, 503);
    if (hang && !url.includes("manifest")) {
      console.log("AIO " + url);
      return new Promise((_, reject) => {
        const socket = setInterval(() => {}, 1000); // a real open connection keeps Node running
        init.signal.addEventListener("abort", () => { clearInterval(socket); reject(init.signal.reason); });
      });
    }
    return url.includes("manifest") ? json({ id: "aio" }) : json({ streams: [] });
  }
  if (url.includes("/list/")) {
    if (scenario === "awards-partial" && url.includes("/list/3682")) return json({}, 500);
    return json({ items: [{ id: 777 }], total_pages: 1 });
  }
  if (hang && /\/(trending|discover|now_playing|upcoming|on_the_air)/.test(url)) {
    return json({ results: Array.from({ length: 20 }, (_, i) => ({ ...show(200001 + i), genre_ids: [18] })) });
  }
  if (hang && url.includes("/season/")) return json({ season_number: 1, episodes: [{ episode_number: 5, air_date: day }, { episode_number: 6, air_date: inDays(3) }] });
  if (hang && /\/(tv|movie)\/2000\d\d/.test(url)) {
    return json(show(Number(url.match(/\/2000(\d\d)/)[1]) + 200000, {
      release_date: inDays(5), first_air_date: "2025-01-01", status: "Returning Series", last_air_date: day,
      release_dates: { results: [{ iso_3166_1: "US", release_dates: [{ type: 3, release_date: inDays(5) + "T00:00:00.000Z" }] }] },
      last_episode_to_air: { season_number: 1, episode_number: 5, air_date: day },
      next_episode_to_air: { season_number: 1, episode_number: 6, air_date: inDays(3) },
      seasons: [{ season_number: 1, episode_count: 6 }]
    }));
  }
  if (/\/(trending|discover|now_playing|upcoming|on_the_air)/.test(url)) {
    return json({ results: [100001, 100002].map((id) => ({ ...show(id), genre_ids: [18] })) });
  }
  if (url.includes("/season/")) return json({ season_number: 1, episodes: [{ episode_number: 5, air_date: day }] });
  const id = Number(url.match(/\/(?:tv|movie)\/(\d+)/)?.[1]);
  if (id === 100001) {
    return json(show(id, {
      status: "Returning Series", last_air_date: day, last_episode_to_air: { season_number: 1, episode_number: 5, air_date: day },
      seasons: [{ season_number: 1, episode_count: 20 }]
    }));
  }
  return id ? json(show(id)) : json({}, 404);
};
