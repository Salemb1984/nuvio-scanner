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
const show = (id, extra = {}) => ({
  id, name: "Show " + id, title: "Film " + id, status: "Ended", poster_path: "/poster" + id + ".jpg", original_language: "en",
  release_date: "2010-01-01", first_air_date: "2010-01-01", last_air_date: "2010-02-01", vote_average: 7,
  external_ids: { imdb_id: "tt" + id }, release_dates: { results: [] }, seasons: [], genres: [], ...extra
});

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.includes("api.cloudflare.com")) {
    if (url.includes("/keys")) return json({ result: [], result_info: {} });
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
    if (scenario === "awards-partial" && key.includes(":awards:")) return json(storedAwards);
    return json({}, 404);
  }
  if (url.includes("aio.test")) {
    if (scenario === "aio-down") return json({}, 503);
    return url.includes("manifest") ? json({ id: "aio" }) : json({ streams: [] });
  }
  if (url.includes("/list/")) {
    if (scenario === "awards-partial" && url.includes("/list/3682")) return json({}, 500);
    return json({ items: [{ id: 777 }], total_pages: 1 });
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
