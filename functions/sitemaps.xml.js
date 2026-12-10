/* GET /sitemaps.xml — gone. This answers for the sitemap files the site used to
   advertise, and tells a crawler where the real index is.
   ----------------------------------------------------------------------------
   The previous build published the whole site as /sitemap.xml plus
   /sitemaps/<n>.xml. The index now points at five named files instead (see
   /sitemap.xml), so the old addresses are retired: a 410 is unambiguous, and
   the message carries the one URL a crawler should be using. */
export async function onRequest() {
  return new Response(
    "This sitemap has moved. Use https://bootymansion.com/sitemap.xml\n",
    {
      status: 410,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-cache",
        /* 410 is permanent, but the pointer to the real index should still be
           readable by a person who pasted the old address. */
        "x-robots-tag": "noindex"
      }
    }
  );
}
