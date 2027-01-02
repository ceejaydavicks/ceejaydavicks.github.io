/* ============================================================================
   Caching for the public JSON APIs (video list, video detail, settings).

   Two cache layers, both deliberately weak, because "a new video has to show
   up on the next page load" beats "the JSON must never touch D1":

   1. BROWSER — `Cache-Control: no-cache` plus a content ETag. That means
      "you may keep a copy, but you must ask me before using it". The browser
      sends `If-None-Match` on the next load; if nothing changed the Worker
      answers `304 Not Modified` (a few bytes instead of the whole list), and
      if anything changed it gets a fresh 200. There is deliberately NO
      `stale-while-revalidate`: that is what used to hand the browser a stale
      list without asking, so an upload from the admin panel never appeared.

   2. EDGE — `s-maxage` (shared caches only, never the browser). Entries are
      short-lived and are additionally keyed by the database's content version
      (`?v=<version>`), so an admin/Telegram write invalidates them immediately
      instead of waiting for them to expire.

   Every response body is a single JSON string, so the same ETag covers the
   edge entry and the browser's revalidation.                          */

export const FEED_VERSION = 2;

const SHARED_TTL = 30;

/* Browser: ask every time (cheap 304 when unchanged). Edge: at most 30s, and
   the URL carries the version so a write makes the entry unreachable. */
export const FEED_CACHE = `public, no-cache, s-maxage=${SHARED_TTL}`;
export const DETAIL_CACHE = `public, no-cache, s-maxage=${SHARED_TTL}`;
/* Settings carry the Live chat link and the three ad placements, so they share
   the same policy: revalidate in the browser, half a minute at the edge. */
export const SETTINGS_CACHE = `public, no-cache, s-maxage=${SHARED_TTL}`;

export function cacheApi() {
  try {
    return typeof caches !== "undefined" && caches.default ? caches.default : null;
  } catch (error) {
    return null;
  }
}

/* FNV-1a over the response body. Small, stable and synchronous: the same bytes
   always produce the same validator, so a revalidation is a real comparison. */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function bodyEtag(body) {
  return `W/"${fnv1a(body).toString(16)}-${body.length.toString(16)}"`;
}

/* Shared with /api/videos, which validates a body it built itself. Exported so
   there is one comparison rule in the codebase instead of two. */
export function ifNoneMatchMatches(header, etag) {
  if (!header) return false;
  const value = String(header);
  if (value.trim() === "*") return true;
  /* Compare weakly: `W/"abc"` and `"abc"` are the same representation. */
  const strip = (tag) => tag.trim().replace(/^W\//i, "");
  return value.split(",").some((tag) => strip(tag) === strip(etag));
}

/* Builds the JSON response for a cacheable public endpoint:

   - `json` is the exact body (a string) that is cached and validated
   - the ETag is derived from that body, so it changes only with the content
   - a matching `If-None-Match` short-circuits to a 304 with no body
   - only a 200 with a validator is written to `caches.default`

   `make()` may return a Response instead of a string (an error), in which case
   it is passed through untouched and never cached. */
export async function cachedJson(request, { cacheControl, make }) {
  const cacheKey = new Request(request.url, { method: "GET" });
  const cache = cacheApi();
  const ifNoneMatch = request.headers.get("if-none-match");

  /* The browser asked with the version it last saw. A 304 can be answered
     without touching D1 ONLY when the cached edge entry is byte-identical,
     which keeps the common "nothing changed" path at one tiny response. */
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const hitBody = await hit.clone().text();
        const etag = hit.headers.get("etag") || bodyEtag(hitBody);
        if (ifNoneMatchMatches(ifNoneMatch, etag)) {
          return new Response(null, {
            status: 304,
            headers: {
              etag,
              "cache-control": cacheControl,
              "x-content-type-options": "nosniff"
            }
          });
        }
        return hit;
      }
    } catch (error) {
      /* An unreadable cache must never fail the request. */
    }
  }

  const result = await make();
  if (!(result instanceof Response)) {
    const body = String(result);
    const etag = bodyEtag(body);
    if (ifNoneMatchMatches(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: { etag, "cache-control": cacheControl, "x-content-type-options": "nosniff" }
      });
    }
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": cacheControl,
        etag,
        "x-content-type-options": "nosniff"
      }
    });
  }

  /* A Response from make() is an error (or another short circuit): pass it on,
     never store it. */
  return result;
}

/* Drops ONE cached public response, by absolute URL. Used when a save must be
   visible immediately: the settings entry is keyed by the bare URL (no version
   in it), so nothing else would remove it before its s-maxage ran out. Costs
   one cache write per save and nothing at all per page view. */
export async function purgeCacheEntry(url) {
  const cache = cacheApi();
  if (!cache) return false;
  try {
    return await cache.delete(new Request(String(url), { method: "GET" }));
  } catch (error) {
    /* A cache that refuses the delete must never fail the save. */
    return false;
  }
}

/* Kept for any caller that needs a plain "make and maybe store" helper. */
export async function cachedResponse(request, make) {
  const cache = cacheApi();
  const cacheKey = new Request(request.url, { method: "GET" });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch (error) {
      /* Ignore a cache that is not readable here. */
    }
  }

  const response = await make();
  if (cache && response.status === 200) {
    try {
      await cache.put(cacheKey, response.clone());
    } catch (error) {
      /* A cache write must never fail the request. */
    }
  }
  return response;
}
