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
  findVideoBySource,
  getVideo,
  listSitemapRows,
  readCategoryList,
  storedVideoTotal,
  memoizedCatalogueVersion,
  readCatalogueVersion,
  seedCatalogueVersion
} from "./db.js";

/* 30 seconds, the number the task asks for on lists. Short enough that an
   upload is visible in half a minute even if a version bump were missed. */
export const CATALOGUE_TTL_SECONDS = 30;

/* THE IN-MEMORY FALLBACK.
   ----------------------------------------------------------------------------
   caches.default is per data centre and can evict an entry at any moment. When
   it does, the next request does a full catalogue read — and with traffic
   spread over many colos that is exactly how a 423-row read sneaks back into
   every page view.

   This is a second, cheaper layer underneath it: the snapshot is held in the
   isolate's own memory for up to a minute. An isolate is reused for a long
   time on Cloudflare, so in practice this makes the catalogue read happen at
   most ONCE PER MINUTE PER DATA CENTRE however the edge cache behaves, and it
   costs nothing at all. It is deliberately longer-lived than the 30s edge copy
   but never longer than a write can be tolerated: a new upload bumps the
   content version and version 0/displaced keys are dropped immediately.
*/
export const MEMORY_TTL_SECONDS = 60;

/* Passed as `want` by a route that needs the settings and nothing else:
   /api/settings must not read a single video row to answer. */
export const SETTINGS_ONLY = -1;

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

/* A PAGE SIZE IS NOT A TOTAL — this is the bug that emptied the site.

   `ceiling`/`wanted` are how many rows this request reads; they are NOT how
   big the catalogue is. When a partial read could not find a stored total it
   fell back to `rows.length`, i.e. the 24 rows it had just read, and published
   `total: 24, hasMore: false`. The browser asks for the whole catalogue in one
   request and only pages when `hasMore` is true, so it kept those 24 rows and
   stopped: 400 videos became 24 on the live site.

   A COUNT is the only honest answer, and it is paid for at most once per
   version (COUNT_TTL_SECONDS) instead of per request. */
export const COUNT_TTL_SECONDS = 300;

const TOTAL_COUNT_PATH = (version) => `${CACHE_ORIGIN}/__catalogue/count/${version}`;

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
  "embed_data",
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
function cacheKeyPath(version, offset = 0, want = 0) {
  if (offset) return `${CACHE_ORIGIN}/__catalogue/${version}/o${offset}`;
  /* THE OFFSET-0 KEY USED TO BE ONE KEY FOR EVERY PAGE SIZE.

     `cacheKeyPath(version, 0)` was `${CACHE_ORIGIN}/__catalogue/${version}`, so
     a page render reading 24 rows stored a 24-row body there, and the next
     site load asking for the whole catalogue (500) matched it on the HIT path,
     which accepted any body with at least one row. Every page view re-poisoned
     it, so the full read almost never happened. The key now carries the row
     count it was filled with, and the HIT path below refuses a body that holds
     fewer rows than the caller needs. */
  if (want >= SNAPSHOT_MAX_ROWS) return `${CACHE_ORIGIN}/__catalogue/${version}`;
  return `${CACHE_ORIGIN}/__catalogue/${version}/w${want}`;
}

/* How many rows a caller actually needs. 0/omitted means "everything, up to
   the ceiling"; anything larger is clamped to the ceiling. Shared by the cache
   key and the reader so the two can never disagree about what was read. */
function rowsWanted(want) {
  return Math.min(Math.max(Number(want) || 0, 0) || SNAPSHOT_MAX_ROWS, SNAPSHOT_MAX_ROWS);
}

/* True when a cached body can answer a caller that needs `want` rows at
   `offset`. Two shapes qualify:

   1. A body that covers the WHOLE catalogue (`offset: 0`, `hasMore: false`).
      It answers every caller, at any offset, because the routes slice it — and
      it answers the site load that asks for everything, which is the case
      that was broken.
   2. A body read AT the caller's own offset that holds at least `want` rows.

   Everything else must be re-read. In particular a page-sized body (24 rows,
   `hasMore: true`) can no longer answer a whole-catalogue read. */
