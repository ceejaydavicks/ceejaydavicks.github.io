/* GET /api/version — the current catalogue content version.

   A single integer, read straight from the settings table and bumped by every
   write that can change what the public pages show (add / edit / delete / pin
   from /admin, the same from the Telegram bot, a settings save, or a catalogue
   mirror sync that added rows).

   The public site asks for it first, then requests the feeds as
   `/api/videos?...&v=<version>`. Because the version is part of the feed's URL,
   a bump makes every copy of the old list unreachable — the browser's, the
   edge's 30-second entry and any intermediate proxy — without purging
   anything. That is what makes a fresh upload show up on the next page load
   instead of whenever a cache happens to expire.

   Deliberately never cached: it is the one thing that must always be current.
   It is a single indexed row, so the cost is a fraction of the query it
   protects.                                                                  */

import { ensureSchema, readCatalogueVersion } from "../_lib/db.js";
import { fail } from "../_lib/http.js";

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, max-age=0",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex"
};

export async function onRequestGet({ env }) {
  await ensureSchema(env);
  const version = await readCatalogueVersion(env);
  return new Response(JSON.stringify({ version }), { status: 200, headers: HEADERS });
}

export function onRequestPut() {
  return fail("Method not allowed", 405, { allow: "GET" });
}
