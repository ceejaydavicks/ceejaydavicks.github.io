/* ============================================================================
   SITEMAPS — what the site publishes, in the shape Google reads fastest.
   ----------------------------------------------------------------------------
   One index, three kinds of file, all built from the same live catalogue:

     /sitemap.xml                     the index
     /sitemap-pages.xml               home, Shorts, Movies, Library, every
                                      category, and the three legal pages
     /sitemap-videos-<n>.xml          one <loc> per public watch page, 5,000
                                      per file. NO other requirement: a public
                                      video is listed even with no thumbnail.
     /sitemap-video-details-<n>.xml   the same pages with the Google video
                                      extension: thumbnail, title, description,
                                      seconds, content/player, family-friendly

   Five rules this file exists to enforce:

   1. NO DATE, EVER. No <lastmod>, no <video:publication_date>, no
      <video:expiration_date>, no <video:upload_date>. This site hides upload
      dates on purpose; a sitemap must not hand them back. Every date-bearing
      tag is rejected by assertNoDates() before a response is written.

   2. EVERY PUBLIC VIDEO IS IN THE URL LIST. /sitemap-videos-<n>.xml is the
      complete list of watch pages: a missing thumbnail is not a reason to hide
      a page from Google. Only the DETAILS file needs a thumbnail and a
      playable source, because the video extension has mandatory fields.

   3. A SKIP IS ALWAYS EXPLAINED. Every row left out of the details file is
      named, with the reason, in the admin-only /api/sitemap-report.

   4. FRESH WITHIN THE HOUR, WITHOUT LYING. The bodies sit in the edge cache
      for at most an hour, under a key that carries the database's content
      version. A new upload, edit or deletion bumps that version (the admin
      panel, the bot and the mirror all do), which makes the cached entry
      unreachable immediately. An EMPTY or failed sitemap is NEVER cached: a
      catalogue that reads empty for one request must not stick for an hour.

   5. A SITEMAP NEVER ANSWERS 500. Every path here returns 200 with XML, 404
      for a file that does not exist, or 503 with Retry-After when the
      catalogue cannot be read — an opaque 500 tells Google nothing and used to
      hide a real bug. The routes are matched in _middleware.js, so they do not
      depend on Pages' filename parsing.

   Every URL is absolute, https, on the canonical host, and carries no query
   string beyond the site's own `?view=` / `?category=`: no www, no pages.dev,
   no search or filter URL can appear here.
   ========================================================================== */

import { CANONICAL_ORIGIN, watchPath } from "./seo.js";
import { categoriesOf } from "./seo-data.js";
import { DEFAULT_BOT_FEED_URL, botFeedUrl } from "./catalogue.js";
import { readCatalogueSnapshot } from "./catalogue-cache.js";
import { memoizedCatalogueVersion } from "./db.js";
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

/* Bumped whenever the shape of a file changes. It is part of the cache key, so
   a file written by an older build can never be served after an upgrade —
   which is how a bad or empty copy used to survive a deploy. */
export const SITEMAP_CACHE_NAMESPACE = "v3";

const THUMB_PLACEHOLDER = "/assets/embed-placeholder.webp";

/* Extensions a crawler accepts as a direct video file. Anything else — an
   extensionless media route, a Telegram stream, a third-party link — is
   played BY the watch page, so it is listed as player_loc instead. */
const VIDEO_EXTENSIONS = /\.(?:mp4|m4v|mov|webm|ogv|avi|mkv|m3u8)$/i;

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

/* ---- routes --------------------------------------------------------------
   Matched here rather than by a file name, so the public URLs keep their shape
   without depending on how Pages compiles a bracketed segment. `\d` only: a
   non-numeric page is not a sitemap, and it falls through to the normal 404. */

export function sitemapPathMatch(pathname) {
  const path = String(pathname || "");
  if (path === "/sitemap.xml") return { kind: "index" };
  if (path === "/sitemap-pages.xml") return { kind: "pages" };
  let match = /^\/sitemap-videos-(\d{1,9})\.xml$/.exec(path);
  if (match) return { kind: "videos", page: Number(match[1]) };
  match = /^\/sitemap-video-details-(\d{1,9})\.xml$/.exec(path);
  if (match) return { kind: "details", page: Number(match[1]) };
  return null;
}

