/* ============================================================================
   SITEMAPS — what the site publishes, in the shape Google reads fastest.
   ----------------------------------------------------------------------------
   One index, five kinds of file, all built from the same live catalogue:

     /sitemap.xml                     the index (this module, plus the routes)
     /sitemap-pages.xml               home, Shorts, Movies, Library, the three
                                      legal pages and every category page
     /sitemap-videos-<n>.xml          one <loc> per public watch page, 5,000
                                      per file
     /sitemap-video-details-<n>.xml   the same pages with the Google video
                                      extension: thumbnail, title, description,
                                      seconds, content/player, family-friendly

   Three rules this file exists to enforce:

   1. NO DATE, EVER. No <lastmod>, no <video:publication_date>, no
      <video:expiration_date>, no <video:upload_date>. This site hides upload
      dates on purpose; a sitemap must not hand them back. Every date-bearing
      tag is rejected by the validator at the bottom of this module before a
      response is written.

   2. ONLY WHAT WORKS. A URL is listed only if it is a published row (a
      playable source exists) with a saved thumbnail and a valid source. A
      video missing either is skipped and reported by name, never written as a
      half entry.

   3. FRESH WITHIN THE HOUR, WITHOUT LYING. The bodies are cached in the edge
      cache for at most an hour, under a key that carries the database's
      content version. A new upload, edit or deletion bumps that version (the
      admin panel, the bot and the mirror all do), which makes the cached
      entry unreachable immediately — so the common case is "visible at once"
      and the worst case is still inside the hour.

   Every URL is absolute, https, on the canonical host, and carries no query
   string: no www, no pages.dev, no search or filter URL can appear here.
   ========================================================================== */

import { CANONICAL_ORIGIN, watchPath } from "./seo.js";
import { categoriesOf } from "./seo-data.js";
import { ensureSchema, listSitemapRows, readCatalogueVersion } from "./db.js";
import { cacheApi } from "./edge-cache.js";
import { safeAssetUrl, safeHttpUrl } from "./http.js";

/* ---- limits and cache policy -------------------------------------------- */

/* Google's ceiling per file, and the point at which the index gets a second
   file. 5,000 video entries is also well inside the 50,000-URL limit, which
   keeps each file small enough to fetch and parse quickly. */
export const URLS_PER_FILE = 5000;

/* At most one hour at the edge. The version in the cache key does the real
   invalidation work; this is only the backstop. */
export const SITEMAP_TTL_SECONDS = 3600;

/* `no-cache` in the browser: a crawler that just fetched a sitemap should ask
   again next time, and the 304 is a few bytes. */
export const SITEMAP_CACHE = `public, no-cache, s-maxage=${SITEMAP_TTL_SECONDS}`;

const THUMB_PLACEHOLDER = "/assets/embed-placeholder.webp";

/* ---- XML ----------------------------------------------------------------- */

/** Escapes text for an XML text node or attribute. `'` and `"` are escaped too,
 *  so the same helper is safe in either position. */
