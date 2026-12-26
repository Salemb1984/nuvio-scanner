import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { ADDON_VERSION, PREBUILT_KV_KEY, AWARDS_KV_KEY } from "../src/shared/constants.mjs";
import { releaseDay } from "../src/shared/calendar.mjs";

function makeMockKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key, opts) {
      if (!store.has(key)) return null;
      const val = store.get(key);
      if (opts?.type === "json") return typeof val === "string" ? JSON.parse(val) : val;
      return typeof val === "string" ? val : JSON.stringify(val);
    },
    async put(key, val) {
      store.set(key, val);
    },
    async list({ prefix = "" } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys };
    }
  };
}

const mockCtx = { waitUntil() {} };

test("GET /manifest.json returns valid v9.4.22 manifest with Early Releases catalogs", async () => {
  const req = new Request("https://nuvio-s.example/manifest.json", {
    headers: { "User-Agent": "iPad" }
  });
  const res = await worker.fetch(req, {}, mockCtx);
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("X-Request-Id"));
  const doc = await res.json();
  assert.equal(doc.version, ADDON_VERSION);
  assert.ok(doc.catalogs.some((c) => c.id === "mov-early"));
  assert.ok(doc.catalogs.some((c) => c.id === "tv-early"));
});

test("CORS advertises GET, HEAD, OPTIONS and rejects POST with 405", async () => {
  const optRes = await worker.fetch(new Request("https://nuvio-s.example/manifest.json", { method: "OPTIONS" }), {}, mockCtx);
  assert.equal(optRes.status, 200);
  assert.equal(optRes.headers.get("Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS");

  const postRes = await worker.fetch(new Request("https://nuvio-s.example/manifest.json", { method: "POST" }), {}, mockCtx);
  assert.equal(postRes.status, 405);
});

test("HEAD requests are handled early without triggering heavy routes", async () => {
  const headManifest = await worker.fetch(new Request("https://nuvio-s.example/manifest.json", { method: "HEAD" }), {}, mockCtx);
  assert.equal(headManifest.status, 200);

  const headCatalog = await worker.fetch(new Request("https://nuvio-s.example/catalog/movie/mov-popular.json", { method: "HEAD" }), {}, mockCtx);
  assert.equal(headCatalog.status, 405);
});

test("/status enforces STATUS_KEY authentication", async () => {
  const noKeyRes = await worker.fetch(new Request("https://nuvio-s.example/status"), {}, mockCtx);
  assert.equal(noKeyRes.status, 403);

  const badKeyRes = await worker.fetch(
    new Request("https://nuvio-s.example/status", { headers: { "X-Status-Key": "wrong" } }),
    { STATUS_KEY: "secret-123" },
    mockCtx
  );
  assert.equal(badKeyRes.status, 401);

  const okRes = await worker.fetch(
    new Request("https://nuvio-s.example/status", { headers: { "X-Status-Key": "secret-123" } }),
    { STATUS_KEY: "secret-123", TMDB_API_KEY: "dummy", EARLY_KV: makeMockKv() },
    mockCtx
  );
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.version, ADDON_VERSION);
  assert.ok(body.diagnostics);
  assert.equal(body.persistentMetrics.responseConsistent, null);
});

test("Prebuilt KV catalog fast-path serves iPad JPEG URLs & Arabic overview with zero TMDB calls", async () => {
  const today = releaseDay();
  const mockKv = makeMockKv({
    [AWARDS_KV_KEY]: { version: 1, oscarIds: [597], otherAwardIds: [], updatedAt: new Date().toISOString() },
    [PREBUILT_KV_KEY]: {
      schema: 1,
      version: ADDON_VERSION,
      day: today,
      generatedAt: new Date().toISOString(),
      catalogs: {
        "movie:mov-trending": [
          {
            id: "tt0114709",
            type: "movie",
            name: "Toy Story",
            posterPath: "/uXDfjJbdP4ijW5hWSBrPrlKpxab.jpg",
            label: "أوسكار",
            color: "d97706",
            imdbRating: "8.0",
            releaseInfo: "1995",
            overview: "وصف عربي تجريبي",
            isDynamic: false
          }
        ]
      }
    }
  });

  const env = { TMDB_API_KEY: "unused-in-prebuilt", EARLY_KV: mockKv };
  const req = new Request("https://nuvio-s.example/catalog/movie/mov-trending.json", {
    headers: { "User-Agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)" }
  });
  const res = await worker.fetch(req, env, mockCtx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-Nuvio-Source"), "prebuilt-kv");
  assert.equal(res.headers.get("X-Nuvio-Format"), "jpeg");

  const doc = await res.json();
  assert.equal(doc.metas.length, 1);
  assert.equal(doc.metas[0].name, "Toy Story");
  assert.ok(doc.metas[0].poster.includes("/p11/342/d97706/"));
  assert.ok(doc.metas[0].description.includes("وصف عربي تجريبي"));
});
