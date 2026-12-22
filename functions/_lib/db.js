/* ============================================================================
   D1 data access. The schema is created automatically on first use (cheap
   `CREATE TABLE IF NOT EXISTS` guarded by an in-isolate promise), and the same
   statements live in schema.sql for `wrangler d1 execute`.
   ========================================================================== */

import { cacheApi } from "./edge-cache.js";

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    creator TEXT NOT NULL DEFAULT '',
    thumbnail_url TEXT NOT NULL DEFAULT '',
    video_url TEXT NOT NULL DEFAULT '',
    embed_url TEXT NOT NULL DEFAULT '',
    /* A pasted embed code is never stored. A Telegram post widget is kept as
       its type plus the post reference ("channel/123"); the watch page builds
       the widget itself from those two values. Empty for every other row. */
    embed_type TEXT NOT NULL DEFAULT '',
    embed_post TEXT NOT NULL DEFAULT '',
    /* The inert extras of an embed, JSON — never markup. An iframe keeps its
       integer width/height; a script widget keeps its data-* attributes and
       its container id. The watch page rebuilds the sandboxed frame from these
       columns alone. */
    embed_data TEXT NOT NULL DEFAULT '',
    duration TEXT NOT NULL DEFAULT '',
    duration_seconds INTEGER NOT NULL DEFAULT 0,
    "views" TEXT NOT NULL DEFAULT '',
    tag TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    caption TEXT NOT NULL DEFAULT '',
    orientation TEXT NOT NULL DEFAULT 'horizontal',
    featured INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'site',
    source_id TEXT NOT NULL DEFAULT '',
    thumb_source TEXT NOT NULL DEFAULT '',
    /* 1200x630 JPG link preview in R2 (/api/media/share/...). Empty until the
       admin generates one; the watch page falls back to the thumbnail. */
    share_image_url TEXT NOT NULL DEFAULT '',
    tg_chat TEXT,
    tg_message_id INTEGER,
    source_url TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS videos_order_idx
     ON videos (featured DESC, pinned DESC, created_at DESC)`,
  /* Covering index for the public feed: pinned/date order + the card fields.
     The old query wrapped created_at in datetime(), which made this index
     unusable and forced a full scan + sort on every page load. */
  `CREATE INDEX IF NOT EXISTS videos_feed_idx
     ON videos (featured DESC, pinned DESC, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS videos_created_idx ON videos (created_at DESC)`,
  /* Public feed order: strictly newest-first. The date stays on the server;
     this index is what makes the sorted, paginated list cheap. */
  `CREATE INDEX IF NOT EXISTS videos_recency_idx ON videos (created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS videos_duration_idx ON videos (duration_seconds)`,
  `CREATE INDEX IF NOT EXISTS videos_pinned_idx ON videos (pinned, featured)`,
  `CREATE INDEX IF NOT EXISTS videos_tag_idx ON videos (tag)`,
  /* COVERING index for the public catalogue read.
     The snapshot query is `... WHERE video_url <> '' OR embed_url <> '' OR
     embed_post <> '' ORDER BY created_at DESC, id DESC`. Without a covering
     index SQLite walks the recency index and then fetches each row from the
     table to evaluate the WHERE and read the payload columns — the expensive
     part on a large table. This index carries the three published columns and
     the ordering key, so the walk is index-only. */
  `CREATE INDEX IF NOT EXISTS videos_published_idx
     ON videos (created_at DESC, id DESC, video_url, embed_url, embed_post)`,
  /* Shorts/Movies filter on a duration range and sort by date. */
  `CREATE INDEX IF NOT EXISTS videos_short_idx
     ON videos (duration_seconds, created_at DESC, id DESC)`,
  /* The bot mirror looks each feed row up by (source, source_id). Without this
     index it scans the whole table once per row on every sync. */
  `CREATE INDEX IF NOT EXISTS videos_source_idx ON videos (source, source_id)`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  /* Rows that came from another catalogue (the Telegram bot's own KV feed).
     The site mirrors them into `videos` so the admin panel and the public page
     read the same table. A deletion has to be remembered here, otherwise the
     next sync would bring the video back. */
  `CREATE TABLE IF NOT EXISTS deleted_sources (
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    deleted_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (source, source_id)
  )`,
  `CREATE TABLE IF NOT EXISTS login_attempts (
    ip TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    first_at INTEGER NOT NULL DEFAULT 0,
    blocked_until INTEGER NOT NULL DEFAULT 0
  )`,
  /* Small images (captured card thumbnails) when the R2 MEDIA binding is not
     configured. Videos are never stored here — they still need R2. Keeping the
     admin's "Fix missing thumbnails" tool usable is worth a few KB per row. */
  `CREATE TABLE IF NOT EXISTS stored_media (
    id TEXT PRIMARY KEY,
    content_type TEXT NOT NULL DEFAULT '',
    data TEXT NOT NULL DEFAULT '',
    bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  /* Rows read, accumulated per day. Only written when the diagnostics sampler
     is switched on, so it costs nothing in normal traffic. `route` is the
     shape of a request ("GET /api/videos"), not a URL: five rows per request
     at most, so the table stays a few KB a day and reading it is trivial. */
  `CREATE TABLE IF NOT EXISTS read_usage (
    day TEXT NOT NULL,
    route TEXT NOT NULL,
    queries INTEGER NOT NULL DEFAULT 0,
    rows_read INTEGER NOT NULL DEFAULT 0,
    hits INTEGER NOT NULL DEFAULT 0,
    last_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (day, route)
  )`,
  /* Requests per day, split by what asked: a browser, Googlebot, another
     crawler, or the site's own scripts. A read bill with no traffic mix in it
     is a number you cannot act on. */
  `CREATE TABLE IF NOT EXISTS traffic_usage (
    day TEXT NOT NULL,
    family TEXT NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0,
    last_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (day, family)
  )`
];

const DEFAULT_SETTINGS = {
  site_name: "BootyMansion",
  telegram_url: "",
  cam_girls_url: ""
};

/* Columns added after the first release. Databases created by an older build
   get them through this list; fresh databases already have them in SCHEMA.
   `ALTER TABLE ... ADD COLUMN` cannot be made conditional in SQLite, so each one
   is attempted and a "duplicate column" error is ignored. */
const LATE_COLUMNS = [
  ["tg_chat", "ALTER TABLE videos ADD COLUMN tg_chat TEXT"],
  ["tg_message_id", "ALTER TABLE videos ADD COLUMN tg_message_id INTEGER"],
  /* The page a scraped row came from. Kept separately from video_url because a
     mirrored file lives in R2 under a fresh key every time — without this, the
     same page pasted twice looked like a different video. */
  ["source_url", "ALTER TABLE videos ADD COLUMN source_url TEXT NOT NULL DEFAULT ''"],
  /* Real length in seconds. `duration` stays as the m:ss label the cards show;
     this column is what the Shorts rule reads (under 60s = Short), so the same
     video behaves the same whether it arrived from /admin, a link or Telegram. */
  ["duration_seconds", "ALTER TABLE videos ADD COLUMN duration_seconds INTEGER NOT NULL DEFAULT 0"],
  /* The longer description shown under the title (home hero, watch page). */
  ["caption", "ALTER TABLE videos ADD COLUMN caption TEXT NOT NULL DEFAULT ''"],
  /* Every tag of a video, comma separated. `tag` stays the one shown on the
     card corner; `tags` is what the "more like this" ranking compares. */
  ["tags", "ALTER TABLE videos ADD COLUMN tags TEXT NOT NULL DEFAULT ''"],
  /* Where the row came from: "site" (added in the admin panel) or "bot" (the
     Telegram bot's own catalogue, mirrored in). */
  ["source", "ALTER TABLE videos ADD COLUMN source TEXT NOT NULL DEFAULT 'site'"],
  /* The id of the row in its original catalogue, so a mirror can be matched. */
  ["source_id", "ALTER TABLE videos ADD COLUMN source_id TEXT NOT NULL DEFAULT ''"],
  /* How the thumbnail was made: "manual" (uploaded by the admin), "auto" (a
     frame captured from the file), "telegram" (Telegram's own poster) or
     "embed" (the provider's thumbnail). A manual thumbnail always wins. */
  ["thumb_source", "ALTER TABLE videos ADD COLUMN thumb_source TEXT NOT NULL DEFAULT ''"],
  /* Stable R2 URL of the generated 1200x630 share image for link previews. */
  ["share_image_url", "ALTER TABLE videos ADD COLUMN share_image_url TEXT NOT NULL DEFAULT ''"],
  /* How a pasted embed code is played: '' (an ordinary embed link), "telegram"
     (the post widget), "iframe" or "script" (a sandboxed third-party widget). */
  ["embed_type", "ALTER TABLE videos ADD COLUMN embed_type TEXT NOT NULL DEFAULT ''"],
  /* The Telegram post reference the widget is built from: "channel/123". */
  ["embed_post", "ALTER TABLE videos ADD COLUMN embed_post TEXT NOT NULL DEFAULT ''"],
  /* JSON extras of an embed: iframe width/height, or a widget's data-*
     attributes and container id. Never markup. */
  ["embed_data", "ALTER TABLE videos ADD COLUMN embed_data TEXT NOT NULL DEFAULT ''"]
];

/* One Telegram message may only ever produce one row: webhook updates are
   retried by Telegram, and a retried update must not duplicate a video. */
const LATE_INDEXES = [
  "CREATE UNIQUE INDEX IF NOT EXISTS videos_tg_idx ON videos (tg_chat, tg_message_id)",
  "CREATE INDEX IF NOT EXISTS videos_feed_idx ON videos (featured DESC, pinned DESC, created_at DESC, id DESC)",
  "CREATE INDEX IF NOT EXISTS videos_created_idx ON videos (created_at DESC)",
  "CREATE INDEX IF NOT EXISTS videos_recency_idx ON videos (created_at DESC, id DESC)",
  "CREATE INDEX IF NOT EXISTS videos_duration_idx ON videos (duration_seconds)",
  "CREATE INDEX IF NOT EXISTS videos_pinned_idx ON videos (pinned, featured)",
  "CREATE INDEX IF NOT EXISTS videos_tag_idx ON videos (tag)",
  "CREATE INDEX IF NOT EXISTS videos_source_idx ON videos (source, source_id)",
  "CREATE INDEX IF NOT EXISTS videos_published_idx ON videos (created_at DESC, id DESC, video_url, embed_url, embed_post)",
  "CREATE INDEX IF NOT EXISTS videos_short_idx ON videos (duration_seconds, created_at DESC, id DESC)"
];

async function migrate(env) {
  const { results } = await env.DB.prepare("PRAGMA table_info(videos)").all();
  const existing = new Set((results || []).map((row) => row.name));
  for (const [name, sql] of LATE_COLUMNS) {
    if (existing.has(name)) continue;
    try {
      await env.DB.prepare(sql).run();
    } catch (error) {
      if (!/duplicate column/i.test(String(error && error.message))) throw error;
    }
  }
  for (const sql of LATE_INDEXES) {
    try {
      await env.DB.prepare(sql).run();
    } catch (error) {
      /* An index that already exists, or duplicate rows from before the index
         existed, must not take the whole site down. */
      if (!/already exists|UNIQUE constraint/i.test(String(error && error.message))) throw error;
    }
  }
}

/* Bump this whenever SCHEMA, LATE_COLUMNS or LATE_INDEXES changes: it is what
   tells a cold isolate that the bootstrap is already done.
   2026-12-21: the embed_data column shipped (PR #57) WITHOUT a bump here, so
   migrate() was skipped on the live database, every query naming embed_data
   failed ("no such column") and the catalogue went blank until the column was
   added by hand. If you change anything below, BUMP THIS LINE. */
const SCHEMA_REVISION = "2026-12-21.1";

/* Fingerprint of the schema structures below. The test suite recomputes it —
   if SCHEMA, LATE_COLUMNS or LATE_INDEXES change without this value changing,
   the test fails. That is the mechanical reminder to also bump
   SCHEMA_REVISION above: the revision is what makes a running site re-run the
   migration, and forgetting it is what blanked bootymansion.com on 2026-12-21. */
export function computeSchemaFingerprint() {
  const text = JSON.stringify([SCHEMA, LATE_COLUMNS, LATE_INDEXES]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
export const SCHEMA_FINGERPRINT = "f607f39c";
const SCHEMA_REVISION_KEY = "schema_revision";

/* Which revision this isolate has already confirmed. */
let schemaRevisionSeen = "";
let schemaPromise = null;

async function schemaIsCurrent(env) {
  if (schemaRevisionSeen === SCHEMA_REVISION) return true;
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
      .bind(SCHEMA_REVISION_KEY)
      .first();
    if (row && String(row.value) === SCHEMA_REVISION) {
      schemaRevisionSeen = SCHEMA_REVISION;
      return true;
    }
  } catch (error) {
    /* No settings table yet, which means a brand-new database. */
  }
  return false;
}

/**
 * Makes sure the schema exists.
 *
 * This used to run on a large number of call sites, and every cold isolate
 * re-ran the whole thing: 31 statements (CREATE TABLE + 12 CREATE INDEX +
 * PRAGMA table_info + 14 ALTER attempts + 30 seed INSERTs) per isolate. D1
 * charges those statements against the daily rows-read, so this alone could
 * eat a noticeable slice of the budget for no work at all.
 *
 * Now the revision that was applied is recorded in `settings`, so a fresh
 * isolate costs ONE point read to find out it has nothing to do. The full
 * bootstrap only ever runs on a genuinely new database, or after a deploy
 * that changed SCHEMA_REVISION.
 */
export function ensureSchema(env) {
  if (!env.DB) throw new Error("Missing D1 binding named DB");
  if (schemaRevisionSeen === SCHEMA_REVISION) return Promise.resolve();
  if (!schemaPromise) {
    schemaPromise = (async () => {
      if (await schemaIsCurrent(env)) return;
      await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
      await migrate(env);
      const seed = env.DB.prepare(
        "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)"
      );
      await env.DB.batch(Object.entries(DEFAULT_SETTINGS).map(([key, value]) => seed.bind(key, value)));
      /* Record the revision LAST: if anything above threw, the next isolate
         tries again rather than assuming a half-built schema is finished. */
      await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
        .bind(SCHEMA_REVISION_KEY, SCHEMA_REVISION)
        .run();
      schemaRevisionSeen = SCHEMA_REVISION;
    })().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

export const VIDEO_COLUMNS = [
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
  "views",
  "tag",
  "tags",
  "caption",
  "orientation",
  "featured",
  "pinned",
  "source",
  "source_id",
  "thumb_source",
  "share_image_url",
  "source_url",
  "created_at"
].join(", ");

export async function listVideos(env) {
  const { results } = await env.DB.prepare(
    `SELECT ${VIDEO_COLUMNS} FROM videos
     ORDER BY featured DESC, pinned DESC, created_at DESC, id DESC`
  ).all();
  return results || [];
}

export async function listPublishedVideos(env) {
  const { results } = await env.DB.prepare(
    `SELECT ${VIDEO_COLUMNS} FROM videos
     WHERE video_url <> '' OR embed_url <> '' OR embed_post <> ''
     ORDER BY featured DESC, pinned DESC, created_at DESC, id DESC`
  ).all();
  return results || [];
}

/* ---- the sitemap's own read ---------------------------------------------
   The sitemap needs every published row with the fields a video entry quotes:
   the title, the caption (its description), the thumbnail, both source URLs and
   the length. That is NOT the card payload — cards deliberately carry no
   caption and no playable URL — and it must not stop at the card feed's
   2,000-row ceiling.

   The date is used for the ORDER BY only and is never selected, exactly like
   every other public query on this site: upload dates are hidden on purpose. */

export const SITEMAP_COLUMNS = [
  "id",
  "title",
  "caption",
  "thumbnail_url",
  "video_url",
  "embed_url",
  "embed_type",
  "embed_post",
  "duration_seconds",
  "duration",
  "tag",
  "tags",
  "orientation"
].join(", ");

/**
 * Every published row, newest first, in pages.
 *
 * @param {object} env
 * @param {object} [options]
 * @param {number} [options.pageSize] rows per query (default 1,000)
 * @param {number} [options.maxRows]  a hard ceiling so a runaway table can
 *                                    never pin a worker (default 60,000 —
 *                                    twelve full sitemap files)
 * @returns {Promise<{rows: object[], total: number, truncated: boolean}>}
 */
export async function listSitemapRows(env, { pageSize = 1000, maxRows = 60000 } = {}) {
  const count = await env.DB
    .prepare(`SELECT COUNT(*) AS total FROM videos ${PUBLISHED}`)
    .first();
  const total = Number(count && count.total) || 0;
  const ceiling = Math.min(total, maxRows, 60000);

  const rows = [];
  for (let offset = 0; offset < ceiling; offset += pageSize) {
    const { results } = await env.DB
      .prepare(`SELECT ${SITEMAP_COLUMNS} FROM videos ${PUBLISHED} ${RECENCY_ORDER} LIMIT ? OFFSET ?`)
      .bind(Math.min(pageSize, ceiling - offset), offset)
      .all();
    const page = results || [];
    rows.push(...page);
    /* A short page means the table ended early (a delete between queries). */
    if (page.length < pageSize) break;
  }

  /* A count with no rows behind it means the catalogue changed under us (or
     the read failed part-way): say "truncated", so a caller never mistakes a
     partial read for the whole table. */
  return { rows, total, truncated: total > rows.length };
}

/** The exact number of rows the sitemap query selects. Used by the admin
 *  diagnostics to answer "how many public videos are in the database?" without
 *  pulling 400 rows over the wire. */
export async function countSitemapRows(env) {
  const row = await env.DB
    .prepare(`SELECT COUNT(*) AS total FROM videos ${PUBLISHED}`)
    .first();
  return Number(row && row.total) || 0;
}

/* Only the fields a card actually renders. No caption/description, no play
   URLs (the watch page fetches those from /api/videos/:id), no internal
   source/Telegram bookkeeping. This is the payload that gets edge-cached. */
export const CARD_COLUMNS = [
  "id",
  "title",
  /* Keep the raw value: an empty thumbnail is a real "needs a picture" row.
     The client shows the logo placeholder and, for direct files, a lightweight
     first-frame fallback. */
  "thumbnail_url",
  /* 1 only for a picture actually saved for this video. The logo placeholder
     written by older builds does not count. */
  "CASE WHEN thumbnail_url <> '' AND thumbnail_url <> '/assets/embed-placeholder.webp' " +
    "THEN 1 ELSE 0 END AS has_thumb",
  /* Only rows with no saved picture and a direct playable file get a URL for
     the on-screen <video> first-frame fallback. Embeds get an empty string.
     Keep each CASE in ONE array entry: the list is joined with ", ". */
  "CASE WHEN (thumbnail_url = '' OR thumbnail_url = '/assets/embed-placeholder.webp') " +
    "AND video_url <> '' AND embed_url = '' AND embed_post = '' " +
    "THEN video_url ELSE '' END AS frame_url",
  "duration",
  "duration_seconds",
  /* Only the widget reference: the watch page needs it to know that this row
     plays as a Telegram post. It is never the pasted markup. */
  "embed_type",
  "embed_post",
  '"views"',
  "tag",
  "tags",
  /* Deliberately NO created_at / date / updated_at: the public list never
     ships an upload date. Newest-first order is applied by the SQL below. */
  "orientation",
  "featured",
  "pinned"
].join(", ");

/* A Telegram post is published by its widget value, not by a URL: without
   embed_post <> '' such a row would look like a draft and never show up. */
const PUBLISHED = "WHERE video_url <> '' OR embed_url <> '' OR embed_post <> ''";
/* Public rows are sorted here, on the server, strictly newest first. The
   date is used only for the ORDER BY and is never selected for the browser.
   created_at is stored as 'YYYY-MM-DD HH:MM:SS', so a plain DESC sort is
   chronological and uses videos_recency_idx. No datetime() wrapper.
   Pinned-first is applied in the browser from the pinned/featured flags. */
const RECENCY_ORDER = "ORDER BY created_at DESC, id DESC";

/* Count + page in one D1 batch (one round trip). `total` lets the client
   fetch the remaining 24-row pages in parallel and dedupe them safely. */
export async function listPublishedCardVideos(env, { limit = 24, offset = 0 } = {}) {
  const statements = [
    env.DB.prepare(`SELECT COUNT(*) AS total FROM videos ${PUBLISHED}`),
    env.DB.prepare(
      `SELECT ${CARD_COLUMNS} FROM videos ${PUBLISHED} ${RECENCY_ORDER} LIMIT ? OFFSET ?`
    ).bind(limit, offset)
  ];
  const [countResult, pageResult] = await env.DB.batch(statements);
  const total = Number(countResult?.results?.[0]?.total) || 0;
  return { videos: pageResult?.results || [], total };
}

export async function getVideo(env, id) {
  return env.DB.prepare(`SELECT ${VIDEO_COLUMNS} FROM videos WHERE id = ?`).bind(id).first();
}

/* Fields that must never leave the server on a PUBLIC response. The admin
   panel (which is authenticated) still reads the full row, dates included.
   A copy is returned so the original row stays intact for internal callers. */
const PUBLIC_DATE_FIELDS = [
  "created_at", "updated_at", "createdAt", "updatedAt",
  "date", "uploaded_at", "published_at", "posted", "timestamp"
];

export function publicVideo(row) {
  if (!row || typeof row !== "object") return row;
  const copy = { ...row };
  for (const field of PUBLIC_DATE_FIELDS) delete copy[field];
  return copy;
}

/* Only one video is featured at a time: setting the flag clears it everywhere
   else, so the home page always has exactly one pinned video to show. */
async function clearOtherFeatured(env, id) {
  await env.DB.prepare("UPDATE videos SET featured = 0 WHERE id <> ?").bind(id).run();
}

export async function insertVideo(env, values) {
  const result = await env.DB.prepare(
    `INSERT INTO videos
       (title, creator, thumbnail_url, video_url, embed_url, embed_type, embed_post,
        embed_data,
        duration, duration_seconds,
        "views", tag, tags, caption, orientation, featured, pinned, source, source_id,
        thumb_source, tg_chat, tg_message_id, source_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      values.title,
      values.creator,
      values.thumbnail_url,
      values.video_url,
      values.embed_url,
      values.embed_type || "",
      values.embed_post || "",
      values.embed_data || "",
      values.duration,
      values.duration_seconds || 0,
      values.views,
      values.tag,
      values.tags || "",
      values.caption || "",
      values.orientation,
      values.featured,
      values.pinned,
      values.source || "site",
      values.source_id || "",
      /* A picture that came with the Telegram message is Telegram's own. */
      values.thumb_source ||
        (values.thumbnail_url && (values.tg_chat || values.tg_message_id) ? "telegram" : ""),
      values.tg_chat === undefined ? null : values.tg_chat,
      values.tg_message_id === undefined ? null : values.tg_message_id,
      values.source_url === undefined ? "" : values.source_url,
      values.created_at === undefined || values.created_at === null
        ? new Date().toISOString().slice(0, 19).replace("T", " ")
        : values.created_at
    )
    .run();

  const id = result.meta && result.meta.last_row_id;
  if (values.featured && id) {
    await clearOtherFeatured(env, id);
  }
  return getVideo(env, id);
}

export async function updateVideo(env, id, values) {
  await env.DB.prepare(
    `UPDATE videos SET
       title = ?, creator = ?, thumbnail_url = ?, video_url = ?, embed_url = ?,
       embed_type = ?, embed_post = ?, embed_data = ?,
       duration = ?, duration_seconds = ?, "views" = ?, tag = ?, tags = ?, caption = ?,
       orientation = ?, featured = ?, pinned = ?, thumb_source = ?
     WHERE id = ?`
  )
    .bind(
      values.title,
      values.creator,
      values.thumbnail_url,
      values.video_url,
      values.embed_url,
      values.embed_type || "",
      values.embed_post || "",
      values.embed_data || "",
      values.duration,
      values.duration_seconds || 0,
      values.views,
      values.tag,
      values.tags || "",
      values.caption || "",
      values.orientation,
      values.featured,
      values.pinned,
      values.thumb_source || "",
      id
    )
    .run();

  if (values.featured) {
    await clearOtherFeatured(env, id);
  }
  return getVideo(env, id);
}

export async function deleteVideo(env, id) {
  await env.DB.prepare("DELETE FROM videos WHERE id = ?").bind(id).run();
}

/* Share images are generated in the admin's browser by /api/share-image. They
   are deliberately NOT part of insertVideo/updateVideo: editing a title or a
   caption must never wipe a good preview image. */
export async function setShareImage(env, id, url) {
  await env.DB
    .prepare("UPDATE videos SET share_image_url = ? WHERE id = ?")
    .bind(String(url || ""), id)
    .run();
  return getVideo(env, id);
}

/* ---- tiny D1 media store (used only when the R2 binding is absent) ------ */

export async function putStoredMedia(env, id, contentType, base64, bytes) {
  await env.DB.prepare(
    `INSERT INTO stored_media (id, content_type, data, bytes, created_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       content_type = excluded.content_type,
       data = excluded.data,
       bytes = excluded.bytes,
       created_at = excluded.created_at`
  ).bind(String(id), String(contentType || ""), String(base64 || ""), Number(bytes) || 0).run();
}

export async function getStoredMedia(env, id) {
  return env.DB.prepare(
    "SELECT content_type, data, bytes FROM stored_media WHERE id = ?"
  ).bind(String(id)).first();
}

export async function storedMediaCount(env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS total FROM stored_media").first();
  return Number(row && row.total) || 0;
}

/* ---- mirrored catalogues (the Telegram bot's own video list) ------------ */

/* The row that mirrors a given id of another catalogue, if it is known. */
/* Every source id already mirrored for one source, in ONE read.

   The mirror used to ask `findVideoBySource` once per remote row (and
   `isSourceDeleted` once per row besides). For a 400-row bot feed that is 800
   D1 queries per sync — on a 60-second timer, started from page loads. The
   mirror now reads both sets once and answers every "have I seen this?"
   question in memory. */
export async function knownSourceIds(env, source) {
  if (!source) return { existing: new Set(), deleted: new Set() };
  const [live, gone] = await env.DB.batch([
    env.DB.prepare("SELECT source_id FROM videos WHERE source = ?").bind(source),
    env.DB.prepare("SELECT source_id FROM deleted_sources WHERE source = ?").bind(source)
  ]);
  const ids = (result) =>
    new Set((result?.results || []).map((row) => String(row.source_id || "")).filter(Boolean));
  return { existing: ids(live), deleted: ids(gone) };
}

export async function findVideoBySource(env, source, sourceId) {
  if (!source || !sourceId) return null;
  return env.DB
    .prepare(`SELECT ${VIDEO_COLUMNS} FROM videos WHERE source = ? AND source_id = ? LIMIT 1`)
    .bind(source, sourceId)
    .first();
}

/* Remembers that a mirrored row was deleted, so the next sync does not
   bring it back. */
export async function markSourceDeleted(env, source, sourceId) {
  if (!source || !sourceId) return;
  await env.DB
    .prepare(
      "INSERT OR IGNORE INTO deleted_sources (source, source_id) VALUES (?, ?)"
    )
    .bind(source, sourceId)
    .run();
}

export async function isSourceDeleted(env, source, sourceId) {
  if (!source || !sourceId) return false;
  const row = await env.DB
    .prepare("SELECT source_id FROM deleted_sources WHERE source = ? AND source_id = ?")
    .bind(source, sourceId)
    .first();
  return Boolean(row);
}

/* ---- telegram source tracking ------------------------------------------ */

export async function findVideoByTelegram(env, chat, messageId) {
  return env.DB
    .prepare(`SELECT ${VIDEO_COLUMNS} FROM videos WHERE tg_chat = ? AND tg_message_id = ?`)
    .bind(String(chat), Number(messageId))
    .first();
}

/* Scraped links are deduped on the playable URL: re-pasting a page (or a
   Telegram webhook retry) must not add the same video twice. */
export async function findVideoBySourceUrl(env, urls) {
  const values = [...new Set((urls || []).filter((url) => typeof url === "string" && url))];
  if (!values.length) return null;

  const placeholders = values.map(() => "?").join(", ");
  return env.DB
    .prepare(
      `SELECT ${VIDEO_COLUMNS} FROM videos
     WHERE source_url IN (${placeholders})
        OR video_url IN (${placeholders})
        OR embed_url IN (${placeholders})
     LIMIT 1`
    )
    .bind(...values, ...values, ...values)
    .first();
}

/* Where a row came from, so /delete can also remove the channel message. */
export async function getVideoSourceRefs(env, id) {
  return env.DB
    .prepare("SELECT tg_chat, tg_message_id, source, source_id FROM videos WHERE id = ?")
    .bind(id)
    .first();
}

export async function setVideoFlags(env, id, { featured, pinned }) {
  if (featured !== undefined) {
    await env.DB.prepare("UPDATE videos SET featured = ? WHERE id = ?").bind(featured, id).run();
    if (featured) {
      await clearOtherFeatured(env, id);
    }
  }
  if (pinned !== undefined) {
    await env.DB.prepare("UPDATE videos SET pinned = ? WHERE id = ?").bind(pinned, id).run();
  }
  return getVideo(env, id);
}

/* ---- settings ---------------------------------------------------------- */

function parseAttrs(value) {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    /* A corrupt attribute blob must never break the settings read. */
    return {};
  }
}

/* Everything the admin panel edits. `readSettings` returns all of it (the panel
   is authenticated); `publicSettings` below is the only shape that may leave
   the server unauthenticated. */
export async function readSettings(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
  const map = Object.fromEntries((results || []).map((row) => [row.key, row.value]));
  return {
    siteName: map.site_name ?? DEFAULT_SETTINGS.site_name,
    telegramUrl: map.telegram_url ?? DEFAULT_SETTINGS.telegram_url,
    camGirlsUrl: map.cam_girls_url ?? DEFAULT_SETTINGS.cam_girls_url,
    botFeedUrl: map.bot_feed_url ?? "",
    /* The "Smart direct link" ad: one https address opened on the first video
       tap on the public site. Enabled flag and the minimum minutes between
       pop-ups beside it. Distinct from the legacy raw-HTML ad_smartlink_* keys
       (which are deleted on ad saves) — these are plain values. */
    smartLink: {
      enabled: map.smart_direct_enabled === "1",
      url: map.smart_direct_url ?? "",
      minutes: Math.max(0, Number.parseInt(map.smart_direct_minutes, 10) || 0)
    },
    ads: {
      popunder: {
        enabled: map.ad_popunder_enabled === "1",
        src: map.ad_popunder_src ?? "",
        attrs: parseAttrs(map.ad_popunder_attrs)
      },
      socialBar: {
        enabled: map.ad_socialbar_enabled === "1",
        src: map.ad_socialbar_src ?? "",
        attrs: parseAttrs(map.ad_socialbar_attrs)
      },
      nativeBanner: {
        enabled: map.ad_native_enabled === "1",
        src: map.ad_native_src ?? "",
        attrs: parseAttrs(map.ad_native_attrs),
        containerId: map.ad_native_container ?? ""
      }
    }
  };
}

export const SETTINGS_KEYS = {
  siteName: "site_name",
  telegramUrl: "telegram_url",
  camGirlsUrl: "cam_girls_url",
  botFeedUrl: "bot_feed_url",
  adPopunderEnabled: "ad_popunder_enabled",
  adPopunderSrc: "ad_popunder_src",
  adPopunderAttrs: "ad_popunder_attrs",
  adSocialBarEnabled: "ad_socialbar_enabled",
  adSocialBarSrc: "ad_socialbar_src",
  adSocialBarAttrs: "ad_socialbar_attrs",
  adNativeEnabled: "ad_native_enabled",
  adNativeSrc: "ad_native_src",
  adNativeAttrs: "ad_native_attrs",
  adNativeContainer: "ad_native_container",
  smartDirectUrl: "smart_direct_url",
  smartDirectEnabled: "smart_direct_enabled",
  smartDirectMinutes: "smart_direct_minutes"
};

/* Keys from the previous, raw-HTML ad fields. They are deleted the first time
   the admin saves an ad, so no pasted markup lingers in the database. */
const LEGACY_SETTING_KEYS = ["ad_banner_code", "ad_native_code", "ad_smartlink_url", "ad_smartlink_code"];

/* The three ad placements are the only ad shapes the site supports. */
export const AD_PLACEMENTS = ["popunder", "socialBar", "nativeBanner"];

/* Public settings — and NOTHING else. No bot feed URL, no pasted snippets, no
   admin state. An ad's address is only published while it is enabled and has a
   saved script, so a disabled or cleared ad is invisible to the public API (and
   the site has nothing to inject). */
export function publicSettings(settings) {
  const ads = (settings && settings.ads) || {};
  const pick = (slot, needsContainer) => {
    const ad = ads[slot] || {};
    const ready =
      ad.enabled === true &&
      typeof ad.src === "string" &&
      /^https:\/\//i.test(ad.src) &&
      (!needsContainer || (typeof ad.containerId === "string" && ad.containerId.length > 0));

    return ready
      ? {
          enabled: true,
          src: ad.src,
          attrs: ad.attrs && typeof ad.attrs === "object" ? ad.attrs : {},
          containerId: typeof ad.containerId === "string" ? ad.containerId : ""
        }
      : { enabled: false, src: "", attrs: {}, containerId: "" };
  };

  return {
    siteName: settings.siteName,
    telegramUrl: settings.telegramUrl,
    camGirlsUrl: settings.camGirlsUrl,
    /* The Smart direct link follows the same rule as the ad slots: the address
       is only published while the feature is enabled and the address is a
       valid https URL, so a disabled or cleared link is invisible to the
       public API (and the site has nothing to open). */
    smartLink: (() => {
      const link = (settings && settings.smartLink) || {};
      const ready =
        link.enabled === true &&
        typeof link.url === "string" &&
        /^https:\/\/\S+$/i.test(link.url) &&
        link.url.length <= 2000;
      return {
        enabled: ready === true,
        url: ready ? link.url : "",
        minutes: Number.isFinite(link.minutes) && link.minutes > 0 ? Math.trunc(link.minutes) : 0
      };
    })(),
    ads: {
      popunder: pick("popunder", false),
      socialBar: pick("socialBar", false),
      nativeBanner: pick("nativeBanner", true)
    }
  };
}

/* Per-placement state in one write: enabled flag, script URL, the kept
   attributes and (native banner only) the container id. */
export async function writeAdSettings(env, patch) {
  const statements = [];
  const push = (field, value) => {
    const key = SETTINGS_KEYS[field];
    if (!key) return;
    statements.push(
      env.DB
        .prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) " +
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
        )
        .bind(key, String(value == null ? "" : value))
    );
  };

  for (const [slot, value] of Object.entries(patch || {})) {
    if (!value || typeof value !== "object") continue;
    const prefix =
      slot === "popunder" ? "adPopunder" : slot === "socialBar" ? "adSocialBar" : slot === "nativeBanner" ? "adNative" : "";
    if (!prefix) continue;

    if ("enabled" in value) push(`${prefix}Enabled`, value.enabled ? "1" : "0");
    if ("src" in value) push(`${prefix}Src`, value.src || "");
    if ("attrs" in value) push(`${prefix}Attrs`, JSON.stringify(value.attrs || {}));
    if (slot === "nativeBanner" && "containerId" in value) {
      push("adNativeContainer", value.containerId || "");
    }
  }

  /* One-off cleanup: the old fields stored whole HTML snippets. They are no
     longer read by anything, so they are removed as soon as an ad is saved. */
  for (const key of LEGACY_SETTING_KEYS) {
    statements.push(env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key));
  }

  if (statements.length) await env.DB.batch(statements);
  return readSettings(env);
}

/* Raw settings access for values the site keeps for itself (the catalogue
   sync stamp, for example) — they are not part of the public settings. */
export async function readRawSetting(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? String(row.value || "") : "";
}

export async function writeRawSetting(env, key, value) {
  await env.DB
    .prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    )
    .bind(key, String(value == null ? "" : value))
    .run();
}

export async function writeSettings(env, patch) {
  const statements = [];
  for (const [field, key] of Object.entries(SETTINGS_KEYS)) {
    if (!(field in patch)) continue;
    statements.push(
      env.DB
        .prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) " +
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
        )
        .bind(key, patch[field])
    );
  }
  if (statements.length) await env.DB.batch(statements);
  return readSettings(env);
}

/* ---- page descriptions --------------------------------------------------
   The intro copy the public pages show. Two kinds, both plain text:
     site_description            the home page's introduction
     category_desc:<Category>    an optional introduction for one category
   They are kept apart from SETTINGS_KEYS because there is one row per
   category, and because the public JSON settings payload must not grow a
   field for every category in the catalogue. */

export const SITE_DESCRIPTION_KEY = "site_description";
export const CATEGORY_DESCRIPTION_PREFIX = "category_desc:";

/* Every stored description, ready for the admin panel: the site text plus one
   entry per category, keyed by the category's stored name (not lower-cased, so
   the field label reads naturally). */
export async function readDescriptions(env) {
  const { results } = await env.DB
    .prepare("SELECT key, value FROM settings WHERE key = ? OR key LIKE ?")
    .bind(SITE_DESCRIPTION_KEY, `${CATEGORY_DESCRIPTION_PREFIX}%`)
    .all();

  let siteDescription = "";
  const categoryDescriptions = {};
  for (const row of results || []) {
    const key = String(row.key || "");
    const value = row.value == null ? "" : String(row.value);
    if (key === SITE_DESCRIPTION_KEY) siteDescription = value;
    else if (key.startsWith(CATEGORY_DESCRIPTION_PREFIX)) {
      const name = key.slice(CATEGORY_DESCRIPTION_PREFIX.length).trim();
      if (name) categoryDescriptions[name] = value;
    }
  }
  return { siteDescription, categoryDescriptions };
}

/* Saves descriptions. A category that is absent from the patch keeps its text;
   a category sent as an empty string has its row deleted, so clearing a field
   in the panel really clears it. The category name is the settings key, so it
   is normalised the same way a tag is (trimmed, no commas, 64 characters). */
export async function writeDescriptions(env, { siteDescription, categoryDescriptions } = {}) {
  const statements = [];
  const upsert = (key, value) =>
    env.DB
      .prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      )
      .bind(key, value);

  if (typeof siteDescription === "string") {
    if (siteDescription.trim()) statements.push(upsert(SITE_DESCRIPTION_KEY, siteDescription));
    else statements.push(env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(SITE_DESCRIPTION_KEY));
  }

  if (categoryDescriptions && typeof categoryDescriptions === "object") {
    for (const [rawName, rawText] of Object.entries(categoryDescriptions)) {
      const name = String(rawName || "").replace(/[,\u0000-\u001f]/g, " ").trim().slice(0, 64);
      if (!name) continue;
      const key = `${CATEGORY_DESCRIPTION_PREFIX}${name}`;
      const text = typeof rawText === "string" ? rawText : "";
      if (text.trim()) statements.push(upsert(key, text));
      else statements.push(env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key));
    }
  }

  if (statements.length) await env.DB.batch(statements);
}

/* ---- catalogue content version -----------------------------------------
   One integer in the settings table, bumped by EVERY write that can change
   what the public pages show: adding, editing, deleting or pinning a video
   from /admin, the same operations from the Telegram bot, and a catalogue
   mirror sync that added rows. It is the cache key for the public JSON APIs
   (the browser appends `?v=<version>`), so a bump makes every cached feed
   unreachable without purging anything: the browser's copy, the edge's short
   shared cache and any intermediate proxy simply miss.

   Bumping and reading are both a single row, so the cost is one indexed D1
   lookup per request — far less than the query it protects. */

export const CATALOGUE_VERSION_KEY = "catalogue_version";

/* How long the version itself may be answered from the edge cache. Ten
   seconds: the version is read by every page load (the client asks for it
   before the feed), so reading D1 for it is one of the most frequent queries
   on the site — and it is a value that changes when an admin uploads
   something, not between two page views.

   Ten seconds is also inside the requirement that a new upload, edit or
   delete shows up "within about a minute": worst case 10s of stale version +
   the feed's own 30s TTL. */
export const VERSION_CACHE_SECONDS = 10;

/* The version cache lives in the one isolate-local slot plus the edge cache.
   Both are best-effort: a miss simply costs the single-row read below. */
let versionMemo = { value: 0, at: 0 };

const CANONICAL_VERSION_ORIGIN = "https://bootymansion.com";

function versionCacheKey() {
  return new Request(`${CANONICAL_VERSION_ORIGIN}/__d1/version`, { method: "GET" });
}

/**
 * Drops the in-isolate memo. Called by every bump so the worker that performed
 * the write cannot answer with the number it just replaced.
 */
export function forgetCachedVersion() {
  versionMemo = { value: 0, at: 0 };
}

/**
 * The current version, from the edge cache when possible.
 *
 * A database that has never been bumped reads as 1.
 *
 * @param {object} env
 * @param {object} [options]
 * @param {boolean} [options.fresh] bypass both caches (used by /api/version,
 *   whose whole job is to be current, and by any admin view)
 */
/* Seeds the version caches from a settings map that was just read for another
   reason, so a cold request does not have to ask D1 for the version as well as
   the catalogue. Returns the version. */
export function seedCatalogueVersion(version) {
  const value = Number(version);
  const next = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  if (!next) return 0;
  versionMemo = { value: next, at: Date.now() };
  const cache = cacheApi();
  if (cache) {
    try {
      cache
        .put(
          versionCacheKey(),
          new Response(String(next), {
            status: 200,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "cache-control": `public, max-age=${VERSION_CACHE_SECONDS}`
            }
          })
        )
        .catch(() => {});
    } catch (error) {
      /* A cache write must never fail anything. */
    }
  }
  return next;
}

/** The version this isolate already knows, or 0. Free: no I/O at all. */
export function memoizedCatalogueVersion() {
  if (!versionMemo.value) return 0;
  if (Date.now() - versionMemo.at >= VERSION_CACHE_SECONDS * 1000) return 0;
  return versionMemo.value;
}

export async function readCatalogueVersion(env, { fresh = false } = {}) {
  if (fresh) {
    forgetCachedVersion();
  } else {
    /* Isolate memo first: free, and covers the common case of several reads
       inside one request. */
    if (versionMemo.value && Date.now() - versionMemo.at < VERSION_CACHE_SECONDS * 1000) {
      return versionMemo.value;
    }
    const cache = cacheApi();
    if (cache) {
      try {
        const hit = await cache.match(versionCacheKey());
        if (hit) {
          const cached = Number(await hit.text());
          if (Number.isFinite(cached) && cached > 0) {
            versionMemo = { value: cached, at: Date.now() };
            return cached;
          }
        }
      } catch (error) {
        /* An unreadable cache must never fail the read. */
      }
    }
  }

  const row = await env.DB
    .prepare("SELECT value FROM settings WHERE key = ?")
    .bind(CATALOGUE_VERSION_KEY)
    .first();
  const value = Number(row && row.value);
  const version = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 1;

  versionMemo = { value: version, at: Date.now() };
  const cache = cacheApi();
  if (cache) {
    try {
      await cache.put(
        versionCacheKey(),
        new Response(String(version), {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": `public, max-age=${VERSION_CACHE_SECONDS}`
          }
        })
      );
    } catch (error) {
      /* A cache write must never fail the read. */
    }
  }
  return version;
}

/* Must run BEFORE the write it describes: the new version then points at the
   cache entry the write is about to invalidate, never at the one it just
   filled. A failure here must not block the write itself — the worst case is
   that a page keeps a copy for the length of the edge cache. */
/* THE CATEGORY LIST, WRITTEN ON CHANGE.

   The page's category chips need "which categories exist". Reading that from
   `videos` costs one D1 row per index entry even with a covering index on
   `tag`, which made it the third read in every cold page render.

   So it is computed whenever the catalogue CHANGES (a write already knows it
   is touching the data) and stored as ONE settings row. Reading it afterwards
   is a primary-key lookup on `settings`: one row, every time. A brand-new
   database with no row yet falls back to the DISTINCT scan until the next
   write fills it. */
const CATEGORY_LIST_KEY = "category_list";

/* The number of published videos, kept the same way and for the same reason:
   a page of 24 cards needs to tell the client how many there are, and reading
   that from `videos` is a full-table COUNT. Written on every catalogue change,
   read as part of the settings map that every request already loads. */
const VIDEO_TOTAL_KEY = "video_total";

/** Recomputes and stores the category list and the published count.
 *  Best effort: a failure here only costs the next reader one extra scan. */
export async function refreshCategoryList(env) {
  try {
    const { results } = await env.DB
      .prepare("SELECT DISTINCT tag FROM videos WHERE tag <> '' ORDER BY tag")
      .all();
    const tags = (results || []).map((row) => String(row.tag || "").trim()).filter(Boolean);
    const seed = env.DB.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
    );
    const countRow = await env.DB
      .prepare("SELECT COUNT(*) AS total FROM videos WHERE video_url <> '' OR embed_url <> '' OR embed_post <> ''")
      .first();
    /* One batch, on a WRITE: the read side then never has to count. */
    await env.DB.batch([
      seed.bind(CATEGORY_LIST_KEY, JSON.stringify(tags)),
      seed.bind(VIDEO_TOTAL_KEY, String(Number((countRow && countRow.total) || 0)))
    ]);
    return tags;
  } catch (error) {
    return null;
  }
}

/** The stored published count, or 0 when it has never been written. */
export function storedVideoTotal(map) {
  const value = Number(map && map[VIDEO_TOTAL_KEY]);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** The stored category list, or null when it has never been written. */
export async function readCategoryList(env) {
  try {
    const row = await env.DB
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind(CATEGORY_LIST_KEY)
      .first();
    if (!row) return null;
    const parsed = JSON.parse(String(row.value || "[]"));
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch (error) {
    return null;
  }
}

export async function bumpCatalogueVersion(env) {
  /* The cached version must go BEFORE the new one is written, and it must go
     even if the write below fails: a cache holding the old number while the
     row holds the new one would hide the change for the whole TTL. */
  forgetCachedVersion();
  const cache = cacheApi();
  if (cache) {
    try {
      await cache.delete(versionCacheKey());
    } catch (error) {
      /* Best effort: the 10-second TTL is the backstop. */
    }
  }

  try {
    await env.DB
      .prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, '2', datetime('now')) " +
          "ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), " +
          "updated_at = datetime('now')"
      )
      .bind(CATALOGUE_VERSION_KEY)
      .run();
    /* The catalogue just changed, so the stored category list is stale. This
       is the only place it needs recomputing, and it costs one write. */
    await refreshCategoryList(env);
    /* One more clear after the write: another isolate may have re-cached the
       previous number between the delete above and this run(). */
    forgetCachedVersion();
    if (cache) {
      try {
        await cache.delete(versionCacheKey());
      } catch (error) {
        /* ignored */
      }
    }
    return true;
  } catch (error) {
    return false;
  }
}