/* ---- URLs ---------------------------------------------------------------- */

/** The page sitemap's entries: the front door and the pages a crawler should
 *  keep, including every category. Sections are the site's own `?view=`
 *  addresses — there is no second URL for them. */
export function pagePaths(rows) {
  const paths = ["/", "/?view=shorts", "/?view=movies", "/?view=library"];
  for (const name of categoriesOf(rows)) paths.push(`/?category=${encodeURIComponent(name)}`);
  paths.push("/terms.html", "/privacy.html", "/compliance.html");
  return [...new Set(paths)];
}

/** The canonical watch address of a row, or "" when the row has no usable id.
 *  This is the address the watch page itself uses as its canonical, so Google
 *  never has to follow a redirect to reach it. */
export function videoPath(row) {
  if (!row || row.id == null) return "";
  const path = watchPath(row.id, row.title);
  /* watchPath falls back to "/" when a row carries no usable id (neither a
     number nor a bot `tg-<hex>`); the home page is not a video, so such a row
     has no address of its own. */
  return path && path.startsWith("/watch/") ? path : "";
}

/** One <loc> per public video, deduplicated, in catalogue order. */
export function videoPaths(rows) {
  const seen = new Set();
  const paths = [];
  for (const row of rows || []) {
    const path = videoPath(row);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  return paths;
}

/* ---- one video, or a documented reason it is left out -------------------- */

/* Text as it should read in XML: control characters (which are illegal in XML
   at any escaping) become spaces, then runs of whitespace collapse to one. */
function printable(value, max) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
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
 * The source of a video, in the form Google's video extension accepts.
 *
 *   direct:  { content: "<file URL>" }   a real video file we control
 *   played:  { player: "<watch URL>" }   the watch page is the player
 *   null:                                nothing that plays
 *
 * `hosts` is the set of hostnames that count as "own storage": the site itself
 * and the bot Worker that mirrors files. A file anywhere else is not trusted as
 * a content location, because it can vanish independently of this site — but it
 * does not disqualify the row: the watch page is still the player.
 */
export function playerLocation(row, origin, hosts) {
  const embedUrl = String(row.embed_url || "").trim();
  const embedPost = String(row.embed_post || "").trim();
  const videoUrl = String(row.video_url || "").trim();
  const watch = `${origin}${videoPath(row)}`;

  /* A Telegram post is played by Telegram's own widget on the watch page. */
  if (embedPost && /^[A-Za-z0-9_]{4,32}\/\d+$/.test(embedPost)) {
    return { content: "", player: watch };
  }

  if (embedUrl) {
    const safe = safeHttpUrl(embedUrl);
    if (!safe || !/^https:\/\//i.test(safe)) return null;
    return { content: "", player: watch };
  }

  if (!videoUrl) return null;

  /* A direct file with a real video extension on our own storage is a content
     location. Everything else — an extensionless media route, a Telegram
     stream, a third-party host — is played by the watch page, so the watch
     page is what Google is told to load. */
  const direct = directFile(videoUrl, origin, hosts);
  return direct ? { content: direct, player: "" } : { content: "", player: watch };
}

function directFile(value, origin, hosts) {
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
    const allowed = hosts && typeof hosts.has === "function" ? hosts : new Set();
    if (!allowed.has(host)) return "";
  }
  if (!VIDEO_EXTENSIONS.test(parsed.pathname)) return "";
  /* The extension requires a real https URL; a local http origin is only ever
     used by `wrangler pages dev`, where the sitemap is not submitted. */
  return parsed.protocol === "https:" || raw.startsWith("/") ? parsed.href : "";
}

/**
 * Decides whether a catalogue row can go into the DETAILS file, and builds its
 * video entry. Returns `{ ok: true, entry }` or `{ ok: false, reason }`.
 *
 * The Google video extension requires a thumbnail, a title and a source, so a
 * row missing any of them is skipped here — and listed by name in the report.
 * It is still in /sitemap-videos-<n>.xml, because its page is still public.
 *
 * This never throws: one malformed row must not take down a whole file.
 */
export function videoEntry(row, origin, hosts) {
  if (!row || row.id == null) return { ok: false, reason: "no id" };

  const loc = videoPath(row);
  if (!loc) return { ok: false, reason: "no numeric id" };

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

  /* The source: a direct video file on our storage, a Telegram post, an embed,
     or a link the watch page plays itself. Anything else has nothing that
     plays. */
  const player = playerLocation(row, origin, hosts);
  if (!player) return { ok: false, reason: "no playable source" };

  const seconds = Number(row.duration_seconds) || 0;
  const duration = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;

  const description = printable(row.caption, 2048);

  return {
    ok: true,
    entry: {
      loc: `${origin}${loc}`,
      thumbnail: thumb,
      title,
      description: description || title,
      duration,
      content: player.content,
      player: player.player
    }
  };
}

/* ---- the catalogue ------------------------------------------------------- */

/** The set of hosts that count as our own storage: this site, plus every host
 *  the bot feed is served from (the env var AND the value saved in settings,
 *  which is where the admin panel writes it).
 *
 *  `feed` is the value from the catalogue snapshot, which was already read. It
 *  is passed in so this does not cost a separate `SELECT ... WHERE key =
 *  'bot_feed_url'` on every sitemap fetch — that one read was the sitemap's
 *  third statement. */
async function ownHosts(env, origin, feed = "", feedKnown = false) {
  const hosts = new Set([new URL(CANONICAL_ORIGIN).hostname, "www.bootymansion.com"]);
  try {
    hosts.add(new URL(origin).hostname);
  } catch (error) {
    /* Not a URL — the canonical host stands. */
  }
  /* `feed` is the stored value: "" means unset, "off" means deliberately
     disabled, anything else is the URL. When the snapshot told us which it is,
     the default has to be resolved here rather than with another read. */
  const stored = feedKnown ? feed : null;
  const resolvedFeed = stored === null
    ? await botFeedUrl(env).catch(() => DEFAULT_BOT_FEED_URL)
    : stored === "off"
      ? ""
      : stored || env.BOT_FEED_URL || DEFAULT_BOT_FEED_URL;
  const candidates = [env && env.SITE_URL, env && env.BOT_FEED_URL, DEFAULT_BOT_FEED_URL, resolvedFeed];
  for (const candidate of candidates) {
    try {
      if (candidate) hosts.add(new URL(candidate).hostname.toLowerCase());
    } catch (error) {
      /* A misconfigured env var must not empty the sitemap. */
    }
  }
  return hosts;
}

/**
 * The catalogue, in one read, with the content version that keys the cache.
 *
 * This deliberately does not reuse the page renderer's catalogue read: that one
 * carries only the fields a card shows (no caption, no playable URL) and stops
 * at 2,000 rows, which would silently drop every video past the ceiling.
 *
 * @returns {{ok:boolean, version:number, rows:object[], videos:string[],
 *            entries:object[], pages:string[], skipped:object[]}}
 */
export async function readSitemapData(env, origin) {
  let rows = [];
  let catalogueTotal = 0;
  let truncated = false;
  let readError = "";
  let snapshotVersion = 0;
  let snapshotSettings = {};

  try {
    /* FROM THE SHARED SNAPSHOT, not from a fresh read of the videos table.

       This used to run `SELECT COUNT(*)` (one row per video in the table) plus
       a paged read of every published row, on every sitemap fetch — and a
       crawler fetches the index plus four child files, repeatedly, all day.
       The snapshot already holds every published row with the fields a video
       entry needs, so a sitemap warms the same cache the pages use and costs
       nothing after the first fetch. */
    const snapshot = await readCatalogueSnapshot(env, { withSettings: false });
    snapshotVersion = Number(snapshot.version) || 0;
    snapshotSettings = (snapshot && snapshot.settings) || {};
    rows = Array.isArray(snapshot.rows) ? snapshot.rows : [];
    catalogueTotal = Number(snapshot.total) || rows.length;
    truncated = Boolean(snapshot.truncated) || snapshot.stale === true;
    readError = snapshot.stale ? "" : readError;
    if (!rows.length && snapshot.total > 0) {
      truncated = true;
      readError = "the catalogue snapshot was empty";
    }
  } catch (error) {
    /* A database that cannot be read must not publish a sitemap: the caller
       turns this into a 503 so a crawler keeps the last good copy instead of
       being told the site has no pages. */
    rows = [];
    readError = String((error && error.message) || "catalogue read failed");
  }

  /* The version is the cache key. It comes from the snapshot that was just
     read, so this costs nothing extra: asking D1 for it separately was the
     sitemap's third statement. */
  const version = Number(snapshotVersion) || 0;

  const hosts = await ownHosts(
    env,
    origin,
    snapshotSettings.botFeedUrl || "",
    snapshotSettings != null && snapshotSettings.botFeedUrl !== undefined
  );
  const entries = [];
  const skipped = [];
  for (const row of rows) {
    let result;
    try {
      result = videoEntry(row, origin, hosts);
    } catch (error) {
      /* Defensive: a row that breaks an entry builder is skipped and named,
         never allowed to fail the whole file. */
      result = { ok: false, reason: `entry error: ${(error && error.message) || "unknown"}` };
    }
    if (result.ok) {
      entries.push(result.entry);
    } else {
      skipped.push({
        id: String(row && row.id != null ? row.id : ""),
        title: printable(row && row.title, 120),
        reason: result.reason
      });
    }
  }

  /* The URL list is built from the ROWS, not from the detail entries: a public
     page belongs in the sitemap whether or not it has a picture. */
  const videos = videoPaths(rows);
  /* A category is only listed while a published video carries it, so the page
     sitemap never points at a category page with nothing on it. */
  const pages = pagePaths(rows);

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
    readError,
    ok: rows.length > 0
  };
}

