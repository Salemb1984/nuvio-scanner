// The resolved titles of one catalog page, kept in a single edge-cache document. One read and one
// write per page: a document per title cost 40 of the 50 subrequests a request may make.
const HINTS_TTL_SEC = 86400;
const MAX_TTL_SEC = 7 * 86400;

export function buildListItemsKey(origin, version, mediaType, catalogId, page, params = {}) {
  const u = new URL(`${origin}/__list-items-v1/${version}/${encodeURIComponent(mediaType)}/${encodeURIComponent(catalogId)}/${page}`);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, String(v));
  return new Request(u.toString(), { method: "GET" });
}

// `seasons` remembers which season a series needed, so that a refresh can ask for the details and
// that season in one request. `names` keeps the names that took a separate lookup.
export async function readListItems(response, nowMs = Date.now()) {
  const doc = await response?.json().catch(() => null);
  const items = Object.entries(doc?.items || {}).filter(([, item]) => item?.expiresAt > nowMs);
  return { items: Object.fromEntries(items), seasons: { ...doc?.seasons }, names: { ...doc?.names } };
}

export function buildListItemsResponse({ items, seasons, names }, nowMs = Date.now()) {
  const longest = Math.max(0, ...Object.values(items).map((item) => (item.expiresAt - nowMs) / 1000));
  const maxAge = Math.min(MAX_TTL_SEC, Math.max(HINTS_TTL_SEC, Math.ceil(longest)));
  return new Response(JSON.stringify({ items, seasons, names }), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${maxAge}` }
  });
}