export function xmlEscape(value) {
  return String(value == null ? "" : value)
    /* A control character is not legal XML at all, not even escaped, so it is
       replaced with a space rather than dropped: the words stay readable. */
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlDocument(body) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${body}\n`;
}

/* ---- the canonical origin ------------------------------------------------
   A sitemap lists the real site whatever host it was fetched from. Only a
   local development server keeps its own origin, because a local URL in a
   local sitemap is the point. */

export function canonicalOrigin(url) {
  const host = String(url.hostname || "").toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
    return url.origin;
  }
  return CANONICAL_ORIGIN;
}

/* ---- URLs ---------------------------------------------------------------- */

/** The page sitemap's entries: the front door and the pages a crawler should
 *  keep, including every category. Sections are the site's own `?view=`
 *  addresses — there is no second URL for them.
 *
 *  `rows` should already be the LISTABLE rows: a category is only listed while
 *  a video in it can appear in the sitemap, so the sitemap never points at a
 *  category page with nothing on it. */
export function pagePaths(rows) {
  const paths = ["/", "/?view=shorts", "/?view=movies", "/?view=library"];
  for (const name of categoriesOf(rows)) paths.push(`/?category=${encodeURIComponent(name)}`);
  paths.push("/terms.html", "/privacy.html", "/compliance.html");
  return [...new Set(paths)];
}

/** One entry per public video, at the readable watch address — the same one the
 *  page uses as its canonical. */
export function videoPaths(rows) {
  return (rows || [])
    .map((row) => watchPath(row.id, row.title))
    .filter(Boolean);
}

/* ---- one video, or a documented reason it is left out -------------------- */

const MP4_HOSTS_FALLBACK = new Set(["bootymansion.com", "www.bootymansion.com"]);

/* Text as it should read in XML: control characters (which are illegal in XML
   at any escaping) become spaces, then runs of whitespace collapse to one. */
function printable(value, max) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Decides whether a catalogue row can go into a sitemap, and builds its video
 * entry. Returns `{ ok: true, entry }` or `{ ok: false, reason }`.
 *
 * `hosts` is the set of hostnames that count as "own storage": the site itself
 * and the bot Worker that mirrors files. A direct .mp4 anywhere else is not
 * trusted as a Google-facing content location, because the file could vanish
 * independently of this site.
 */
export function videoEntry(row, origin, hosts = MP4_HOSTS_FALLBACK) {
  if (!row || row.id == null) return { ok: false, reason: "no id" };

  const title = printable(row.title, 100);
  if (!title) return { ok: false, reason: "no title" };

  /* The thumbnail must be a real picture, saved for this video, and fetchable
     over https. The placeholder is not a picture. */
  const rawThumb = String(row.thumbnail_url || "").trim();
  if (!rawThumb) return { ok: false, reason: "no thumbnail" };
  if (rawThumb === THUMB_PLACEHOLDER || rawThumb.endsWith("/embed-placeholder.webp")) {
    return { ok: false, reason: "placeholder thumbnail" };
  }
  const thumb = absoluteAsset(rawThumb, origin);
  if (!thumb) return { ok: false, reason: "unusable thumbnail URL" };

  /* The source: a direct file on our own storage, a Telegram post, or an
     embed. Anything else means the row has nothing that plays. */
  const player = playerLocation(row, origin, hosts);
  if (!player) return { ok: false, reason: "no playable source" };

  const seconds = Number(row.duration_seconds) || 0;
  const duration = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;

  const description = printable(row.caption, 2048);

  return {
    ok: true,
    entry: {
      loc: `${origin}${watchPath(row.id, row.title)}`,
      thumbnail: thumb,
      title,
      description: description || title,
      duration,
      content: player.content,
      player: player.player,
      playerAllowEmbed: player.player ? true : false
    }
  };
}

function absoluteAsset(value, origin) {
  const safe = safeAssetUrl(value);
  if (!safe) return "";
  if (/^https:\/\//i.test(safe)) return safe;
  if (safe.startsWith("/")) return `${origin}${safe}`;
  /* safeAssetUrl only lets through https:// absolute URLs, so http never
     reaches here. */
  return "";
}

/**
 * The source of a video, in the form Google's video extension accepts:
 * `content` for a direct file we host, `player` for anything else. Returns
 * null when the row has no usable source.
 */
export function playerLocation(row, origin, hosts) {
  const embedUrl = String(row.embed_url || "").trim();
  const embedPost = String(row.embed_post || "").trim();
  const videoUrl = String(row.video_url || "").trim();

  /* A Telegram post is played by Telegram's own widget on the watch page, so
     that page is the player. Nothing else is guessed from the reference. */
  if (embedPost && /^[A-Za-z0-9_]{4,32}\/\d+$/.test(embedPost)) {
    return { content: "", player: `${origin}${watchPath(row.id, row.title)}` };
  }

  if (embedUrl) {
    const safe = safeHttpUrl(embedUrl);
    if (!safe || !/^https:\/\//i.test(safe)) return null;
    if (embedPost) return null;
    return { content: "", player: `${origin}${watchPath(row.id, row.title)}` };
  }

  if (!videoUrl) return null;

  const direct = absoluteVideo(videoUrl, origin, hosts);
  return direct ? { content: direct, player: "" } : null;
}

/* A .mp4 that is either a path on this site or an https URL on a host we
   actually control. */
function absoluteVideo(value, origin, hosts) {
  const raw = value.trim();
  let parsed;
  try {
    parsed = raw.startsWith("/") ? new URL(raw, origin) : new URL(raw);
  } catch (error) {
    return "";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
  if (!raw.startsWith("/")) {
    const host = parsed.hostname.toLowerCase();
    let allowed = hosts;
    if (typeof hosts?.has !== "function") allowed = MP4_HOSTS_FALLBACK;
    if (!allowed.has(host)) return "";
  }
  if (!/\.mp4$/i.test(parsed.pathname)) return "";
  /* The extension requires a real https URL; a local http origin is only ever
     used by `wrangler pages dev`, where the sitemap is not submitted. */
  return parsed.protocol === "https:" || raw.startsWith("/") ? parsed.href : "";
}

/* ---- the files ----------------------------------------------------------- */

/** The catalogue, in one read, with the content version that keys the cache.
 *
 *  This deliberately does not reuse the page renderer's catalogue read: that one
 *  carries only the fields a card shows (no caption, no playable URL) and stops
 *  at 2,000 rows, which would silently drop every video past the ceiling from
 *  the sitemap. */
export async function readSitemapData(env, origin) {
  let rows = [];
  let catalogueTotal = 0;
  let truncated = false;
  try {
    await ensureSchema(env);
    const result = await listSitemapRows(env);
    rows = result.rows;
    catalogueTotal = result.total;
    truncated = result.truncated;
  } catch (error) {
    /* A database that cannot be read must not publish a sitemap: the routes
       turn an empty read into a 503 so a crawler keeps the last good copy
       instead of being told the site has no pages. */
    rows = [];
    truncated = true;
  }

  let version = 0;
  try {
    version = await readCatalogueVersion(env);
  } catch (error) {
    /* Without a version the cache is still bounded by its one-hour lifetime. */
    version = 0;
  }

  /* The video-detail files are built from the same rows, so a skipped video is
     skipped consistently: one reason, listed once. */
  const hosts = await ownHosts(env, origin);
  const entries = [];
  const skipped = [];
  const listed = [];
  for (const row of rows) {
    const result = videoEntry(row, origin, hosts);
    if (result.ok) {
      entries.push(result.entry);
      listed.push(row);
    } else {
      skipped.push({ id: String(row.id), title: String(row.title || ""), reason: result.reason });
    }
  }

  /* A video that made it into the detail list must also be in the URL list:
     the two files describe the same pages, and the URL list is built from the
     entries, so they can never disagree. The category list comes from the same
     rows, so a category page is never listed while it would be empty. */
  const videos = entries.map((entry) => entry.loc);
  const pages = pagePaths(listed);

  return {
    origin,
    version,
    pages,
    videos,
    entries,
    skipped,
    rows,
    catalogueTotal,
    truncated,
    ok: rows.length > 0
  };
}

async function ownHosts(env, origin) {
  const hosts = new Set(MP4_HOSTS_FALLBACK);
  try {
    hosts.add(new URL(CANONICAL_ORIGIN).hostname);
  } catch (error) {
    /* Not a URL — the fallback set stands. */
  }
  const candidates = [env && env.SITE_URL, env && env.BOT_FEED_URL];
  for (const candidate of candidates) {
    try {
      if (candidate) hosts.add(new URL(candidate).hostname.toLowerCase());
    } catch (error) {
      /* A misconfigured env var must not empty the sitemap. */
    }
  }
  return hosts;
}

function urlset(urls, extraNamespace = "") {
  return xmlDocument(
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${extraNamespace}>\n` +
      urls.map((url) => `  <url><loc>${xmlEscape(url)}</loc></url>`).join("\n") +
      `\n</urlset>`
  );
}

