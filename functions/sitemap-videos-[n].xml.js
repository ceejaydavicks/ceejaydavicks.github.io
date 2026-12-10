/* GET /sitemap-videos-<n>.xml — the watch pages, 5,000 per file.
   ----------------------------------------------------------------------------
   One <url><loc> per public video, at the readable address the page itself uses
   as its canonical (/watch/61-legs-up-dick-in), so a crawler and a visitor never
   disagree about where a video lives.

   Routing note: Cloudflare Pages only supports single-segment route parameters
   whose names are plain alphanumerics, so the file is named
   `sitemap-videos-[n].xml.js` and the number arrives already separated from the
   extension. A page past the last one is a 404, never an empty file.

   Cache: one hour at the edge, keyed by the content version. */
import { sitemapVideosResponse } from "./_lib/sitemap.js";

export async function onRequestGet({ request, env, params }) {
  const page = Number.parseInt(String((params && params.n) || ""), 10);
  const response = await sitemapVideosResponse(request, env, page);
  if (response) return response;
  return new Response("Not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
  });
}
