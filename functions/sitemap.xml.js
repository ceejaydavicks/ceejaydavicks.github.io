/* GET /sitemap.xml — the sitemap index.
   ----------------------------------------------------------------------------
   The one address a crawler is given (it is the "Sitemap:" line in robots.txt).
   It lists:

     /sitemap-pages.xml                 the front door, the sections, the legal
                                        pages and every category
     /sitemap-videos-1.xml …            one entry per public watch page, 5,000
                                        per file
     /sitemap-video-details-1.xml …     the same pages with the Google video
                                        extension

   All the work lives in _lib/sitemap.js: the catalogue read, the "is this video
   listable" rules, the escaping, the no-dates guard and the versioned edge
   cache. This file is only the route.

   Cache: at most one hour at the edge, keyed by the database's content version,
   so an upload, edit or deletion is visible at once rather than at the end of
   the hour. */
import { sitemapIndexResponse } from "./_lib/sitemap.js";

export async function onRequestGet({ request, env }) {
  return sitemapIndexResponse(request, env);
}
