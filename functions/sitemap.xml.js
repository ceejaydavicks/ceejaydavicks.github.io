/* GET /sitemap.xml — every public page, built from the live catalogue.
   ----------------------------------------------------------------------------
   Home, the three section pages, every category page and every video's readable
   watch URL. Deliberately NO <lastmod>, <pubdate> or any other date: this site
   never publishes when a video was uploaded, and a sitemap is not the place to
   start.

   Over 5,000 URLs the sitemap index /sitemap.xml + /sitemaps/<n>.xml is used
   instead of one oversized file.

   Cache: one hour at the edge (the same window the catalogue's own edge cache
   uses), so a new video appears within the hour and a crawler never hammers
   D1.
   ========================================================================== */

import {
  CANONICAL_ORIGIN,
  SECTION_ROUTES,
  sectionPath,
  SITE_NAME,
  watchPath
} from "./_lib/seo.js";
import { categoriesOf, readCatalogue } from "./_lib/seo-data.js";

const MAX_URLS = 5000;
const CACHE_SECONDS = 3600;
const CACHE = `public, max-age=${CACHE_SECONDS}, s-maxage=${CACHE_SECONDS}`;

/* The address a crawler must use. The domain is the canonical one even when
   the request came in on a preview host, so a sitemap fetched from anywhere
   lists the real site and never a pages.dev URL. */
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

/* Every URL of the site, in one flat list. */
export async function sitemapUrls(env, origin) {
  const rows = await readCatalogue(env, 5000);
  const urls = [];
  const seen = new Set();
  const add = (path) => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    urls.push(`${origin}${path}`);
  };

  add("/");
  for (const key of ["shorts", "movies", "library"]) add(sectionPath(key));
  for (const name of categoriesOf(rows)) add(`/?category=${encodeURIComponent(name)}`);
  for (const row of rows) add(watchPath(row.id, row.title));

  return urls;
}

function urlset(urls) {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.map((url) => `  <url><loc>${xmlEscape(url)}</loc></url>`).join("\n") +
    `\n</urlset>\n`
  );
}

function sitemapIndex(origin, count) {
  const items = [];
  for (let index = 1; index <= count; index += 1) {
    items.push(`  <sitemap><loc>${xmlEscape(`${origin}/sitemaps/${index}.xml`)}</loc></sitemap>`);
  }
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    `${items.join("\n")}\n</sitemapindex>\n`
  );
}

function xmlResponse(body) {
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

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const origin = canonicalOrigin(url);
  const urls = await sitemapUrls(env || {}, origin);

  if (url.pathname === "/sitemap.xml" && urls.length > MAX_URLS) {
    return xmlResponse(sitemapIndex(origin, Math.ceil(urls.length / MAX_URLS)));
  }
  return xmlResponse(urlset(urls));
}

export const SITEMAP = { MAX_URLS, CACHE_SECONDS, SITE_NAME, SECTION_ROUTES };
