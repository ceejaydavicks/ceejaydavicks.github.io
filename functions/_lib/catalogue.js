/* ============================================================================
   THE CATALOGUE — one list of videos for the whole site
   ----------------------------------------------------------------------------
   The site's own videos live in D1. The Telegram bot keeps its catalogue in
   its own Worker (Workers KV), and the public page used to merge both feeds
   in the browser while the admin panel only ever looked at D1 — which is why
   the panel showed "0 of 0" next to a site full of videos.

   The merge now happens here, on the server, and the result is written into
   the same D1 table the admin panel edits. One table, one list: the panel and
   the public page always read the same rows, and an edit in the panel is
   visible on the site immediately.

   The bot is not modified in any way: its public feed is read exactly as it
   is published, and rows that are already known are never overwritten, so an
   edit made in the panel always wins over the mirrored copy.
   ========================================================================== */

import {
  knownSourceIds,
  insertVideo,
  readRawSetting,
  writeRawSetting
} from "./db.js";
import { cleanText, safeHttpUrl } from "./http.js";
import { formatDurationSeconds } from "./validate.js";

/* The bot's public feed. It can be changed in the admin panel (Settings) or
   with the BOT_FEED_URL variable; "off" switches the mirror off completely. */
export const DEFAULT_BOT_FEED_URL = "https://bootymansionbot.prosperj392.workers.dev/api/videos";

const SYNC_KEY = "bot_sync_at";
/* Ten minutes, not one minute. The mirror is started from page loads, so a
   one-minute throttle meant a feed fetch (plus a `settings` read to check the
   stamp) on nearly every request burst, all day. Ten minutes still brings a
   new bot video in well inside the "about a minute" requirement for the site's
   OWN writes (which bump the version directly), and the admin panel and the
   bot webhook create rows immediately rather than waiting for a sync. */
const SYNC_INTERVAL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;

/* Shown when an embed link has no thumbnail of its own: a dark card with the
   site logo, never a black box. */
export const EMBED_PLACEHOLDER = "/assets/embed-placeholder.webp";

export async function botFeedUrl(env) {
  const stored = await readRawSetting(env, "bot_feed_url");
  if (stored === "off") return "";
  if (stored) return stored;
  return env.BOT_FEED_URL || DEFAULT_BOT_FEED_URL;
}

/* The same value, memoised per isolate and per edge node for ten seconds.

   `botFeedUrl` is called by the watch page (to decide which hosts count as
   "our own storage") and by the mirror. It is one settings row, but it ran on
   every watch request for a value that is set once in the admin panel. */
let botFeedMemo = { value: "", at: 0 };
const BOT_FEED_TTL_MS = 10_000;

export async function cachedBotFeedUrl(env) {
  if (botFeedMemo.at && Date.now() - botFeedMemo.at < BOT_FEED_TTL_MS) {
    return botFeedMemo.value;
  }
  const value = await botFeedUrl(env);
  botFeedMemo = { value, at: Date.now() };
  return value;
}

/** Clears the memo (called when the admin saves the feed URL). */
export function forgetBotFeedUrl() {
  botFeedMemo = { value: "", at: 0 };
}

/* Mirrors the bot's catalogue into `videos`.
   - new rows are inserted
   - rows that are already known are left alone (the panel's edits win)
   - rows the admin deleted are never brought back
   Returns { added, total, skipped, error }. */
