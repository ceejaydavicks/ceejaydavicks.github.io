/* GET /sitemap-video-details-<n>.xml — the video sitemap (Google extension).
   ----------------------------------------------------------------------------
   The same watch pages as /sitemap-videos-<n>.xml, each with a <video:video>:

     <video:thumbnail_loc>   the full https URL of the saved thumbnail
     <video:title>           the video's title
     <video:description>     the caption, or the title when there is none
     <video:duration>        the length in seconds (omitted when unknown)
     <video:content_loc>     the direct .mp4 — only for a file on our own storage
     <video:player_loc>      the watch page — for an embed or a Telegram post
     <video:family_friendly>no</video:family_friendly>
     <video:requires_subscription>no</video:requires_subscription>

   No <video:publication_date> and no <video:upload_date>, ever: the site hides
   upload dates on purpose.

   A video with no thumbnail or no usable source is skipped rather than written
   as a broken entry — see the report in /api/sitemap-report.

   Cache: one hour at the edge, keyed by the content version. */
import { sitemapVideoDetailsResponse } from "./_lib/sitemap.js";

export async function onRequestGet({ request, env, params }) {
  const page = Number.parseInt(String((params && params.n) || ""), 10);
  const response = await sitemapVideoDetailsResponse(request, env, page);
  if (response) return response;
  return new Response("Not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
  });
}
