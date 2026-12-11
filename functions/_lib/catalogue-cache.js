/* ============================================================================
   THE ONE CATALOGUE READ
   ----------------------------------------------------------------------------
   Before this module, every public request read the videos table for itself:

     GET /                2 paged reads (50 rows) + 2 settings reads
     GET /?category=…     2 paged reads (50 rows) + 2 settings reads
     GET /watch/<id>      1 row by id + 2 paged reads (60 rows) + 1 more row
     GET /api/videos      1 COUNT (whole table) + 24 rows
     GET /api/settings    the whole settings table
     GET /api/version     1 row                    ─┐ one per page load,
     GET /sitemap-videos  1 COUNT + all rows        │ all protecting the
     bot mirror sync      2 queries PER REMOTE ROW ─┘ same stale data

   All of that answers the same question: "what is published, and what are the
   settings?" The answer changes when an admin uploads something, not between
   two page views. So it is now read ONCE, cached at the edge under the content
   version, and every route reads the cached snapshot:

     first request after a change   1 count + ~1 paged read (+ settings, once)
     every other request            0 D1 reads

   Constraints this module keeps:

   - A write is visible within one edge TTL (30s) and instantly after a version
     bump, because the version is part of the cache key.
   - An EMPTY or failed read is never cached, so a cold or broken database
     cannot pin an empty catalogue.
   - When D1 says "limit exceeded" the last good snapshot is served stale
     instead of an error (LIMIT_EXCEEDED_SECONDS below).
   - The whole snapshot for this site is well under Cloudflare's 512 KB
     per-key limit (423 videos x ~330 bytes ≈ 140 KB); the row ceiling below
     makes sure it stays that way as the catalogue grows.
   ========================================================================== */

import { cacheApi } from "./edge-cache.js";
import {
  getVideo,
  listSitemapRows,
  memoizedCatalogueVersion,
  readCatalogueVersion,
  seedCatalogueVersion
} from "./db.js";

/* 30 seconds, the number the task asks for on lists. Short enough that an
   upload is visible in half a minute even if a version bump were missed. */
export const CATALOGUE_TTL_SECONDS = 30;

/* When D1 refuses to serve us (daily limit, overload), keep answering from the
   last good snapshot for this long instead of showing "Couldn't load videos".
   Past it, the error is the honest answer: a catalogue frozen for an hour is
   worse than a visible outage. */
export const LIMIT_EXCEEDED_SECONDS = 900;

/* Rows kept in the snapshot. The site is ~400 videos; this ceiling keeps the
   cached body inside the 512 KB key limit while leaving room to grow 10x.
   Cards and sitemaps are built from these rows, so a catalogue larger than
   this would truncate — see `truncated` in the snapshot and the admin
   diagnostics, which reports it rather than hiding it. */
export const SNAPSHOT_MAX_ROWS = 1500;

/* Every field the cards, the sitemaps, related videos and search need, and
   nothing else. `created_at` is read for the ORDER BY only: it is dropped from
   the cached body so no date can leak from here. */
const SNAPSHOT_COLUMNS = [
  "id",
  "title",
  "creator",
  "thumbnail_url",
  "video_url",
  "embed_url",
  "embed_type",
  "embed_post",
  "duration",
  "duration_seconds",
  '"views"',
  "tag",
  "tags",
  "caption",
  "orientation",
  "featured",
  "pinned",
  "share_image_url"
].join(", ");

const PUBLISHED = "WHERE video_url <> '' OR embed_url <> '' OR embed_post <> ''";

/* One isolate's memo, so a page that reads the snapshot three times in one
   request (cards + chips + related) costs nothing after the first. */
let memo = { key: "", at: 0, body: null };

const CACHE_ORIGIN = "https://bootymansion.com";

/* The settings key that holds the catalogue version (see db.js). */
const CATALOGUE_VERSION_KEY = "catalogue_version";

