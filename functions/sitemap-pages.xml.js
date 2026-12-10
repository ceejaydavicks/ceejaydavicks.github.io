/* GET /sitemap-pages.xml — home, sections, categories, legal pages.
   ----------------------------------------------------------------------------
   The body is built by sitemapResponse in _lib/sitemap.js. This file is
   only a thin, named route so the static path keeps working even if the
   middleware's matcher is ever narrowed; the middleware answers first and
   handles every sitemap path in one place.

   Cache: one hour at the edge, keyed by the content version. */
import { sitemapPathMatch, sitemapResponse } from "./_lib/sitemap.js";

export async function onRequestGet({ request, env }) {
  return sitemapResponse(request, env, sitemapPathMatch(new URL(request.url).pathname));
}
