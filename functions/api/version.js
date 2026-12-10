/* GET /api/version — the current catalogue content version.

   A single integer, bumped by every write that can change what the public
   pages show (add / edit / delete / pin from /admin, the same from the Telegram
   bot, a settings save, or a catalogue mirror sync that added rows).

   The public site asks for it first, then requests the feeds as
   `/api/videos?...&v=<version>`. Because the version is part of the feed's URL,
   a bump makes every copy of the old list unreachable — the browser's, the
   edge's 30-second entry and any intermediate proxy — without purging
   anything. That is what makes a fresh upload show up on the next page load
   instead of whenever a cache happens to expire.

   READ COST
   ---------
   This used to read D1 on every single page load: 1 row, but one row times
   every visitor on a route the browser always calls. The value is now cached
   for TEN SECONDS at the edge and in the isolate, and a bump deletes that
   cache entry, so:
     - a normal page load costs ZERO D1 reads
     - an upload is visible immediately (the bump clears the cache)
     - the worst case, if a bump were ever missed, is 10 seconds

   The response still says `no-store` to the BROWSER: the version is the one
   value that must never be answered from a visitor's own disk cache, or a
   returning visitor would never see a change. The edge cache above is a
   deliberate, bounded exception.
   --------------------------------------------------------------------------- */

import { readCatalogueVersion } from "../_lib/db.js";
import { fail } from "../_lib/http.js";

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, max-age=0",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex"
};

export async function onRequestGet({ env }) {
  /* Deliberately not forced fresh: the edge copy is at most 10 seconds old and
     a write deletes it, so forcing a D1 read here would put the cost back on
     every page load. */
  let version = 1;
  try {
    version = await readCatalogueVersion(env);
  } catch (error) {
    /* A database that is refusing reads must not break every page: the client
       treats a failed version request as "no version" and still asks for the
       feed, which has its own stale fallback. */
    return fail("The catalogue is temporarily unavailable.", 503, { "retry-after": "30" });
  }
  return new Response(JSON.stringify({ version }), { status: 200, headers: HEADERS });
}

export function onRequestPut() {
  return fail("Method not allowed", 405, { allow: "GET" });
}
