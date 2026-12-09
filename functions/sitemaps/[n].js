/* GET /sitemaps/<n>.xml — one page of the sitemap index.
   ----------------------------------------------------------------------------
   Only used when the site has more than 5,000 URLs: /sitemap.xml then becomes
   an index pointing at these files. Each page is a plain <urlset> with no
   dates, in the same order the index was built in (home and the section pages
   first, then categories, then videos).
   ========================================================================== */

import { CANONICAL_ORIGIN } from "../_lib/seo.js";
import { sitemapUrls } from "../sitemap.xml.js";

const PAGE_SIZE = 5000;
const CACHE = "public, max-age=3600, s-maxage=3600";

function canonicalOrigin(url) {
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return url.origin;
  return CANONICAL_ORIGIN;
}

function xmlEscape(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export async function onRequestGet({ request, env, params }) {
  const url = new URL(request.url);
  const page = Number.parseInt(String((params && params.n) || "").replace(/\.xml$/i, ""), 10);
  if (!Number.isFinite(page) || page < 1) {
    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  }

  const origin = canonicalOrigin(url);
  const all = await sitemapUrls(env || {}, origin);
  const slice = all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  if (!slice.length) {
    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  }

  const body =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    slice.map((entry) => `  <url><loc>${xmlEscape(entry)}</loc></url>`).join("\n") +
    `\n</urlset>\n`;

  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": CACHE,
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex"
    }
  });
}
