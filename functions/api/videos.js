/* GET  /api/videos                    – public list (lean, 24 per page)
   GET  /api/videos?all=1             – admin list (all rows, includes drafts)
   POST /api/videos                   – admin create

   Cache policy (see ../_lib/edge-cache.js): the browser revalidates every
   time (`no-cache` + ETag → a 304 when nothing changed), the edge keeps the
   body for at most 30 seconds, and the client appends `?v=<content version>`
   so a write from /admin or the Telegram bot makes every older copy
   unreachable instead of waiting for an expiry.

   WHERE THE ROWS COME FROM
   ------------------------
   The public list is served from the shared catalogue snapshot
   (../_lib/catalogue-cache.js), which is read from D1 at most once per cache
   TTL and then answered from the edge cache. A page view that used to cost a
   COUNT over the whole table plus a 24-row scan now costs ZERO D1 reads.

   The list is also the biggest single consumer of the D1 free tier, because
   the browser asks for it on every page load (and used to ask for it 18
   times). Both of those are fixed here: the body is cached, and a revalidation
   (`If-None-Match`) is answered from the content version without reading D1 at
   all.

   Clients add `?shape=nodates2` purely as an extra cache-key marker so a
   response written by an older deploy (which still contained created_at) can
   never be served again.

   Mirroring the bot catalogue used to run *inside* this request: an upstream
   fetch with a 6s timeout plus two D1 reads per row. A slow/unreachable bot
   feed therefore made every page load slow, and the per-row reads were a
   large part of this account's daily rows-read. It now runs in the background,
   at most once every ten minutes, and its lookups are batched.
*/

import { isAdminRequest } from "../_lib/auth.js";
import { embedThumbnail, syncBotCatalogue } from "../_lib/catalogue.js";
import { readCatalogueSnapshot } from "../_lib/catalogue-cache.js";
import {
  bumpCatalogueVersion,
  ensureSchema,
  insertVideo,
  listVideos
} from "../_lib/db.js";
import { bodyEtag, cacheApi, FEED_CACHE, ifNoneMatchMatches } from "../_lib/edge-cache.js";
import { fail, methodNotAllowed, toInt } from "../_lib/http.js";
import { validateVideoInput } from "../_lib/validate.js";

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 100;
/* The catalogue endpoint's own ceiling. The browser asks for the whole
   catalogue in one request; this is the largest page it may ask for, and it
   matches the snapshot's row ceiling (SNAPSHOT_MAX_ROWS) so one request can
   always serve it.

   It used to be 500, so a catalogue of 781 rows took THREE round trips before
   the home page had its list — and every upload pushed that boundary closer.
   One request is one round trip on a phone, whatever the catalogue size, and
   the ceiling still keeps the body inside the edge cache's per-key limit. */
const MAX_LIST_LIMIT = 1500;
const MAX_OFFSET = 100000;

/* The fields a card shows, and nothing else. Built from the snapshot instead of
   a second query.

   EVERY EMPTY VALUE IS OMITTED. A row used to spend bytes on `"embed_type":""`
   and `"featured":0`, which is a fifth of the payload on a catalogue where
   most rows are a plain upload, and it is the payload a phone on a slow
   connection has to download before it can show a card. A missing field is
   `undefined` on the client, which is exactly what an empty one decoded to:
   both clients already read these through `clean()` / `Boolean()`, and
   `has_thumb` is deliberately always present because `watch.js` uses it to
   tell a lean card row from a full detail row. */
function cardOf(row) {
  const thumb = String(row.thumbnail_url || "");
  const card = {
    id: row.id,
    title: row.title,
    thumbnail_url: row.thumbnail_url,
    has_thumb: thumb && thumb !== "/assets/embed-placeholder.webp" ? 1 : 0,
    duration_seconds: row.duration_seconds,
    views: row.views,
    orientation: row.orientation
  };
  /* Only when the seconds are missing: the clients format a duration from
     `duration_seconds` themselves, so this is a fallback, not a field. */
  if (!row.duration_seconds && row.duration) card.duration = row.duration;
  if (row.embed_type) card.embed_type = row.embed_type;
  if (row.embed_post) card.embed_post = row.embed_post;
  if (row.tag) card.tag = row.tag;
  if (row.tags) card.tags = row.tags;
  if (row.featured) card.featured = row.featured;
  if (row.pinned) card.pinned = row.pinned;
  return card;
}

function clamp(value, fallback, min, max) {
  const n = toInt(value, fallback);
  return Math.min(max, Math.max(min, n));
}

/* Best-effort background mirror. It is throttled inside syncBotCatalogue (ten
   minutes) and can never reject into the request path. A sync that actually
   added rows bumps the content version, because those rows are new public
   videos. */
function scheduleBotSync(context) {
  const work = syncBotCatalogue(context.env)
    .then((result) => {
      if (result && result.added > 0) return bumpCatalogueVersion(context.env);
      return null;
    })
    .catch(() => ({}));
  if (typeof context.waitUntil === "function") context.waitUntil(work);
}

