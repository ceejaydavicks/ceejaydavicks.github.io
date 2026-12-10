/* GET /watch/61-legs-up-dick-in   — a video's own page (readable address)
   GET /watch/61                   — same page, 301 to the readable address
   GET /watch/?v=61  /watch?v=61    — the address the site used before, 301
   GET /watch/                     — a page with no video: normal 404
   ----------------------------------------------------------------------------
   One canonical address per video: the id, then a slug of the title. Every
   other shape redirects to it with a 301, keeping the visitor's place. The
   static watch/index.html supplies the markup; this Function fills in the
   video's title, caption, card grid and head tags so the page is complete
   without JavaScript.
   ========================================================================== */

import { renderWatchHtml, renderWatchMissingHtml } from "../_lib/seo-page.js";
import { watchPath, watchTarget } from "../_lib/seo.js";
import { snapshotVideo } from "../_lib/catalogue-cache.js";

/* A 301 that is never cached by the browser or the edge: a stale permanent
   redirect is how an old deploy keeps serving an old address. */
function redirect(location) {
  return new Response(null, {
    status: 301,
    headers: { location, "cache-control": "no-cache" }
  });
}

async function staticWatchHtml(context) {
  try {
    const next = await context.next();
    if (next && next.ok) return next;
  } catch (error) {
    /* Fall through to the asset binding. */
  }
  try {
    if (context.env && context.env.ASSETS) {
      return await context.env.ASSETS.fetch(
        new Request(new URL("/watch/index.html", context.request.url))
      );
    }
  } catch (error) {
    /* Nothing else to serve. */
  }
  return null;
}

async function rowFor(env, id) {
  try {
    /* From the shared catalogue snapshot when the video is in it: a watch page
       then costs ZERO D1 reads instead of a primary-key lookup plus a separate
       settings read. `snapshotVideo` falls back to one indexed read for a row
       the snapshot does not carry (a just-uploaded video, inside the TTL).
       Drafts are returned as they are: the page then says the video is not
       available (and is marked noindex) instead of pretending it plays. */
    return await snapshotVideo(env, id);
  } catch (error) {
    return null;
  }
}

function canonicalRedirect(url, id, title) {
  const next = new URL(url.toString());
  next.pathname = watchPath(id, title);
  /* The old `?v=` parameter is part of the address being replaced. */
  next.searchParams.delete("v");
  return redirect(next.toString());
}

export async function onRequestGet(context) {
  const { env } = context;
  const url = new URL(context.request.url);

  /* /watch → /watch/ (one trailing slash, always). */
  if (url.pathname === "/watch") {
    const next = new URL(url.toString());
    next.pathname = "/watch/";
    return redirect(next.toString());
  }

  const target = watchTarget(url.pathname, url.searchParams);

  /* A watch URL with no video in it: serve the page as it is (its own script
     shows "not available"), never a redirect loop. */
  if (!target) {
    const response = await staticWatchHtml(context);
    return response || new Response("Not found", { status: 404 });
  }

  const row = await rowFor(env || {}, target.id);

  /* No row, or a row with nothing to play: the page says so, in its own HTML.
     A database that could not be reached is not the same thing — the page's
     script still has the catalogue — so the shell is sent untouched and the
     browser shows the video it already knows about. */
  if (!row || (!row.video_url && !row.embed_url && !row.embed_post)) {
    /* A draft's address is not the readable one either: redirect first, so a
       renamed or unpublished video never keeps an old address alive. */
    if (row) {
      const expectedDraft = watchPath(target.id, row.title);
      if (!target.canonical || target.legacy || url.pathname.replace(/\/$/, "") !== expectedDraft) {
        return canonicalRedirect(url, target.id, row.title);
      }
    }
    const response = await staticWatchHtml(context);
    if (!response || !response.ok) {
      return response || new Response("Not found", { status: 404 });
    }
    const html = await response.text();
    const body = await renderWatchMissingHtml(env || {}, url, html, target, row);
    const headers = new Headers(response.headers);
    headers.set("content-type", "text/html; charset=utf-8");
    headers.set("cache-control", "no-cache");
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.delete("etag");
    headers.delete("last-modified");
    return new Response(body, { status: 200, headers });
  }

  /* Every address that is not the readable one redirects to it, permanently:
     the old ?v= links, an id on its own, a wrong or stale slug, a stray
     query string. The target is derived from the title, so a renamed video
     simply moves to its new address. */
  const expected = watchPath(target.id, row.title);
  const pathDiffers = url.pathname.replace(/\/$/, "") !== expected;
  /* A query string is never part of a watch page's address. The one exception
     is the old ?v= link, which the middleware and this Function already answer
     with a redirect: a second one here would only add a hop. */
  const strayQuery = Boolean(url.search) && !target.legacy;
  if (pathDiffers || strayQuery) {
    return canonicalRedirect(url, target.id, row.title);
  }

  const response = await staticWatchHtml(context);
  if (!response || !response.ok) {
    return response || new Response("Not found", { status: 404 });
  }

  const html = await response.text();
  const body = await renderWatchHtml(env || {}, url, html, target, row);

  const headers = new Headers(response.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-cache");
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("etag");
  headers.delete("last-modified");
  headers.delete("content-disposition");

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