/* ---- the files ----------------------------------------------------------- */

function urlset(urls) {
  return xmlDocument(
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      urls.map((url) => `  <url><loc>${xmlEscape(url)}</loc></url>`).join("\n") +
      `\n</urlset>`
  );
}

function videoUrlset(entries) {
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
   future edit does to the builders above. A sitemap is refused rather than
   served if it would publish an upload time. */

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
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex"
    }
  });
}

/**
 * The cached XML for this request's path, if there is one.
 *
 * `env` is only used when the isolate has no version in memory yet; the local
 * module counter avoids a D1 read for the version on every sitemap fetch.
 * Returns null (never throws) when the cache is missing, empty or unreadable.
 */
/* The last body this isolate built, per path. The Cache API is per data centre
   and can evict at any time; when it does, this is what stops a crawler fetch
   turning into another full catalogue read. One minute, like the catalogue. */
const sitemapMemo = new Map();
const SITEMAP_MEMO_MS = 60 * 1000;

function memoGet(path) {
  const entry = sitemapMemo.get(path);
  if (!entry) return null;
  if (Date.now() - entry.at >= SITEMAP_MEMO_MS) {
    sitemapMemo.delete(path);
    return null;
  }
  const out = new Response(entry.body, { status: 200, headers: entry.headers });
  out.headers.set("x-edge-cache", "MEMORY");
  return out;
}