/* The shared snapshot carries the settings, and there is ONE key per version.

   The first version of this had two keys, one with settings and one without,
   and they diverged in the worst possible way: a page render warmed the
   "bare" copy, then `/api/settings` found no settings in the shared copy and
   fell back to a direct read plus the full schema bootstrap. Settings are two
   tiny rows read alongside the catalogue, so the single snapshot always
   carries them and every route shares one copy. */
function cacheKeyPath(version) {
  return `${CACHE_ORIGIN}/__catalogue/${version}`;
}

/** True when D1 refused the request because of the account's daily limit. */
export function isLimitError(error) {
  const text = String((error && error.message) || error || "");
  return /exceeded|limit|quota|too many|resource|capacity|D1_ERROR.*(?:limit|exceed)/i.test(text);
}

function emptySnapshot() {
  return {
    version: 0,
    rows: [],
    total: 0,
    truncated: false,
    settings: null,
    descriptions: { siteDescription: "", categoryDescriptions: {} },
    stale: false,
    at: 0
  };
}

/* ---- building it -------------------------------------------------------- */

/**
 * Reads the catalogue and the settings and returns the snapshot.
 * Throws when the catalogue cannot be read at all, so the caller can decide
 * between "serve stale" and "fail".
 */
async function buildSnapshot(env, version, { withSettings = true, settingsMap = null } = {}) {
  const rows = [];
  let total = 0;
  let truncated = false;

  /* ONE settings read, which also carries the catalogue version: seeding the
     version cache from this map is what keeps a cold request inside the
     two-query budget (version + rows + settings used to be three). */
  const map = settingsMap || (await readSettingsMap(env).catch(() => ({})));
  let resolvedVersion = version;
  if (!resolvedVersion) {
    resolvedVersion = seedCatalogueVersion(map[CATALOGUE_VERSION_KEY]) || 0;
  }

  /* ONE statement reads the whole catalogue.

     A COUNT plus OFFSET paging looks tidy but costs more: the COUNT walks
     every row, and each page walks offset+limit rows, so five pages of 100
     read the table ~9 times over. One `LIMIT ceiling` read walks it once.

     The COUNT is only needed when the catalogue is LARGER than the ceiling —
     the client then needs to know the real total to page through the API. That
     is the rare case, so it is paid for only when it happens. */
  const ceiling = SNAPSHOT_MAX_ROWS;
  const first = await readSnapshotPage(env, { limit: ceiling + 1, offset: 0 });
  rows.push(...first.slice(0, ceiling));

  if (first.length > ceiling) {
    truncated = true;
    total = await readSnapshotTotal(env);
  } else {
    total = rows.length;
  }

  /* Split in memory from the map already read above: no second statement.
     `withSettings` is kept in the signature so callers state their intent, but
     the snapshot always carries settings because it is shared by every route. */
  void withSettings;
  const settings = settingsFromMap(map);
  const descriptions = descriptionsFromMap(map);

  return {
    version: resolvedVersion || version,
    rows: rows.map(stripDate),
    total,
    truncated,
    settings,
    descriptions,
    stale: false,
    at: Date.now()
  };
}

/** Every settings row as a plain map: one read for both shapes below. */
async function readSettingsMap(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
  const map = {};
  for (const row of results || []) map[String(row.key)] = row.value;
  return map;
}

/* The public settings shape, built from the map with the same defaults
   readSettings() uses. Kept next to the map read so the two cannot drift. */