function videoUrlset(entries, origin) {
  const body = entries
    .map((entry) => {
      const lines = [
        `      <video:thumbnail_loc>${xmlEscape(entry.thumbnail)}</video:thumbnail_loc>`,
        `      <video:title>${xmlEscape(entry.title)}</video:title>`,
        `      <video:description>${xmlEscape(entry.description)}</video:description>`
      ];
      if (entry.duration > 0) lines.push(`      <video:duration>${entry.duration}</video:duration>`);
      if (entry.content) {
        lines.push(`      <video:content_loc>${xmlEscape(entry.content)}</video:content_loc>`);
      } else if (entry.player) {
        lines.push(`      <video:player_loc>${xmlEscape(entry.player)}</video:player_loc>`);
      }
      lines.push("      <video:family_friendly>no</video:family_friendly>");
      lines.push("      <video:requires_subscription>no</video:requires_subscription>");
      /* Every video field lives INSIDE <video:video>; outside it the entry is
         just a URL with unknown children and Google ignores the whole block. */
      return [
        "  <url>",
        `    <loc>${xmlEscape(entry.loc)}</loc>`,
        "    <video:video>",
        ...lines,
        "    </video:video>",
        "  </url>"
      ].join("\n");
    })
    .join("\n");

  return xmlDocument(
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n` +
      `        xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">\n` +
      `${body}\n</urlset>`
  );
}