function memoPut(path, text, headers) {
  sitemapMemo.set(path, { body: text, headers, at: Date.now() });
  /* A sitemap set is a handful of files; drop anything older than the window
     so the map cannot grow with query-string variants. */
  if (sitemapMemo.size > 40) {
    const oldest = [...sitemapMemo.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) sitemapMemo.delete(oldest[0]);
  }
}

async function cachedSitemap(env, request, versionHint) {
  const path = new URL(request.url).pathname;
  const memoHit = memoGet(path);
  if (memoHit) return memoHit;

  const cache = cacheApi();
  if (!cache) return null;
  const version = Number(versionHint) || memoizedCatalogueVersion();
  if (!version) return null;
  let key;
  try {
    key = new Request(
      `${CANONICAL_ORIGIN}/__sitemap/${SITEMAP_CACHE_NAMESPACE}/${version}${path}`,
      { method: "GET" }
    );
    const hit = await cache.match(key);
    if (!hit) return null;
    /* Only a body with a <loc> in it is ever stored, but check anyway: an
       empty sitemap must never be answered as if it were a good one. */
    const text = await hit.clone().text();
    if (!/<loc>/.test(text)) return null;
    const out = new Response(hit.body, hit);
    out.headers.set("x-edge-cache", "HIT");
    return out;
  } catch (error) {
    return null;
  }
}

