/* GET /            — the home page (and every section / category view)
   GET /index.html  — the same page, served on its own URL (no redirect)
   ----------------------------------------------------------------------------
   The home page is a static file with a JavaScript feed. This Function throws
   the feed into the HTML at the edge, newest first, so a visitor without
   JavaScript — and every crawler — sees real cards with real links:

     /                    24 cards, an <h1>, WebSite JSON-LD
     /?view=shorts        24 Shorts
     /?view=movies        24 Movies
     /?view=library       24 of the whole library
     /?category=<tag>     24 cards of that category

   The browser then renders its own (shuffled) grid over the top in the same
   markup, so the page looks and behaves exactly as it did before. Nothing is
   served to a crawler that is not also served to a visitor.

   Search results and filtered/sorted views are rendered normally but marked
   noindex: they are the same page with a filter, not new content.
   ========================================================================== */

import { isSearchNoindex, renderListHtml } from "./_lib/seo-page.js";

async function staticHtml(context, path) {
  try {
    const next = await context.next();
    if (next && next.ok && /text\/html/i.test(next.headers.get("content-type") || "")) return next;
  } catch (error) {
    /* Fall through to the asset binding. */
  }
  try {
    if (context.env && context.env.ASSETS) {
      return await context.env.ASSETS.fetch(
        new Request(new URL(path, context.request.url))
      );
    }
  } catch (error) {
    /* Nothing else to serve. */
  }
  return null;
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const response = await staticHtml(context, "/index.html");
  if (!response || !response.ok) {
    return response || new Response("Not found", { status: 404 });
  }

  const html = await response.text();
  const body = await renderListHtml(context.env || {}, url, html);

  const headers = new Headers(response.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-cache");
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("etag");
  headers.delete("last-modified");
  if (isSearchNoindex(url)) headers.set("x-robots-tag", "noindex, nofollow");

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
