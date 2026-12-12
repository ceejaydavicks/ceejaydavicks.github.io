/* ============================================================================
   The address of a video's page: /watch/<id>-<slug>
   ----------------------------------------------------------------------------
   The server writes this address into every card it renders, into the watch
   page's canonical tag and into the sitemap, so the browser must build exactly
   the same one. One function, used by the home feed and the watch page.

   The slug is the title, lowercased, accents folded, letters and digits only,
   words joined by single dashes, cut at a word boundary to 60 characters. The
   server's slugify() does the same thing; a card that already carries a slug
   from the server (data-slug) uses that value, so the two can never disagree.

   The id always comes first. A title that is empty or made only of punctuation
   still produces a valid address: /watch/61 — the server redirects it to the
   full form when it can, and the id alone is never a broken link.
   ========================================================================== */

export const WATCH_SLUG_MAX = 60;

/* WHEN A ROW HAS NOTHING TO PLAY.
   ----------------------------------------------------------------------------
   The list endpoint sends a LEAN row per card: id, title, poster, duration,
   views, tags. It deliberately does NOT send video_url or embed_url, because a
   card only needs the poster and sending the playable URL for 400+ videos on
   every page load would be a needless read. The DETAIL endpoint sends the full
   row, playable URL included.

   So "this row has no source" means one of two very different things, and
   confusing them is what broke playback:

     - a LEAN row: the source is MISSING FROM THIS ROW, not from the video.
       A full detail request must be made before the video can be called
       unplayable.
     - a FULL row with no source: the video really cannot play.

   The lean/detail distinction is stated by the server as `has_thumb`
   (functions/api/videos.js cardOf sets it, the detail row never does), so the
   browser reads it rather than guessing from which fields happen to be empty.
   NOTE: video_url === "" in a lean row is a PRESENT empty string, so truthiness
   cannot tell the two apart — that is exactly the trap this definition closes. */
export function hasPlayableSource(row) {
  return Boolean(row) && Boolean(cleanUrl(row.video_url) || cleanUrl(row.embed_url));
}

function cleanUrl(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** A row that carries the video's OWN column set rather than a card's. */
export function isLeanRow(row) {
  return Boolean(row) && row.has_thumb != null;
}

/**
 * A URL, or "" when there is not one.
 *
 * `new URL("", page)` returns the PAGE ITSELF, and its protocol is https:, so
 * the obvious `new URL(value, location.href)` accepts an EMPTY source and hands
 * back the watch page. Assigned to a <video src>, that made the player request
 * its own HTML as a video, fail, and show "This video cannot play here" — for
 * every video reached through a card whose row had no source yet. The empty
 * check has to happen BEFORE parsing, not after validating the protocol.
 */
export function safeMediaUrl(value, base) {
  const candidate = cleanUrl(value);
  if (!candidate) return "";
  try {
    const parsed = new URL(candidate, base);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.href : "";
  } catch (error) {
    return "";
  }
}

export function slugify(value, max = WATCH_SLUG_MAX) {
  const ascii = String(value == null ? "" : value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!ascii) return "";
  if (ascii.length <= max) return ascii;
  const cut = ascii.slice(0, max + 1);
  const boundary = cut.lastIndexOf("-");
  const trimmed = (boundary > 0 ? cut.slice(0, boundary) : ascii.slice(0, max)).replace(/-+$/, "");
  return trimmed || ascii.slice(0, max).replace(/-+$/, "");
}

/* The id forms a watch address may carry. MUST match watchIdOf() in
   functions/_lib/seo.js: the browser builds the address the server writes, and
   a disagreement between the two is a broken link.
     - 61                  a site video
     - tg-98882ffa340f     a video published by the Telegram bot */
const SLUG_ID = /^(?:\d{1,20}|tg-[0-9a-f]{12})$/i;

/** The id exactly as it must appear in an address, or "" if there is none. */
export function watchIdOf(value) {
  /* The catalogue renders a numeric id as "a61"; the address is "61". Dropping
     the prefix here (and nowhere else) keeps the browser and the server
     producing byte-identical addresses for the same row. */
  const raw = String(value == null ? "" : value).trim().toLowerCase().replace(/^a(?=\d)/, "");
  return SLUG_ID.test(raw) ? raw : "";
}

/** The path of a video's page. `slug` wins when it was written by the server. */
export function watchPathFor(id, title, slug) {
  /* THE ID IS NEVER STRIPPED. This used to be `.replace(/[^0-9]/g, "")`, which
     turned the bot's `tg-98882ffa340f` into `98882340` — a different video's
     id, so every card for a bot video linked to the wrong page. A numeric id
     arrives plain (61) or with the catalogue's "a" prefix (a61); watchIdOf
     drops that prefix and nothing else. */
  const key = watchIdOf(id);
  if (!key) return "/";
  const text = String(slug || "").trim() || slugify(title);
  return text ? `/watch/${key}-${text}` : `/watch/${key}`;
}

/** The full address, for sharing and for the canonical tag. */
export function watchUrlFor(id, title, slug, origin = window.location.origin) {
  return `${origin}${watchPathFor(id, title, slug)}`;
}