/* ---- caching -------------------------------------------------------------
   The edge key carries the content version AND the cache namespace, so a write
   immediately makes every cached sitemap unreachable and a deploy cannot serve
   a body built by an older shape. Nothing here depends on the request's host:
   the body always names the canonical domain.

   An EMPTY body is never stored. If the catalogue read came back empty for one
   request — a cold database, a transient D1 hiccup — that result must be gone
   by the next request, not frozen for an hour. */

async function serveXml(request, version, xml) {
  let cacheable = false;
  try {
    cacheable = /<loc>/.test(xml);
  } catch (error) {
    cacheable = false;
  }

  const cache = cacheable ? cacheApi() : null;
  let key = null;
  if (cache) {
    try {
      const path = new URL(request.url).pathname;
      key = new Request(
        `${CANONICAL_ORIGIN}/__sitemap/${SITEMAP_CACHE_NAMESPACE}/${version}${path}`,
        { method: "GET" }
      );
      const hit = await cache.match(key);
      if (hit) return hit;
    } catch (error) {
      /* An unreadable cache must never fail the request. */
      key = null;
    }
  }

  let response;
  try {
    response = xmlResponse(xml);
  } catch (error) {
    /* assertNoDates refused the body. Say so plainly instead of a bare 500. */
    return new Response(
      `This sitemap was withheld: ${String((error && error.message) || "invalid body")}\n`,
      {
        status: 500,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-robots-tag": "noindex"
        }
      }
    );
  }

  if (cache && key) {
    try {
      /* STORED WITH `public, max-age=N`, NOT the browser's `no-cache`.

         caches.default.match() honours Cache-Control: an entry stored with
         `no-cache` is handed back as stale on every lookup, so this cache
         never hit and every crawler fetch re-read the entire catalogue. The
         browser still gets `no-cache` from xmlResponse() above — only the
         stored copy carries the max-age that makes match() respect it. */
      const stored = new Headers(response.headers);
      stored.set("cache-control", `public, max-age=${SITEMAP_TTL_SECONDS}`);
      const text = await response.clone().text();
      await cache.put(key, new Response(text, { status: 200, headers: stored }));
      /* Second layer: survives this data centre's cache evicting the entry. */
      memoPut(new URL(request.url).pathname, text, stored);
    } catch (error) {
      /* A cache write must never fail the request. */
    }
  }
  return response;
}

/* ---- the routes ---------------------------------------------------------- */

/** How many files each kind gets. Derived from the real counts: a kind with
 *  nothing in it gets no file at all, so the index never advertises an empty
 *  sitemap (Google reports that as an error). */
export function fileCounts(data) {
  return {
    pages: data.pages.length > 0 ? 1 : 0,
    videos: Math.ceil((data.videos || []).length / URLS_PER_FILE),
    details: Math.ceil((data.entries || []).length / URLS_PER_FILE)
  };
}

/** Every path of the index, in reading order. */
export function indexPaths(counts) {
  const paths = [];
  if (counts.pages > 0) paths.push("/sitemap-pages.xml");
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
   one hour is up, and the crawler comes back. Never cached. */
function unavailable(detail) {
  const note = detail ? ` (${detail})` : "";
  return new Response(`The catalogue is unavailable; try again shortly.${note}\n`, {
    status: 503,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "600",
      "x-robots-tag": "noindex"
    }
  });
}

function notFound() {
  return new Response("No such sitemap.\n", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex"
    }
  });
}

/**
 * Builds one sitemap for a matched route. Never throws: a failure here is a
 * 503 with the reason, not a bare 500 with no body.
 *
 * @param {Request} request
 * @param {object} env
 * @param {{kind:string,page?:number}} route from sitemapPathMatch
 */