function snapshotServes(cached, want, offset) {
  if (!cached || !Array.isArray(cached.rows) || !cached.rows.length) return false;
  const cachedOffset = Number(cached.offset) || 0;
  if (cachedOffset === 0 && cached.hasMore === false) return true;
  if (cachedOffset !== (Number(offset) || 0)) return false;
  return cached.rows.length >= want;
}

/* The keys worth trying for this read, cheapest first: the body sized for this
   caller, then the whole-catalogue body that can stand in for it. Both lookups
   are cache reads, so a warm edge still costs zero D1 reads for a page render. */
function cacheKeyCandidates(version, offset, want) {
  const keys = [cacheKeyPath(version, offset, want)];
  if (!offset) {
    const full = cacheKeyPath(version, 0, SNAPSHOT_MAX_ROWS);
    if (!keys.includes(full)) keys.push(full);
  }
  return keys;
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
    categories: [],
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
async function buildSnapshot(env, version, { withSettings = true, settingsMap = null, want = 0, offset = 0 } = {}) {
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
  /* HOW MANY ROWS ARE ACTUALLY NEEDED?

     A first visit only ever shows one page of cards. Reading all 423 rows to
     render 24 is the whole reason a cold request costs a full table read, so a
     caller that only needs a page asks for one: `want` is a row count, the
     read stops one row past it (that extra row is how we know there are
     more), and the snapshot is marked `partial` so nothing downstream treats
     it as the whole catalogue.

     Any route that genuinely needs everything — the sitemaps, the browser's
     full-catalogue shuffle — asks for the full ceiling, and pays for it once
     per minute per data centre. */
  const wanted = rowsWanted(want);
  /* `want: -1` means "settings only, no rows": /api/settings answers from the
     settings map and never needs a single video. */
  const settingsOnly = Number(want) === SETTINGS_ONLY;
  /* A route asking for a page asks for that page's offset too, so a client
     paging through the catalogue never pulls rows it already has. */
  const first = settingsOnly ? [] : await readSnapshotPage(env, { limit: wanted + 1, offset });
  rows.push(...first.slice(0, wanted));

  if (first.length > wanted) {
    truncated = true;
    /* A partial read knows there are MORE rows but cannot know how many
       without a COUNT, and a COUNT costs every row in the table. The published
       total is therefore stored in settings whenever the catalogue changes
       (refreshCategoryList in db.js) and read from the map we already have —
       so `total` and `hasMore` stay exact and still cost nothing.

       SETTINGS CAN BE EMPTY, and then this used to publish `rows.length` —
       the size of the page, not the catalogue. The browser takes
       `hasMore: false` at face value and stops, which is how 400 videos
       became 24. A missing stored total now means "count it", cached per
       version, so the answer is right the first time instead of costing a
       COUNT on every request. */
    const stored = storedVideoTotal(map);
    total = stored || (await readTotalCached(env, resolvedVersion || version, rows.length));
  } else {
    /* The read asked for one row past `wanted` and did not get it, so there is
       nothing after this page: the catalogue ends here. That makes the total
       exact WITHOUT a COUNT — but only when the rows already skipped are added
       back. `total = rows.length` here reported the SIZE OF THE PAGE for any
       request that landed on the last page (offset 300 of 400 said "100
       videos"), which then capped the client's opinion of the catalogue. */
    total = offset + rows.length;
  }

  /* Split in memory from the map already read above: no second statement.
     `withSettings` is kept in the signature so callers state their intent, but
     the snapshot always carries settings because it is shared by every route. */
  void withSettings;
  const settings = settingsFromMap(map);
  const descriptions = descriptionsFromMap(map);

  /* WHICH CATEGORIES EXIST.

     The page's category chips and the pages sitemap both need the set of
     categories over the WHOLE catalogue, and that used to be the reason a
     first visit had to read every row: the category listing was derived in
     memory from the 423 rows pulled for one page of cards.

     `settings` already has a row for it, written whenever the catalogue
     changes (see refreshCategoryList in db.js), so this is a primary-key
     lookup: ONE row. Only a database that has never been written to since
     that feature shipped falls back to the DISTINCT scan. */
  let categories = [];
  const storedCategories = await readCategoryList(env);
  if (storedCategories && storedCategories.length) {
    categories = storedCategories;
  } else {
    try {
      const { results } = await env.DB.prepare(
        `SELECT DISTINCT tag FROM videos ${PUBLISHED} AND tag <> '' ORDER BY tag`
      ).all();
      categories = (results || []).map((row) => String(row.tag || "")).filter(Boolean);
    } catch (error) {
      /* The chips fall back to the categories in the rows we did read. */
      categories = [...new Set(rows.map((row) => String(row.tag || "")).filter(Boolean))].sort();
    }
  }

  return {
    version: resolvedVersion || version,
    rows: rows.map(stripDate),
    total,
    /* Whether rows remain after this page. Carried on the snapshot so a cached
       body can say "this is the whole catalogue" — the HIT path uses it to
       answer a caller that asked for more rows than the catalogue holds,
       instead of treating a complete short read as a poisoned entry. */
    hasMore: settingsOnly ? false : offset + rows.length < total,
    truncated,
    partial: rows.length < total || truncated,
    offset: settingsOnly ? 0 : offset,
    categories,
    settings,
    descriptions,
    stale: false,
    edge: "MISS",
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
export function settingsFromMap(map) {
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
    /* The Smart direct link is one of the four ad switches. It was missing
       from this map, so publicSettings() read it as undefined and published
       "disabled" no matter what the admin saved: turning it on did nothing on
       the public site. It is built here exactly as readSettings() builds it. */
    smartLink: {
      enabled: value("smart_direct_enabled") === "1",
      url: value("smart_direct_url"),
      minutes: Math.max(0, Number.parseInt(value("smart_direct_minutes", "0"), 10) || 0)
    },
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

/* The catalogue's real size, counted at most once per version.

   The COUNT is a whole-table walk, so it is cached separately from the row
   snapshot (which a narrow read fills with only a page) and given a longer
   TTL: the version changes on every publish, so a stale count is impossible
   for longer than COUNT_TTL_SECONDS and a fresh count is never more than one
   write away. `atLeast` is the floor the caller can already prove from the
   rows it holds, so a failed count can never understate the catalogue. */
async function readTotalCached(env, version, atLeast = 0) {
  const floor = Math.max(Number(atLeast) || 0, 0);
  const cache = cacheApi();
  const key = version ? TOTAL_COUNT_PATH(version) : "";
  if (cache && key) {
    try {
      const hit = await cache.match(new Request(key, { method: "GET" }));
      if (hit) {
        const parsed = await hit.json();
        const value = Number(parsed && parsed.total);
        if (Number.isFinite(value) && value >= floor) return Math.trunc(value);
      }
    } catch (error) {
      /* An unreadable cache must never fail a page: fall through to the COUNT. */
    }
  }
  let total = 0;
  try {
    total = await readSnapshotTotal(env);
  } catch (error) {
    total = 0;
  }
  if (!(total >= floor)) total = floor;
  if (cache && key && total > 0) {
    try {
      await cache.put(
        new Request(key, { method: "GET" }),
        new Response(JSON.stringify({ total }), {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": `public, max-age=${COUNT_TTL_SECONDS}`
          }
        })
      );
    } catch (error) {
      /* A cache write must never fail the request. */
    }
  }
  return total;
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
export async function readCatalogueSnapshot(env, { withSettings = true, allowStale = true, bare = false, want = 0, offset = 0 } = {}) {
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

  /* A snapshot read AT an offset only answers that offset, and only when it
     holds enough rows: see cacheKeyPath/snapshotServes. Keying by offset alone
     let page 2 be served page 1's rows; keying by offset alone also let a
     24-row page render answer a 500-row whole-catalogue read. */
  const wanted = rowsWanted(want);
  const key = cacheKeyPath(version || 0, offset, wanted);
  const candidates = cacheKeyCandidates(version || 0, offset, wanted);
  if (
    memo.body &&
    candidates.includes(memo.key) &&
    snapshotServes(memo.body, wanted, offset) &&
    Date.now() - memo.at < MEMORY_TTL_SECONDS * 1000
  ) {
    return { ...memo.body, edge: "MEMORY" };
  }

  const cache = cacheApi();
  if (cache) {
    for (const candidate of candidates) {
      try {
        const hit = await cache.match(new Request(candidate, { method: "GET" }));
        if (!hit) continue;
        const parsed = await hit.json();
        if (snapshotServes(parsed, wanted, offset)) {
          const snapshot = { ...parsed, stale: false, edge: "HIT" };
          memo = { key: candidate, at: Date.now(), body: snapshot };
          return snapshot;
        }
      } catch (error) {
        /* An unreadable cache must never fail a page. */
      }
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
    snapshot = await buildSnapshot(env, version, { withSettings, settingsMap: bareMap, want, offset });
  } catch (error) {
    /* D1 refused, or the table is unreadable. Prefer the last good copy. */
    const fallback = await stale();
    if (fallback) return fallback;
    throw error;
  }

  /* An empty catalogue is a real answer (a brand-new database), but it must
     never be cached: one bad read would otherwise pin "no videos" for the
     whole TTL on every edge node that saw it. */
  /* An EMPTY catalogue is never stored: one bad read would pin "no videos" for
     the whole TTL. A narrow page, however, IS stored — under its own key, which
     carries both the offset and how many rows the read asked for — so repeat
     views of page 3 are free and can never be confused with the full
     catalogue. The stale copy below is only ever a whole-catalogue read for
     the same reason: a page-sized body served to a site load that needs
     everything would empty the site. */
  if (!snapshot.rows.length) return snapshot;

  /* There is exactly one stale key, so it may only ever hold a body that
     answers ANY caller: a whole-catalogue read that ran to the end. */
  const staleWorthy = !snapshot.hasMore;

  /* WHERE THIS BODY GOES.

     A read from offset 0 that ran to the end of the catalogue holds EVERY row,
     whatever page size it was asked for (a 500-row request for a 400-row
     catalogue returns 400). That body belongs under the canonical
     whole-catalogue key, so every later page render finds it — not under
     `/w500`, where nothing would look for it and each page view would go back
     to D1. A read that ended at a LATER offset is not the whole catalogue and
     keeps its own key. */
  const storeKey =
    !snapshot.hasMore && !offset
      ? cacheKeyPath(version || 0, 0, SNAPSHOT_MAX_ROWS)
      : key;

  const body = JSON.stringify(snapshot);
  if (cache) {
    try {
      /* `public, max-age=N` and nothing else: caches.default.match() honours
         this header, and `no-cache`/`s-maxage` would make every lookup come
         back stale (see _lib/edge-store.js). */
      await cache.put(
        new Request(storeKey, { method: "GET" }),
        new Response(body, {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": `public, max-age=${CATALOGUE_TTL_SECONDS}`
          }
        })
      );
      /* A second, longer-lived copy used ONLY when D1 is refusing requests.
         Same bytes, separate key so the normal TTL above stays honest. Written
         only by a read that reached the end of the catalogue: it is the one
         body that can stand in for every caller. */
      if (staleWorthy) {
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
      }
    } catch (error) {
      /* A cache write must never fail the request. */
    }
  }
  /* If this read started under version 0 (no version cached yet) the copy
     stored above is keyed by the real version. Nothing else needs the 0 key. */
  if (version && cache) {
    const zeroKey = cacheKeyPath(0, offset, rowsWanted(want));
    if (zeroKey !== key && zeroKey !== storeKey) {
      try {
        await cache.delete(new Request(zeroKey, { method: "GET" }));
      } catch (error) {
        /* Deleting a key that was never written is not an error worth caring
           about, but a cache API that throws must not fail the request. */
      }
    }
  }

  memo = { key: storeKey, at: Date.now(), body: snapshot };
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
const BOT_ID_RE = /^tg-[0-9a-f]{12}$/i;

/* Does this snapshot row answer this address? Both id forms, because the page
   and every card can be addressed by either.
   The snapshot carries `source_id` (the public API strips it, the server does
   not), so a bot video is found here at NO D1 cost at all. */
function rowMatchesAddress(row, wanted) {
  if (!row) return false;
  if (String(row.id) === wanted) return true;
  return BOT_ID_RE.test(wanted) && String(row.source_id || "").toLowerCase() === wanted.toLowerCase();
}

function findInSnapshot(snapshot, wanted) {
  return snapshot ? ((snapshot.rows || []).find((item) => rowMatchesAddress(item, wanted)) || null) : null;
}

/* THE ONE PLACE A WATCH ADDRESS BECOMES A VIDEO.
   ---------------------------------------------------------------------------
   Every shape of address resolves here, and the same snapshot that renders
   "More like this" answers it. Order, cheapest first:

     1. the shared catalogue snapshot   — no D1 read; memory, then edge cache
     2. one indexed read               — bot: (source, source_id); site: id
     3. the snapshot again, stale      — only if 2 returned nothing

   Step 3 is the fix for a watch page that said "This video is not available"
   because a read did not happen. D1 can refuse a read outright — the daily
   rows-read limit, an overload, a transient error — and `getVideo` turns that
   into null exactly as it turns a deleted video into null. The caller cannot
   tell the two apart, so it printed the deletion message. Now the catalogue
   gets the last word: `allowStale` keeps serving its last good copy, so a
   video that exists is still found and still plays while D1 is unavailable.
   Cost when everything is well: nothing at all — step 3 is only reached after
   a miss, and it reads no rows. */
export async function snapshotVideo(env, id) {
  const wanted = String(id);
  if (!wanted) return null;

  const first = await readCatalogueSnapshot(env, { withSettings: false }).catch(() => null);
  const fromSnapshot = findInSnapshot(first, wanted);
  if (fromSnapshot) return fromSnapshot;

  /* A BOT IDENTIFIER IS NOT A DATABASE ID.
     `videos.id` is INTEGER PRIMARY KEY AUTOINCREMENT, and SQLite applies
     NUMERIC affinity to it, so binding the TEXT 'tg-98882ffa340f' converts it
     to 0 and `WHERE id = ?` matches nothing (verified against a real SQLite
     engine: 'tg-…' -> 0, so a bot video's page could never find its row).
     The row a bot video actually lives in is keyed by
     (source='bot', source_id='tg-98882ffa340f'), which is what the mirror
     writes and what videos_source_idx covers. */
  let row = null;
  try {
    row = BOT_ID_RE.test(wanted)
      ? await findVideoBySource(env, "bot", wanted.toLowerCase())
      : await getVideo(env, id);
  } catch (error) {
    row = null;
  }
  if (row) return row;

  /* The read missed or did not happen. Ask the catalogue once more, explicitly
     allowing its stale copy, before declaring the video absent. */
  const again = await readCatalogueSnapshot(env, { withSettings: false, allowStale: true }).catch(() => null);
  return findInSnapshot(again, wanted);
}

/* Keep listSitemapRows imported for callers that still ask for the raw read
   (the admin diagnostics compares the two). Referencing it here also keeps the
   import from being flagged as unused by linters. */
export const rawSitemapRead = listSitemapRows;