export async function onRequestGet(context) {
  const { request, env } = context;

  const url = new URL(request.url);
  const wantsAll = url.searchParams.get("all") === "1";
  if (wantsAll && !(await isAdminRequest(context))) {
    return fail("Unauthorized", 401);
  }

  /* Admin wants the whole table with every column, immediately, uncached.
     Mirroring the bot catalogue used to be awaited here: a 6s upstream fetch
     plus one D1 read per row held the whole admin page hostage on every load.
     It now runs in the background, exactly like the public feed does. */
  if (wantsAll) {
    scheduleBotSync(context);
    const videos = await listVideos(env);
    return new Response(JSON.stringify({ videos }), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff"
      }
    });
  }

  const limit = clamp(url.searchParams.get("limit"), DEFAULT_LIMIT, 1, MAX_LIST_LIMIT);
  const offset = clamp(url.searchParams.get("offset"), 0, 0, MAX_OFFSET);

  /* The snapshot is the only D1 read on a cold edge, and it is shared by the
     home page, the watch page, the sitemaps and settings. */
  let snapshot;
  try {
    /* Ask for one page, not the whole table. `offset + limit` rows is enough
       to answer this request, and on a cold edge that turns a 423-row read into
       a 25-row one. The full snapshot is still what gets cached by the routes
       that need it (sitemaps, the browser's shuffle). */
    snapshot = await readCatalogueSnapshot(env, {
      withSettings: false,
      want: limit,
      offset
    });
  } catch (error) {
    /* D1 refused and there is no stale copy: an empty body would tell the
       browser the site has no videos. Say so plainly and let the client retry
       (assets/catalogue.js retries on a 5xx and shows "Tap to retry"). */
    return fail("The catalogue is temporarily unavailable. Please retry.", 503, {
      "retry-after": "60"
    });
  }

  const rows = snapshot.rows || [];
  const total = Number(snapshot.total) || rows.length;
  /* The snapshot may already have been read AT this offset (a narrow read), in
     which case rows start at the page the caller asked for. A full snapshot
     starts at 0 and is sliced here. Checking the first row's position is
     cheaper and clearer than tracking which mode produced this snapshot. */
  const alreadyOffset = snapshot.offset === offset;
  const page = (alreadyOffset ? rows.slice(0, limit) : rows.slice(offset, offset + limit)).map(cardOf);
  const body = JSON.stringify({
    videos: page,
    total,
    limit,
    offset,
    hasMore: offset + page.length < total
  });

  /* THE VALIDATOR MUST FOLLOW THE BODY, NOT THE CONTENT VERSION.

     This used to be `W/"feed-<version>-<limit>-<offset>-<stale>"`, which is a
     function of what was ASKED FOR and of a version that only changes when a
     video is added, removed or edited — not of what was SERVED. So when a bug
     in the catalogue snapshot was fixed, the body changed from 24 videos to
     all 424 while the version stayed at 88 and the ETag stayed byte-identical.
     Every returning visitor sent If-None-Match, got `304 Not Modified`, and
     kept the broken 24-video list in their browser indefinitely: the fix was
     live on the server and invisible to the people who had already seen the
     bug.

     A validator has to change whenever the bytes change. The edge stores this
     exact body under this exact URL (see the cache write below), so hashing
     140 KB is one pass over memory already in hand, and it buys a correctness
     guarantee that no future deploy can quietly break again. */
  const etag = bodyEtag(body);
  const cache = cacheApi();

  /* Compare weakly, so `W/"x"`, `"x"` and a comma-separated list all match —
     the same rule _lib/edge-cache.js already applies to every other endpoint. */
  if (ifNoneMatchMatches(request.headers.get("if-none-match"), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        "cache-control": snapshot.stale ? "no-store" : FEED_CACHE,
        "x-content-type-options": "nosniff"
      }
    });
  }

  const key = new Request(request.url, { method: "GET" });
  if (!snapshot.stale && cache) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        const out = new Response(hit.body, hit);
        out.headers.set("x-edge-cache", "HIT");
        return out;
      }
    } catch (error) {
      /* An unreadable cache must never fail the request. */
    }
  }

  const response = new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": snapshot.stale ? "no-store" : FEED_CACHE,
      etag,
      /* Where this body came from: MEMORY (this data centre's isolate),
         HIT (this data centre's Cache API), MISS (D1 was read). Named so a
         curl shows whether the cache is doing its job. */
      "x-edge-cache": snapshot.stale ? "STALE" : snapshot.edge || "MISS",
      "x-content-type-options": "nosniff"
    }
  });

  /* Stale data is never stored: it exists because D1 refused, and the moment
     D1 recovers the next request must go and look. */
  if (!snapshot.stale && cache && rows.length) {
    try {
      await cache.put(key, response.clone());
    } catch (error) {
      /* A cache write must never fail the request. */
    }
  }
  return response;
}

export async function onRequestPost({ request, env }) {
  if (!(await isAdminRequest({ request, env }))) return fail("Unauthorized", 401);

  let body;
  try {
    body = await request.json();
  } catch (error) {
    return fail("Invalid JSON body");
  }

  const parsed = validateVideoInput(body, { requireSource: true });
  if (parsed.error) return fail(parsed.error, 422);

  await ensureSchema(env);

  /* A new upload never becomes the featured video on its own: the panel's
     "Set as featured" button is the only thing that pins one. */
  parsed.values.featured = 0;
  parsed.values.pinned = 0;

  /* An embed link brings its own thumbnail (YouTube, Vimeo). A host with no
     official thumbnail stays empty: that is a real "needs thumbnail" row, so
     the admin can offer an upload and the public site can use its lightweight
     first-frame fallback. Writing the logo placeholder here would make the
     row look like it already had a saved picture. */
  const frameEmbed =
    parsed.values.embed_type === "telegram" ? "" : parsed.values.embed_url;
  if (!parsed.values.thumbnail_url && frameEmbed) {
    const official = await embedThumbnail(frameEmbed);
    if (official) {
      parsed.values.thumbnail_url = official;
      parsed.values.thumb_source = "embed";
    }
  }

  /* The version changes BEFORE the row, so a page that reloads in between can
     only ever see the new version without the row (and refetch), never the old
     version whose cached list is missing it. */
  await bumpCatalogueVersion(env);
  const video = await insertVideo(env, parsed.values);
  return Response.json({ video }, { status: 201, headers: { "cache-control": "no-store" } });
}

export function onRequestPut() {
  return methodNotAllowed(["GET", "POST"]);
}
