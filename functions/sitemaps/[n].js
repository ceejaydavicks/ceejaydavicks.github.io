/* GET /sitemaps/<n>.xml — retired.
   ----------------------------------------------------------------------------
   The old build split the whole site (pages and videos together) into
   /sitemaps/<n>.xml files. The sitemap is now published under named files
   (/sitemap-pages.xml, /sitemap-videos-<n>.xml,
   /sitemap-video-details-<n>.xml) so Search Console reports pages and videos
   separately.

   This route stays only so an old bookmarked or already-submitted address
   answers clearly instead of 404ing: a permanent 410 with a pointer to the
   index. Nothing links here any more. */

const MOVED = "This sitemap has moved. Use https://bootymansion.com/sitemap.xml\n";

export async function onRequest() {
  return new Response(MOVED, {
    status: 410,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-cache",
      "x-robots-tag": "noindex"
    }
  });
}