export async function syncBotCatalogue(env, { force = false } = {}) {
  if (!env.DB) return { added: 0, total: 0, skipped: true };

  const url = await botFeedUrl(env);
  if (!url) return { added: 0, total: 0, skipped: true };

  const stamp = Number(await readRawSetting(env, SYNC_KEY)) || 0;
  if (!force && stamp && Date.now() - stamp < SYNC_INTERVAL_MS) {
    return { added: 0, total: 0, skipped: true };
  }

  /* The stamp is written before the fetch, so a burst of page loads cannot
     start the same mirror twice. */
  await writeRawSetting(env, SYNC_KEY, String(Date.now()));

  let payload;
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!response.ok) return { added: 0, total: 0, error: `feed answered ${response.status}` };
    payload = await response.json();
  } catch (error) {
    return { added: 0, total: 0, error: String((error && error.message) || error) };
  }

  const rows = Array.isArray(payload && payload.videos) ? payload.videos : [];
  let added = 0;

  /* ONE read of what is already mirrored and what was deleted on purpose,
     instead of two queries per remote row. A 400-row feed went from ~800 D1
     queries per sync to one batch. */
  const known = await knownSourceIds(env, "bot");

  for (const row of rows) {
    const sourceId = cleanText(row && row.id, 80);
    if (!sourceId) continue;
    if (known.deleted.has(sourceId)) continue;
    if (known.existing.has(sourceId)) continue;

    const stream = safeHttpUrl(row.streamUrl);
    if (!stream) continue;

    const tags = Array.isArray(row.tags)
      ? row.tags.map((tag) => cleanText(tag, 32)).filter(Boolean)
      : [];
    const category = cleanText(row.category, 32);
    const seconds = Number(row.durationSec) || 0;
    const width = Number(row.width) || 0;
    const height = Number(row.height) || 0;
    const thumb = safeHttpUrl(row.thumbUrl);

    await insertVideo(env, {
      title: cleanText(row.title, 200) || "Untitled",
      creator: "",
      caption: cleanText(row.description, 600),
      thumbnail_url: thumb,
      video_url: stream,
      embed_url: "",
      duration: formatDurationSeconds(seconds),
      duration_seconds: seconds,
      views: row.views ? String(row.views) : "",
      tag: category || tags[0] || "",
      tags: tags.join(", "),
      orientation: height > width ? "vertical" : "horizontal",
      featured: 0,
      pinned: 0,
      source: "bot",
      source_id: sourceId,
      thumb_source: thumb ? "telegram" : "",
      created_at: botCreatedAt(row.createdAt)
    });

    known.existing.add(sourceId);
    added += 1;
  }

  return { added, total: rows.length };
}

/* The bot stores its timestamps in milliseconds. */
function botCreatedAt(value) {
  const stamp = Number(value);
  if (!Number.isFinite(stamp) || stamp <= 0) return undefined;
  return new Date(stamp).toISOString().slice(0, 19).replace("T", " ");
}

/* ---- embed thumbnails ---------------------------------------------------
   YouTube and Vimeo publish a thumbnail of their own; every other embed gets
   the dark placeholder with the logo, so a card is never an empty black box. */

export function youtubeThumbnail(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    let id = "";
    if (host === "youtu.be") id = parsed.pathname.slice(1);
    else if (host === "youtube.com" || host === "m.youtube.com" || host === "youtube-nocookie.com") {
      if (parsed.pathname === "/watch") id = parsed.searchParams.get("v") || "";
      else if (parsed.pathname.startsWith("/embed/")) id = parsed.pathname.slice("/embed/".length);
      else if (parsed.pathname.startsWith("/shorts/")) id = parsed.pathname.slice("/shorts/".length);
    }
    if (!/^[\w-]{6,20}$/.test(id)) return "";
    return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  } catch (error) {
    return "";
  }
}

export function vimeoId(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    if (host !== "vimeo.com" && host !== "player.vimeo.com") return "";
    const match = parsed.pathname.match(/\/(?:video\/)?(\d+)/);
    return match ? match[1] : "";
  } catch (error) {
    return "";
  }
}

/* The thumbnail of an embed link, or the placeholder when the provider has
   none. Vimeo is asked through its public oEmbed endpoint; when that is not
   reachable the direct thumbnail pattern is used. */
export async function embedThumbnail(url) {
  const youtube = youtubeThumbnail(url);
  if (youtube) return youtube;

  const id = vimeoId(url);
  if (id) {
    try {
      const response = await fetch(
        `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(url)}`,
        { signal: AbortSignal.timeout(4000) }
      );
      if (response.ok) {
        const payload = await response.json();
        const thumb = safeHttpUrl(payload && payload.thumbnail_url);
        if (thumb) return thumb;
      }
    } catch (error) {
      /* The network is not available — the pattern below is the fallback. */
    }
    return `https://thumbnail.vimeocdn.com/video/${id}_640.jpg`;
  }

  /* Unknown hosts have no official thumbnail. Return an empty value so the
     row is marked as needing a picture (the admin asks for an upload and the
     public site shows the placeholder) instead of silently saving a logo. */
  return "";
}
