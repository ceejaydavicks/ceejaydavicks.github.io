/* ============================================================================
   REQUEST GUARDS — stop a bot from spending the day's D1 rows.
   ----------------------------------------------------------------------------
   The daily rows-read is consumed by REQUESTS, and most of those requests are
   not people: a crawler working through 423 watch pages, a "monitoring"
   service, a scraper, or a broken client retry loop. Two cheap guards, both
   using the Cache API (no new bindings, no KV, no Durable Objects):

   1. RATE LIMIT, per IP per route family, per minute. Over the limit the
      answer is 429 with Retry-After and NO D1 read at all — the cheapest
      possible response is also the one the offender gets.

      The counter is a small JSON document in the edge cache. `caches.default`
      is per-data-centre, so the limit is "per IP per edge location", which is
      the right granularity here: it is a read-amplification guard, not a
      security boundary. A request that costs zero D1 reads (a cache hit) never
      increments anything.

   2. STALE-ON-LIMIT. When D1 answers "limit exceeded" (or is otherwise
      refusing), the last good cached copy is served with a short
      `Warning: 110` header instead of an error. Only when no copy exists does
      the visitor see a friendly retry message.

   Nothing here stores personal data: the counter key is a hash of the IP plus
   the route family, and it expires in a minute.
   ========================================================================== */

import { cacheApi } from "./edge-cache.js";

/* Requests per IP per minute, by route family. Deliberately generous for a
   person (one page load is ~3 requests) and tight for a loop. */
const LIMITS = {
  /* The catalogue, the version, settings: every page load needs these three. */
  feed: 90,
  /* Sitemap files: Google fetches the index + 4 children; a crawler in a loop
     is exactly what this must stop. */
  sitemap: 20,
  /* A rendered page: home, category, watch. */
  page: 60,
  /* Everything else under /api/ (uploads, admin writes) falls back to this. */
  api: 120
};

/** The route family for a path, or "" for paths that are not guarded. */
export function guardFamily(pathname) {
  const path = String(pathname || "");
  /* Every sitemap file, including the numbered ones:
       /sitemap.xml, /sitemap-pages.xml, /sitemap-videos-1.xml,
       /sitemap-video-details-1.xml, and the retired /sitemaps.xml. */
  if (/^\/sitemaps?(-[a-z-]+)*(-\d+)?\.xml$/.test(path) || path.startsWith("/sitemaps/")) {
    return "sitemap";
  }
  if (path.startsWith("/api/sitemap-report")) return "api";
  if (path.startsWith("/api/media/")) return ""; /* bytes, not rows */
  if (path === "/api/videos" || path.startsWith("/api/videos/") || path === "/api/version" || path === "/api/settings") {
    return "feed";
  }
  if (path.startsWith("/api/")) return "api";
  if (path === "/" || path === "/index.html" || path.startsWith("/watch")) return "page";
  return "";
}

/** A stable, non-reversible key. The IP itself is never stored. */
async function ipKey(ip) {
  try {
    const data = new TextEncoder().encode(String(ip || "unknown"));
    const digest = await crypto.subtle.digest("SHA-256", data);
    return [...new Uint8Array(digest)]
      .slice(0, 8)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch (error) {
    /* No crypto.subtle (unlikely): fall back to a cheap fold. Still no IP. */
    let hash = 0;
    const text = String(ip || "unknown");
    for (let i = 0; i < text.length; i += 1) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
    return `f${(hash >>> 0).toString(16)}`;
  }
}

function minuteBucket() {
  return Math.floor(Date.now() / 60000);
}

/**
 * Counts one hit for this IP + family and returns the decision.
 *
 * @returns {Promise<{allowed:boolean, remaining:number, retryAfter:number, limit:number}>}
 */
export async function takeRateLimit(ip, family) {
  const limit = LIMITS[family];
  if (!limit) return { allowed: true, remaining: 0, retryAfter: 0, limit: 0 };

  const cache = cacheApi();
  /* No cache available (local development): the limit cannot be counted, so
     it must not block anything. */
  if (!cache) return { allowed: true, remaining: limit, retryAfter: 0, limit };

  const bucket = minuteBucket();
  const key = new Request(
    `https://bootymansion.com/__rl/${family}/${await ipKey(ip)}/${bucket}`,
    { method: "GET" }
  );

  let count = 0;
  try {
    const hit = await cache.match(key);
    if (hit) count = Number(await hit.text()) || 0;
  } catch (error) {
    /* An unreadable counter must not block a real visitor. */
    return { allowed: true, remaining: limit, retryAfter: 0, limit };
  }

  if (count >= limit) {
    return { allowed: false, remaining: 0, retryAfter: 60 - (Date.now() % 60000) / 1000, limit };
  }

  try {
    await cache.put(
      key,
      new Response(String(count + 1), {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          /* A hair over a minute so a bucket never outlives its window. */
          "cache-control": "public, max-age=70"
        }
      })
    );
  } catch (error) {
    /* A cache write must never fail the request. */
  }

  return { allowed: true, remaining: limit - count - 1, retryAfter: 0, limit };
}

/** The 429 body. Tiny, cached by the client, and it never touches D1. */
export function rateLimited(retryAfter) {
  const seconds = Math.max(1, Math.ceil(Number(retryAfter) || 60));
  return new Response(
    JSON.stringify({
      error: "Too many requests. Please slow down.",
      retryAfter: seconds
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": String(seconds),
        "x-robots-tag": "noindex"
      }
    }
  );
}

/* ---- stale-on-limit ----------------------------------------------------- */

/* Last good body per route family, kept for when D1 refuses. This is a
   different cache entry from the snapshot: it stores the FINAL response body
   (JSON or HTML), so it can be replayed byte for byte. */
const STALE_PREFIX = "https://bootymansion.com/__stale";

function staleKey(pathname) {
  return new Request(`${STALE_PREFIX}${pathname}`, { method: "GET" });
}

/** True when a D1 error means "the account's daily limit is gone". */
export function isLimitError(error) {
  const text = String((error && error.message) || error || "");
  return /exceeded|daily limit|quota|too many (?:requests|rows)|D1_ERROR.*(?:limit|exceed)/i.test(text);
}

/** Stores a good response so a later limit failure has something to serve. */
export async function rememberGoodResponse(pathname, response) {
  if (!response || response.status !== 200) return;
  const cache = cacheApi();
  if (!cache) return;
  const copy = response.clone();
  try {
    await cache.put(
      staleKey(pathname),
      new Response(copy.body, {
        status: 200,
        headers: new Headers({
          ...Object.fromEntries(copy.headers),
          "cache-control": "public, max-age=900",
          "x-served-stale": "0"
        })
      })
    );
  } catch (error) {
    /* Best effort. */
  }
}

/**
 * The last good copy of `pathname`, marked as stale, or null.
 * `Warning: 110` is the standard "Response is stale" header, so the situation
 * is visible in the network tab without lying to the client about freshness.
 */
export async function staleResponse(pathname) {
  const cache = cacheApi();
  if (!cache) return null;
  try {
    const hit = await cache.match(staleKey(pathname));
    if (!hit) return null;
    const body = await hit.text();
    if (!body) return null;
    const headers = new Headers(hit.headers);
    headers.set("cache-control", "no-store");
    headers.set("warning", '110 - "Response is Stale"');
    headers.set("x-served-stale", "1");
    headers.delete("content-length");
    return new Response(body, { status: 200, headers });
  } catch (error) {
    return null;
  }
}
