// Cloudflare's free plan allows 50 subrequests per request. fetch(), cache.match() and
// cache.put() share that quota, waitUntil() included, and every call past it throws.
// https://developers.cloudflare.com/workers/platform/limits/
export const SUBREQUEST_BUDGET = 45;

// `reserve` is what the request still needs to store its answer: optional lookups stop before it.
export function createSubrequestBudget(limit = SUBREQUEST_BUDGET, reserve = 0) {
  return {
    limit, reserve, used: 0,
    spend() { this.used += 1; },
    canSpend() { return this.used + this.reserve < this.limit; }
  };
}

export function countCacheCalls(cache, budget) {
  if (!cache) return cache;
  return {
    match: (...args) => { budget.spend(); return cache.match(...args); },
    put: (...args) => { budget.spend(); return cache.put(...args); }
  };
}

// Work without a budget (details, posters, debug) is not limited here.
export const canAfford = (health) => !health?.budget || health.budget.canSpend();
