-- ---------------------------------------------------------------------------
-- BootyMansion admin schema (Cloudflare D1)
--
-- The Pages Functions create these tables automatically on the first request,
-- so running this file is optional. Databases created by an older build are
-- upgraded in place on the first request (missing columns are added, the
-- Telegram index is created) — but ONLY when SCHEMA_REVISION in
-- functions/_lib/db.js was bumped along with the schema change. Change this
-- file AND db.js together, and always bump SCHEMA_REVISION (2026-12-21: a
-- forgotten bump is what blanked the live catalogue). It is here for reference
-- and for anyone who prefers
-- `npx wrangler d1 execute <db> --remote --file=./schema.sql`.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS videos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  creator TEXT NOT NULL DEFAULT '',
  thumbnail_url TEXT NOT NULL DEFAULT '',
  video_url TEXT NOT NULL DEFAULT '',
  embed_url TEXT NOT NULL DEFAULT '',           -- iframe player address (YouTube, Vimeo, …)
  -- A pasted embed code is NEVER stored. A Telegram post widget is kept as its
  -- type plus the post reference ("channel/123"); the watch page builds the
  -- widget itself. Both stay empty for an ordinary embed link.
  embed_type TEXT NOT NULL DEFAULT '',          -- '' | 'telegram' | 'iframe' | 'script'
  embed_post TEXT NOT NULL DEFAULT '',          -- 'channel/123' for a Telegram post
  embed_data TEXT NOT NULL DEFAULT '',          -- JSON extras (iframe size, widget spec), never markup
  duration TEXT NOT NULL DEFAULT '',           -- display label, e.g. "12:48"
  duration_seconds INTEGER NOT NULL DEFAULT 0,  -- 0 = unknown; < 60 means a Short
  "views" TEXT NOT NULL DEFAULT '',
  tag TEXT NOT NULL DEFAULT '',           -- the one tag shown on the card corner
  tags TEXT NOT NULL DEFAULT '',          -- every tag, comma separated
  caption TEXT NOT NULL DEFAULT '',       -- longer description (hero, watch page)
  orientation TEXT NOT NULL DEFAULT 'horizontal',
  featured INTEGER NOT NULL DEFAULT 0,   -- the one pinned video (only one at a time)
  pinned INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'site',   -- "site" (panel) or "bot" (mirrored catalogue)
  source_id TEXT NOT NULL DEFAULT '',     -- id in the original catalogue
  thumb_source TEXT NOT NULL DEFAULT '',  -- manual | auto | telegram | embed
  share_image_url TEXT NOT NULL DEFAULT '', -- 1200x630 JPG in R2 for og:image
  tg_chat TEXT,          -- channel a video was published from (NULL for manual rows)
  tg_message_id INTEGER,
  source_url TEXT NOT NULL DEFAULT '',  -- page a scraped row came from
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS videos_order_idx
  ON videos (featured DESC, pinned DESC, created_at DESC);

-- Public feed queries (24 rows per page). The public list is sorted
-- newest-first here on the server; the date is never returned to the browser.
-- A plain created_at DESC sort uses this index; wrapping the column in
-- datetime() would force a full scan + sort on every request.
CREATE INDEX IF NOT EXISTS videos_feed_idx
  ON videos (featured DESC, pinned DESC, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS videos_created_idx ON videos (created_at DESC);
CREATE INDEX IF NOT EXISTS videos_recency_idx ON videos (created_at DESC, id DESC);

-- Shorts/Movies filtering, pinned lookups and category/tag filtering.
CREATE INDEX IF NOT EXISTS videos_duration_idx ON videos (duration_seconds);
CREATE INDEX IF NOT EXISTS videos_pinned_idx ON videos (pinned, featured);
CREATE INDEX IF NOT EXISTS videos_tag_idx ON videos (tag);
-- Bot mirror lookups by (source, source_id); avoids a table scan per feed row.
CREATE INDEX IF NOT EXISTS videos_source_idx ON videos (source, source_id);

-- One Telegram message may only ever produce one row (webhook retries).
CREATE UNIQUE INDEX IF NOT EXISTS videos_tg_idx
  ON videos (tg_chat, tg_message_id);

-- Rows deleted from a mirrored catalogue (the Telegram bot's own list). The
-- catalogue sync skips them, so a deleted video does not come back.
CREATE TABLE IF NOT EXISTS deleted_sources (
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (source, source_id)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS login_attempts (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER NOT NULL DEFAULT 0,
  blocked_until INTEGER NOT NULL DEFAULT 0
);

-- Small card thumbnails captured in the admin when the R2 MEDIA binding is not
-- configured. Videos are never stored here; they still need R2.
CREATE TABLE IF NOT EXISTS stored_media (
  id TEXT PRIMARY KEY,
  content_type TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '',       -- base64-encoded image bytes
  bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Site settings. The ad rows hold only what /api/settings extracted from a
-- pasted network snippet: an https script URL, the loading attributes it needs
-- and (native banner) the container div id. No raw HTML is ever stored.
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('site_name', 'BootyMansion'),
  ('telegram_url', ''),
  ('cam_girls_url', ''),
  ('bot_feed_url', ''),
  ('ad_popunder_enabled', '0'),
  ('ad_popunder_src', ''),
  ('ad_popunder_attrs', '{}'),
  ('ad_socialbar_enabled', '0'),
  ('ad_socialbar_src', ''),
  ('ad_socialbar_attrs', '{}'),
  ('ad_native_enabled', '0'),
  ('ad_native_src', ''),
  ('ad_native_attrs', '{}'),
  ('ad_native_container', '');