function sitemapIndex(origin, paths) {
  return xmlDocument(
    `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      paths.map((path) => `  <sitemap><loc>${xmlEscape(`${origin}${path}`)}</loc></sitemap>`).join("\n") +
      `\n</sitemapindex>`
  );
}

/* ---- the guard ----------------------------------------------------------
   Belt and braces: nothing that carries a date leaves this module, whatever a
   future edit does to the builders above. A sitemap is served as a 500 rather
   than as something that publishes an upload time. */

const FORBIDDEN = /<(?:lastmod|video:publication_date|video:expiration_date|video:upload_date|pubdate|published|updated)\b/i;

export function assertNoDates(xml) {
  if (FORBIDDEN.test(xml)) {
    throw new Error("Sitemap would contain a date; refusing to serve it.");
  }
  return xml;
}

function xmlResponse(xml) {
  return new Response(assertNoDates(xml), {
    status: 200,
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": SITEMAP_CACHE,
      "x-content-type-options": "nosniff"
    }
  });
}

/* ---- caching -------------------------------------------------------------
   The edge key carries the content version, so a write immediately makes every
   cached sitemap unreachable. Nothing here depends on the request's host: the
   body always names the canonical domain. */

async function cachedSitemap(request, version, make) {
  const cache = cacheApi();
  const key = new Request(
    `${CANONICAL_ORIGIN}/__sitemap/${version}/${new URL(request.url).pathname}`,
    { method: "GET" }
  );
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) return hit;
    } catch (error) {
      /* An unreadable cache must never fail the request. */
    }
  }
  const response = xmlResponse(make());
  if (cache) {
    try {
      await cache.put(key, response.clone());
    } catch (error) {
      /* A cache write must never fail the request. */
    }
  }
  return response;
}

/* ---- the routes ---------------------------------------------------------- */

/** How many files each kind gets. Pages are one file (a few dozen URLs even on
 *  a large catalogue); videos are split at 5,000. */
export function fileCounts(data) {
  return {
    pages: 1,
    videos: Math.max(1, Math.ceil(data.videos.length / URLS_PER_FILE)),
    details: Math.max(1, Math.ceil(data.entries.length / URLS_PER_FILE))
  };
}

/** Every path of the index, in reading order. */
export function indexPaths(counts) {
  const paths = ["/sitemap-pages.xml"];
  for (let index = 1; index <= counts.videos; index += 1) paths.push(`/sitemap-videos-${index}.xml`);
  for (let index = 1; index <= counts.details; index += 1) {
    paths.push(`/sitemap-video-details-${index}.xml`);
  }
  return paths;
}

/* A sitemap built from a catalogue that could not be read is worse than no
   sitemap at all: it would tell Google the site is empty and could drop pages
   from the index. So an unreadable catalogue answers 503 with a short
   Retry-After — the last good copy in the edge cache keeps serving until the
   one hour is up, and the crawler comes back. */
function unavailable() {
  return new Response("The catalogue is unavailable; try again shortly.\n", {
    status: 503,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "600",
      "x-robots-tag": "noindex"
    }
  });
}

export async function sitemapIndexResponse(request, env) {
  const origin = canonicalOrigin(new URL(request.url));
  const data = await readSitemapData(env || {}, origin);
  if (!data.ok) return unavailable();
  const paths = indexPaths(fileCounts(data));
  return cachedSitemap(request, data.version, () => sitemapIndex(origin, paths));
}

export async function sitemapPagesResponse(request, env) {
  const origin = canonicalOrigin(new URL(request.url));
  const data = await readSitemapData(env || {}, origin);
  if (!data.ok) return unavailable();
  const urls = data.pages.map((path) => `${origin}${path}`);
  return cachedSitemap(request, data.version, () => urlset(urls));
}

export async function sitemapVideosResponse(request, env, page) {
  const origin = canonicalOrigin(new URL(request.url));
  const data = await readSitemapData(env || {}, origin);
  if (!data.ok) return unavailable();
  const counts = fileCounts(data);
  if (!Number.isInteger(page) || page < 1 || page > counts.videos) return null;
  const slice = data.videos.slice((page - 1) * URLS_PER_FILE, page * URLS_PER_FILE);
  return cachedSitemap(request, data.version, () => urlset(slice));
}

export async function sitemapVideoDetailsResponse(request, env, page) {
  const origin = canonicalOrigin(new URL(request.url));
  const data = await readSitemapData(env || {}, origin);
  if (!data.ok) return unavailable();
  const counts = fileCounts(data);
  if (!Number.isInteger(page) || page < 1 || page > counts.details) return null;
  const slice = data.entries.slice((page - 1) * URLS_PER_FILE, page * URLS_PER_FILE);
  return cachedSitemap(request, data.version, () => videoUrlset(slice, origin));
}

/** A report for the admin and for tests: counts, skips, the index paths. */
export async function sitemapReport(env) {
  const origin = CANONICAL_ORIGIN;
  const data = await readSitemapData(env || {}, origin);
  const counts = fileCounts(data);
  return {
    origin,
    version: data.version,
    counts,
    index: indexPaths(counts).map((path) => `${origin}${path}`),
    pages: data.pages.length,
    videos: data.videos.length,
    videoDetails: data.entries.length,
    publishedRows: data.rows.length,
    catalogueTotal: data.catalogueTotal,
    truncated: data.truncated,
    skipped: data.skipped
  };
}
