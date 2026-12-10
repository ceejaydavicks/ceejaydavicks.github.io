/* GET /sitemap-pages.xml — every page that is not a video.
   ----------------------------------------------------------------------------
   Home, Shorts, Movies, Library, every category page and the three legal pages.
   No query strings beyond the site's own `?view=` / `?category=` addresses, and
   no dates (see _lib/sitemap.js — the no-dates guard refuses to serve a sitemap
   that has one).

   Cache: one hour at the edge, keyed by the content version, so a new category
   appears as soon as the video that introduced it does. */
import { sitemapPagesResponse } from "./_lib/sitemap.js";

export async function onRequestGet({ request, env }) {
  return sitemapPagesResponse(request, env);
}