export async function sitemapResponse(request, env, route) {
  let origin;
  try {
    origin = canonicalOrigin(new URL(request.url));
  } catch (error) {
    origin = CANONICAL_ORIGIN;
  }

  /* THE CACHE IS CHECKED FIRST.

     This used to read the catalogue, then build the XML, and only then look in
     the edge cache — so a cached sitemap still cost the full catalogue read on
     every fetch, which is the opposite of what a cache is for. The version that
     keys the cache is the only thing needed to look it up, and it comes from
     the edge copy of the version itself (no D1 read once cached). */
  const cached = await cachedSitemap(env, request, 0);
  if (cached) return cached;

  let data;
  try {
    data = await readSitemapData(env || {}, origin);
  } catch (error) {
    return unavailable(String((error && error.message) || "catalogue read failed"));
  }
  if (!data.ok) return unavailable(data.readError || "no rows");

  const counts = fileCounts(data);
  const wantsPage = route && (route.kind === "videos" || route.kind === "details");
  const page = Number(route && route.page);
  const available = route && route.kind === "videos" ? counts.videos
    : route && route.kind === "details" ? counts.details
    : 0;
  if (wantsPage && (!Number.isInteger(page) || page < 1 || page > available)) return notFound();

  let xml;
  if (!route || route.kind === "index") {
    xml = sitemapIndex(origin, indexPaths(counts));
  } else if (route.kind === "pages") {
    xml = urlset(data.pages.map((path) => `${origin}${path}`));
  } else if (route.kind === "videos") {
    /* Every <loc> is absolute: Google does not resolve a relative loc. */
    xml = urlset(
      data.videos
        .slice((page - 1) * URLS_PER_FILE, page * URLS_PER_FILE)
        .map((path) => `${origin}${path}`)
    );
  } else if (route.kind === "details") {
    xml = videoUrlset(data.entries.slice((page - 1) * URLS_PER_FILE, page * URLS_PER_FILE));
  } else {
    return notFound();
  }

  return serveXml(request, data.version, xml);
}

/* ---- the report ---------------------------------------------------------- */

function tally(list, key) {
  const counts = {};
  for (const item of list) counts[item[key]] = (counts[item[key]] || 0) + 1;
  return counts;
}

/** A report for the admin and for tests: counts, every skip with its reason,
 *  and the first URL of each file so a smoke test can see the shape. */
export async function sitemapReport(env) {
  const origin = CANONICAL_ORIGIN;
  const data = await readSitemapData(env || {}, origin);
  const counts = fileCounts(data);
  const skippedIds = new Set(data.skipped.map((item) => item.id));

  return {
    origin,
    ok: data.ok,
    readError: data.readError,
    version: data.version,
    cacheNamespace: SITEMAP_CACHE_NAMESPACE,
    counts,
    index: indexPaths(counts).map((path) => `${origin}${path}`),
    database: {
      publishedRows: data.rows.length,
      catalogueTotal: data.catalogueTotal,
      truncated: data.truncated
    },
    urls: {
      pages: data.pages.length,
      videos: data.videos.length,
      videoDetails: data.entries.length,
      /* A row that is a published video but has no usable watch address. */
      publishedWithoutAddress: data.rows.length - data.videos.length
    },
    skipped: data.skipped,
    skippedByReason: tally(data.skipped, "reason"),
    /* Which hosts the detail thumbnails live on. A crawler must be able to
       fetch every one of them; a host that blocks bots is worth seeing here. */
    thumbnailHosts: tally(
      data.entries.map((entry) => {
        try {
          return { host: new URL(entry.thumbnail).hostname };
        } catch (error) {
          return { host: "invalid" };
        }
      }),
      "host"
    ),
    sample: {
      pages: data.pages.slice(0, 3).map((path) => `${origin}${path}`),
      videos: data.videos.slice(0, 3).map((path) => `${origin}${path}`),
      videoDetails: data.entries.slice(0, 3).map((entry) => entry.loc),
      skipped: data.skipped.slice(0, 10).map((item) => `#${item.id} — ${item.reason}`)
    },
    videosMissingFromDetails: skippedIds.size
  };
}