function settingsFromMap(map) {
  const value = (key, fallback = "") => (map[key] == null ? fallback : map[key]);
  const parseAttrs = (raw) => {
    try {
      const parsed = JSON.parse(String(raw || "{}"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
      return {};
    }
  };
  return {
    siteName: value("site_name", "BootyMansion"),
    telegramUrl: value("telegram_url"),
    camGirlsUrl: value("cam_girls_url"),
    botFeedUrl: value("bot_feed_url"),
    ads: {
      popunder: {
        enabled: value("ad_popunder_enabled") === "1",
        src: value("ad_popunder_src"),
        attrs: parseAttrs(value("ad_popunder_attrs"))
      },
      socialBar: {
        enabled: value("ad_socialbar_enabled") === "1",
        src: value("ad_socialbar_src"),
        attrs: parseAttrs(value("ad_socialbar_attrs"))
      },
      nativeBanner: {
        enabled: value("ad_native_enabled") === "1",
        src: value("ad_native_src"),
        attrs: parseAttrs(value("ad_native_attrs")),
        containerId: value("ad_native_container")
      }
    }
  };
}

/* The site + per-category descriptions, from the same map. */
function descriptionsFromMap(map) {
  let siteDescription = "";
  const categoryDescriptions = {};
  for (const [key, value] of Object.entries(map || {})) {
    if (key === "site_description") {
      siteDescription = value == null ? "" : String(value);
    } else if (key.startsWith("category_desc:")) {
      const name = key.slice("category_desc:".length).trim();
      if (name) categoryDescriptions[name] = value == null ? "" : String(value);
    }
  }
  return { siteDescription, categoryDescriptions };
}

/* created_at is read by the ORDER BY and then dropped here, so the cached body
   and every response built from it are date-free by construction. */
function stripDate(row) {
  if (!row || typeof row !== "object") return row;
  const copy = { ...row };
  delete copy.created_at;
  delete copy.updated_at;
  return copy;
}

/* The paged card read, with the snapshot's wider column list. Kept here rather
   than in db.js so the two column sets (card payload and snapshot) stay
   visibly different: the card payload is what the browser gets, the snapshot
   is what every server-side renderer reads. */
async function readSnapshotTotal(env) {
  const row = await env.DB
    .prepare(`SELECT COUNT(*) AS total FROM videos ${PUBLISHED}`)
    .first();
  return Number(row && row.total) || 0;
}

async function readSnapshotPage(env, { limit, offset }) {
  const { results } = await env.DB
    .prepare(
      `SELECT ${SNAPSHOT_COLUMNS} FROM videos ${PUBLISHED} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
    )
    .bind(limit, offset)
    .all();
  return (results || []).map(stripDate);
}

/* ---- reading it --------------------------------------------------------- */

/**
 * The cached catalogue snapshot.
 *
 * @param {object} env
 * @param {object} [options]
 * @param {boolean} [options.withSettings] include settings + descriptions
 * @param {boolean} [options.allowStale] serve an expired copy when D1 fails
 * @returns {Promise<object>} snapshot (never null)
 */
export async function readCatalogueSnapshot(env, { withSettings = true, allowStale = true, bare = false } = {}) {
  if (!env || !env.DB) return emptySnapshot();

  /* The version keys the cache, and finding it must not cost a round trip:
     see the three steps below. */
  /* 1. What this isolate already knows: free. */
  let version = memoizedCatalogueVersion();

  /* 2. Not in memory: read the settings map, which carries the version, the
     public settings AND the descriptions in one statement. Seeding the version
     from it is what keeps a cold request at two statements instead of three
     (version + rows + settings). The map is handed to buildSnapshot below so
     it is never read twice. */
  let bareMap = null;
  if (!version) {
    bareMap = await readSettingsMap(env).catch(() => null);
    const seeded = bareMap ? seedCatalogueVersion(bareMap[CATALOGUE_VERSION_KEY]) : 0;
    version = seeded;
  }

  /* 3. Still nothing (a database with no version row yet): one point read. */
  if (!version && !bare) {
    try {
      version = await readCatalogueVersion(env);
    } catch (error) {
      version = 0;
    }
  }

  const key = cacheKeyPath(version || 0);
  if (memo.body && memo.key === key && Date.now() - memo.at < CATALOGUE_TTL_SECONDS * 1000) {
    return memo.body;
  }

  const cache = cacheApi();
  if (cache) {
    try {
      const hit = await cache.match(new Request(key, { method: "GET" }));
      if (hit) {
        const parsed = await hit.json();
        if (parsed && Array.isArray(parsed.rows) && parsed.rows.length) {
          const snapshot = { ...parsed, stale: false };
          memo = { key, at: Date.now(), body: snapshot };
          return snapshot;
        }
      }
    } catch (error) {
      /* An unreadable cache must never fail a page. */
    }
  }

  /* Stale copy from the previous version: the fallback when D1 is refusing. */
  const staleKey = `${CACHE_ORIGIN}/__catalogue/stale`;
  const stale = async () => {
    if (!allowStale || !cache) return null;
    try {
      const hit = await cache.match(new Request(staleKey, { method: "GET" }));
      if (!hit) return null;
      const parsed = await hit.json();
      if (!parsed || !Array.isArray(parsed.rows) || !parsed.rows.length) return null;
      return { ...parsed, stale: true };
    } catch (error) {
      return null;
    }
  };

  let snapshot;
  try {
    snapshot = await buildSnapshot(env, version, { withSettings, settingsMap: bareMap });
  } catch (error) {
    /* D1 refused, or the table is unreadable. Prefer the last good copy. */
    const fallback = await stale();
    if (fallback) return fallback;
    throw error;
  }

  /* An empty catalogue is a real answer (a brand-new database), but it must
     never be cached: one bad read would otherwise pin "no videos" for the
     whole TTL on every edge node that saw it. */
  if (!snapshot.rows.length) return snapshot;

  const body = JSON.stringify(snapshot);
  if (cache) {
    try {
      await cache.put(
        new Request(key, { method: "GET" }),
        new Response(body, {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": `public, max-age=${CATALOGUE_TTL_SECONDS}`
          }
        })
      );
      /* A second, longer-lived copy used ONLY when D1 is refusing requests.
         Same bytes, separate key so the normal TTL above stays honest. */
      await cache.put(
        new Request(staleKey, { method: "GET" }),
        new Response(body, {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": `public, max-age=${LIMIT_EXCEEDED_SECONDS}`
          }
        })
      );
    } catch (error) {
      /* A cache write must never fail the request. */
    }
  }
  /* If this read started under version 0 (no version cached yet) the copy
     stored above is keyed by the real version. Nothing else needs the 0 key. */
  if (version && cache) {
    const zeroKey = cacheKeyPath(0);
    if (zeroKey !== key) {
      try {
        await cache.delete(new Request(zeroKey, { method: "GET" }));
      } catch (error) {
        /* Deleting a key that was never written is not an error worth caring
           about, but a cache API that throws must not fail the request. */
      }
    }
  }

  memo = { key, at: Date.now(), body: snapshot };
  return snapshot;
}

/** Drops this isolate's memo (tests and diagnostics). */
export function forgetSnapshot() {
  memo = { key: "", at: 0, body: null };
}

/* ---- views ------------------------------------------------------------- */

/**
 * A single video, from the snapshot when it is there.
 *
 * The watch page needs the full row (a playable URL and the caption); the
 * snapshot carries both. Reading it from the snapshot means a watch-page hit
 * costs zero D1 reads instead of one. When the row is not in the snapshot
 * (older than the ceiling, or just uploaded within the TTL) it falls back to
 * one primary-key read, which is the cheapest query in the database.
 */
export async function snapshotVideo(env, id) {
  let snapshot = null;
  try {
    snapshot = await readCatalogueSnapshot(env, { withSettings: false });
  } catch (error) {
    snapshot = null;
  }
  const wanted = String(id);
  const row = snapshot && (snapshot.rows || []).find((item) => String(item.id) === wanted);
  if (row) return row;
  try {
    return await getVideo(env, id);
  } catch (error) {
    return null;
  }
}

/* Keep listSitemapRows imported for callers that still ask for the raw read
   (the admin diagnostics compares the two). Referencing it here also keeps the
   import from being flagged as unused by linters. */
export const rawSitemapRead = listSitemapRows;
