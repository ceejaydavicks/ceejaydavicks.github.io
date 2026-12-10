/* GET /sitemap.xml — the index.
   ----------------------------------------------------------------------------
   Lists the files that actually exist: /sitemap-pages.xml, one
   /sitemap-videos-<n>.xml per 5,000 watch pages, and one
   /sitemap-video-details-<n>.xml per 5,000 videos that carry a thumbnail and a
   playable source. Every <loc> is a full https://bootymansion.com URL.

   No <lastmod>: the site hides upload dates, and a sitemap does not hand them
   back. The body is built by sitemapResponse in _lib/sitemap.js; the
   middleware answers this path first. */
import { sitemapPathMatch, sitemapResponse } from "./_lib/sitemap.js";

export async function onRequestGet({ request, env }) {
  return sitemapResponse(request, env, sitemapPathMatch("/sitemap.xml"));
}
