/* ============================================================================
   EDGE CACHE — one place that knows what Cloudflare will actually store.
   ----------------------------------------------------------------------------
   Two Cloudflare behaviours caused the D1 bill to stay high after the last
   change, and both are silent:

   1. s-maxage does NOT cache a Function's response at the edge. Cloudflare only
      CDN-caches static assets and fetch() subrequests. A response built by a
      Pages Function is DYNAMIC no matter what Cache-Control says. The only
      edge cache available to a Function is the Cache API (caches.default).

   2. caches.default.match() HONOURS Cache-Control. An entry stored with
      `no-cache` is returned by match() with its age reset — i.e. every lookup
      looks like a fresh miss, forever. Our sitemaps were stored with
      `public, no-cache, s-maxage=3600`, so the sitemap cache never hit and
      every crawler fetch re-read the whole catalogue.

   So: whatever we put() must carry `public, max-age=N` (no no-cache,
   no s-maxage-only), and that header is what match() measures the age against.
   The header a BROWSER sees is set separately when the response is returned.

   Everything here fails soft: a cache problem must never fail a request, and
   every stored response comes back with x-edge-cache: HIT so the behaviour is
   visible from curl instead of guessed at.
   ========================================================================== */

import { cacheApi } from "./edge-cache.js";

const CACHE_ORIGIN = "https://bootymansion.com";

/** Only GET 200s without a body-part or a cookie are safe to store. */
function isStorable(response) {
  if (!response || response.status !== 200) return false;
  if (response.headers.has("set-cookie")) return false;
  if (response.headers.get("vary") === "*") return false;
  return true;
}

/**
 * A cache key that ignores headers and cookies: the same URL is the same entry
 * for every visitor, which is what keeps the hit rate up.
 */
export function cacheKey(path) {
  const url = path.startsWith("http") ? path : `${CACHE_ORIGIN}${path}`;
  return new Request(url, { method: "GET" });
}

/**
 * Looks an entry up.
 * @returns {Promise<Response|null>} a fresh Response marked x-edge-cache: HIT
 */
export async function edgeGet(path) {
  const cache = cacheApi();
  if (!cache) return null;
  try {
    const hit = await cache.match(cacheKey(path));
    if (!hit) return null;
    const out = new Response(hit.body, hit);
    out.headers.set("x-edge-cache", "HIT");
    return out;
  } catch (error) {
    return null;
  }
}

/**
 * Stores a copy with a policy the Cache API will actually honour.
 *
 * @param {string} path cache key path
 * @param {Response} response the response to store (it is cloned)
 * @param {number} ttlSeconds lifetime for the EDGE copy; also the max age
 *   `match()` will consider fresh
 */
export async function edgePut(path, response, ttlSeconds) {
  const cache = cacheApi();
  if (!cache || !isStorable(response)) return false;
  try {
    const headers = new Headers(response.headers);
    /* The one directive that matters for caches.default. Not no-cache, not
       s-maxage-only: those make match() return the entry as stale. */
    headers.set("cache-control", `public, max-age=${Math.max(1, Math.round(ttlSeconds))}`);
    await cache.put(
      cacheKey(path),
      new Response(await response.clone().text(), { status: 200, headers })
    );
    return true;
  } catch (error) {
    /* Too large, uncacheable, or a cache outage: never fail the request. */
    return false;
  }
}

/**
 * Marks a response as an edge MISS. Purely diagnostic, so a curl -I tells you
 * whether the Cache API is doing its job.
 */
export function markMiss(response) {
  if (!response || !response.headers) return response;
  try {
    const out = new Response(response.body, response);
    out.headers.set("x-edge-cache", "MISS");
    return out;
  } catch (error) {
    return response;
  }
}
