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

/* ============================================================================
   Embed frames — how a stored embed becomes markup on the watch page.
   ----------------------------------------------------------------------------
   Every value here comes from the row's own columns (`embed_type`,
   `embed_url`, `embed_post`, `embed_data`), which the server filled from the
   parser's inert output. Nothing ever executes the pasted markup.

   Two sandbox profiles, and NEITHER includes allow-top-navigation:

   - PROVIDER_IFRAME_SANDBOX for a real provider's player (YouTube, Vimeo,
     Telegram posts, any iframe src): same-origin is allowed so the player can
     use its own storage and fullscreen APIs, but it can never move the top
     page anywhere.

   - WIDGET_IFRAME_SANDBOX for a third-party script widget, rebuilt inside a
     srcdoc frame: deliberately WITHOUT allow-same-origin, so the widget runs
     in an opaque origin and can never read this site's cookies, localStorage
     or the admin session. It may only run scripts, open popups, present and
     submit its own forms.
   ========================================================================== */

export const PROVIDER_IFRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-presentation allow-popups allow-forms";
export const WIDGET_IFRAME_SANDBOX =
  "allow-scripts allow-popups allow-presentation allow-forms";

const WIDGET_ATTR_RE = /^data-[a-z0-9-]{1,40}$/i;
const CONTAINER_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** The parsed `embed_data` JSON of a row, or null. Never trusts the column. */
export function embedDataOf(row) {
  const raw = String((row && row.embed_data) || "").trim();
  if (!raw || raw.length > 4000) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    return null;
  }
}

/**
 * The aspect ratio the player box reserves, so nothing jumps while an embed
 * loads: the iframe's saved integer size when it has one, the row's saved
 * orientation next, and 16:9 by default.
 */
export function embedRatio(row) {
  const data = embedDataOf(row);
  const width = data && Number(data.width) > 0 ? Number(data.width) : 0;
  const height = data && Number(data.height) > 0 ? Number(data.height) : 0;
  if (width && height) return `${width} / ${height}`;
  if (row && String(row.orientation || "") === "vertical") return "9 / 16";
  return "16 / 9";
}

/**
 * The validated widget spec of a script embed: its https loader, its data-*
 * attributes, its container id. Returns null for anything else, so a bad row
 * renders as "cannot be shown here" instead of guessing.
 */
export function widgetSpecOf(row) {
  if (!row || String(row.embed_type || "").trim() !== "script") return null;
  const src = String(row.embed_url || "").trim();
  let parsed;
  try {
    parsed = new URL(src);
  } catch (error) {
    return null;
  }
  if (parsed.protocol !== "https:" || !parsed.hostname.includes(".")) return null;
  const data = embedDataOf(row) || {};
  const attrs = {};
  const rawAttrs = data.attrs && typeof data.attrs === "object" ? data.attrs : {};
  let count = 0;
  for (const name of Object.keys(rawAttrs)) {
    if (!WIDGET_ATTR_RE.test(name) || count >= 24) continue;
    attrs[name] = String(rawAttrs[name] == null ? "" : rawAttrs[name]).slice(0, 500);
    count += 1;
  }
  const container = CONTAINER_ID_RE.test(String(data.container || "")) ? String(data.container) : "";
  return { src: parsed.href.slice(0, 2048), attrs, container };
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * The srcdoc document of a widget frame: the stored loader and attributes,
 * rebuilt here — inside the widget sandbox, so the only things that run are
 * the script we named, from the https host we kept.
 */
export function widgetSrcdoc(spec) {
  if (!spec || !spec.src) return "";
  const parts = [`src="${escapeAttr(spec.src)}"`];
  for (const name of Object.keys(spec.attrs).sort()) {
    if (!WIDGET_ATTR_RE.test(name)) continue;
    parts.push(`${name}="${escapeAttr(spec.attrs[name])}"`);
  }
  const script = `<script ${parts.join(" ")}></script>`;
  const body = spec.container
    ? `<div id="${escapeAttr(spec.container)}" style="width:100%">${script}</div>`
    : script;
  return (
    "<!doctype html><html><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "</head><body style=\"margin:0;background:transparent\">" +
    body +
    "</body></html>"
  );
}
