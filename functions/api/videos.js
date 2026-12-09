/* GET  /api/videos                    – public list (lean, 24 per page)
   GET  /api/videos?all=1             – admin list (all rows, includes drafts)
   POST /api/videos                   – admin create

   Cache policy (see ../_lib/edge-cache.js): the browser revalidates every
   time (`no-cache` + ETag → a 304 when nothing changed), the edge keeps the
   body for at most 30 seconds, and the client appends `?v=<content version>`
   so a write from /admin or the Telegram bot makes every older copy
   unreachable instead of waiting for an expiry.

   Clients add `?shape=nodates2` purely as an extra cache-key marker so a
   response written by an older deploy (which still contained created_at) can
   never be served again.

   Mirroring the bot catalogue used to run *inside* this request: an upstream
   fetch with a 6s timeout plus two D1 reads per row. A slow/unreachable bot
   feed therefore made every page load slow (and could exceed the client's
   timeout). It now runs in the background, so it can never hold up a response.
*/

import { isAdminRequest } from "../_lib/auth.js";
import { embedThumbnail, syncBotCatalogue } from "../_lib/catalogue.js";
import {
  bumpCatalogueVersion,
  ensureSchema,
  insertVideo,
  listPublishedCardVideos,
  listVideos,
  publicVideo
} from "../_lib/db.js";
import { cachedJson, FEED_CACHE } from "../_lib/edge-cache.js";
import { fail, methodNotAllowed, toInt } from "../_lib/http.js";
import { validateVideoInput } from "../_lib/validate.js";

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 100;
const MAX_OFFSET = 100000;

function clamp(value, fallback, min, max) {
  const n = toInt(value, fallback);
  return Math.min(max, Math.max(min, n));
}

/* Best-effort background mirror. It is throttled to once a minute inside
   syncBotCatalogue and can never reject into the request path. A sync that
   actually added rows bumps the content version, because those rows are new
   public videos. */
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
  await ensureSchema(env);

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

  const limit = clamp(url.searchParams.get("limit"), DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = clamp(url.searchParams.get("offset"), 0, 0, MAX_OFFSET);

  return cachedJson(request, {
    cacheControl: FEED_CACHE,
    make: async () => {
      scheduleBotSync(context);
      const { videos, total } = await listPublishedCardVideos(env, { limit, offset });
      /* Belt and braces: no upload date (created_at / date / updated_at) is
         ever serialised into a public list response. */
      const publicRows = videos.map(publicVideo);
      return JSON.stringify({
        videos: publicRows,
        total,
        limit,
        offset,
        hasMore: offset + videos.length < total
      });
    }
  });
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
     row look like it already had a saved picture.

     A pasted iframe code is the same thing as an embed link and is asked for
     its thumbnail too. A Telegram post has none to fetch, so it stays a
     "needs thumbnail" row until the admin uploads a picture. */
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
