/* ============================================================================
   Embed code parsing — the ONLY place a pasted embed snippet is understood.
   ----------------------------------------------------------------------------
   The admin may paste, into the one "Embed" field, ANY of:

     - an <iframe> snippet from any host,
     - a plain https link (a provider watch page, or any address),
     - a page link from a supported site (YouTube, Vimeo, Dailymotion,
       Streamable, X, Telegram, and the tubes the scraper knows),
     - a script-based widget code (<script src="https://…"> with optional
       data-* attributes and an optional container <div>).

   That raw HTML is NEVER stored and NEVER published. It is read once here and
   only inert values survive:

     - a Telegram post reference, `<channel>/<message id>`, with
       `embed_type = "telegram"`. The public watch page rebuilds the widget with
       its OWN fixed script address — nothing from the paste is used for the
       script URL, the attributes or the markup.
     - `embed_type = "iframe"`: the https address of an iframe's `src`, stored
       in `embed_url`, plus the iframe's integer width/height when it has them
       (in `embed_data`, JSON — never markup).
     - `embed_type = "script"`: a widget loader's https `src` (in `embed_url`),
       its `data-*` attributes and the container `<div>`'s id (in `embed_data`,
       JSON). The watch page re-creates the widget inside a SANDBOXED srcdoc
       iframe that is deliberately NOT same-origin, so third-party code can
       never read this site's cookies, localStorage or admin session.

   A plain provider link is converted to that provider's official embed URL
   here, so what is stored is the player, not the watch page.

   Rejected outright, each with its own reason: inline script code,
   `javascript:` / `data:` / non-https sources, a widget snippet with anything
   beyond the allowed pieces, and pastes that are not any of the shapes above.
   ========================================================================== */

const MAX_CODE = 8000;
const MAX_URL = 2048;

/* Fixed, never taken from the paste. Keeping this here as well as in the watch
   page means both sides agree on the one accepted widget loader. */
export const TELEGRAM_WIDGET_SRC = "https://telegram.org/js/telegram-widget.js?24";
export const TELEGRAM_HOST = "telegram.org";
export const TELEGRAM_POST_RE = /^[A-Za-z0-9_]{4,32}\/\d+$/;

export const EMBED_REJECTED =
  "This embed code isn't supported. Paste an iframe code, an embed link, or a script widget with data- attributes.";

export const EMBED_INLINE_SCRIPT =
  "Inline script code cannot be stored or run. Paste a widget that loads from an https URL.";
export const EMBED_NOT_HTTPS =
  "Embed sources must use https — javascript:, data: and plain http are refused.";
export const EMBED_WIDGET_PIECES =
  "A script widget may contain only one <script src=\"https://…\"> (with optional data- attributes) and an optional container <div id=\"…\">.";
export const EMBED_WIDGET_ATTRS =
  "Only src, async, defer and data-* attributes can be kept on the widget script.";

/* Hard limits on the values we are willing to keep. */
const MAX_POST = 64;
const MAX_TYPE = 16;
const MAX_WIDGET_ATTRS = 24;
const MAX_WIDGET_VALUE = 500;

const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const SCRIPT_OPEN_RE = /<script\b([^>]*?)\/?>/gi;
const IFRAME_RE = /<iframe\b([^>]*)>/gi;
const TME_RE =
  /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?([A-Za-z0-9_]{4,32})\/(\d+)(?:[?#].*)?$/i;

function rejected(error = EMBED_REJECTED) {
  return { ok: false, error, type: "", post: "", url: "", frame: null, widget: null };
}

/* Pasted markup encodes entities in attribute values (&amp; and friends); a
   browser decodes them before following the URL, so this does too. */
function decodeEntities(value) {
  return String(value == null ? "" : value)
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function readAttribute(attributes, name) {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
    "i"
  );
  const match = pattern.exec(attributes || "");
  if (!match) return null;
  if (match[1] != null) return decodeEntities(match[1]);
  if (match[2] != null) return decodeEntities(match[2]);
  if (match[3] != null) return decodeEntities(match[3]);
  return "";
}

/* A post reference is `<channel>/<message id>` — nothing else. */
function cleanPost(value) {
  const post = String(value == null ? "" : value).trim().slice(0, MAX_POST);
  return TELEGRAM_POST_RE.test(post) ? post : "";
}

/* `t.me/channel/123` (also `t.me/s/…`, `telegram.me/…`, with or without a
   scheme) becomes the same post reference a widget code carries. */
function postFromLink(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw || raw.length > MAX_URL) return "";
  const match = TME_RE.exec(raw);
  if (!match) return "";
  return cleanPost(`${match[1]}/${match[2]}`);
}

function telegramResult(post) {
  return {
    ok: true,
    error: "",
    type: "telegram",
    post,
    /* A Telegram post is played by the widget, so there is no iframe address. */
    url: "",
    frame: null,
    widget: null
  };
}

function iframeResult(src, frame) {
  return { ok: true, error: "", type: "iframe", post: "", url: src, frame: frame || null, widget: null };
}

function widgetResult(src, widget) {
  return { ok: true, error: "", type: "script", post: "", url: src, frame: null, widget };
}

/* ---- provider links ------------------------------------------------------ */

/* Integer pixel dimensions only. A width of "100%" or "560px" tells us
   nothing about the video's shape, so it is not kept. */
function dimension(value) {
  const n = Number.parseInt(String(value == null ? "" : value).trim(), 10);
  return Number.isFinite(n) && n > 0 && n <= 8192 ? n : 0;
}

function frameFrom(attributes) {
  const width = dimension(readAttribute(attributes, "width"));
  const height = dimension(readAttribute(attributes, "height"));
  return width && height ? { width, height } : null;
}

/**
 * A plain provider page link becomes that provider's OFFICIAL embed URL, so
 * the site stores a player and not a watch page that refuses to be framed.
 * Returns "" when the link is not a recognised provider (the caller then keeps
 * the link itself as an iframe source). Idempotent: an already-converted
 * embed URL comes back unchanged.
 */
export function providerEmbedUrl(raw) {
  const value = String(raw == null ? "" : raw).trim();
  if (!value || value.length > MAX_URL) return "";
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    return "";
  }
  if (url.protocol !== "https:") return "";
  const host = url.hostname.replace(/^(?:www\.|m\.|mobile\.)/i, "").toLowerCase();
  const path = url.pathname;

  /* YouTube: watch?v=, youtu.be/, /shorts/, /embed/, /live/. */
  if (host === "youtu.be") {
    const id = path.slice(1).split("/")[0];
    return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? `https://www.youtube.com/embed/${id}` : "";
  }
  if (host === "youtube.com" || host === "youtube-nocookie.com") {
    let id = "";
    if (path === "/watch") id = url.searchParams.get("v") || "";
    else if (/^\/(?:embed|shorts|live)\//.test(path)) id = path.split("/")[2] || "";
    return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? `https://www.youtube.com/embed/${id}` : "";
  }

  /* Vimeo: vimeo.com/123, vimeo.com/channels/x/123, player.vimeo.com/video/123. */
  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const match = path.match(/\/(?:video\/)?(\d+)(?:$|\/|\?)/) || path.match(/\/(\d+)$/);
    return match ? `https://player.vimeo.com/video/${match[1]}` : "";
  }

  /* Dailymotion: dailymotion.com/video/x1abc, dai.ly/x1abc. */
  if (host === "dai.ly") {
    const id = path.slice(1).split("/")[0];
    return /^[A-Za-z0-9]{5,12}$/.test(id) ? `https://www.dailymotion.com/embed/video/${id}` : "";
  }
  if (host === "dailymotion.com") {
    const match = path.match(/^\/(?:embed\/)?video\/([A-Za-z0-9]{5,12})/);
    return match ? `https://www.dailymotion.com/embed/video/${match[1]}` : "";
  }

  /* Streamable: streamable.com/x1abc -> the /e/ player. */
  if (host === "streamable.com") {
    const match = path.match(/^\/(?:e\/)?([A-Za-z0-9]{4,12})$/);
    return match ? `https://streamable.com/e/${match[1]}` : "";
  }

  /* X / Twitter: a status link becomes the syndication player. */
  if (host === "x.com" || host === "twitter.com" || host === "platform.twitter.com") {
    /* Both a status link and this conversion's own output parse the same —
       the id can sit in the path or in the embed's query string. */
    const match = path.match(/\/status(?:es)?\/(\d{5,25})/);
    if (match) return `https://platform.twitter.com/embed/Tweet.html?id=${match[1]}`;
    const embedId = /^\/embed\/Tweet\.html$/i.test(path) ? url.searchParams.get("id") : "";
    return embedId && /^\d{5,25}$/.test(embedId)
      ? `https://platform.twitter.com/embed/Tweet.html?id=${embedId}`
      : "";
  }

  /* The tubes the site's own scraper already knows how to embed. */
  if (host === "eporner.com") {
    const match = path.match(/(?:^|\/)video-([A-Za-z0-9]+)/i);
    return match ? `https://www.eporner.com/embed/${match[1]}/` : "";
  }
  if (host === "iceporn.com") {
    const match = path.match(/\/(?:video|embed)\/(\d+)/i);
    return match ? `https://www.iceporn.com/embed/${match[1]}` : "";
  }
  if (host === "videopress.com" || host === "wordpress.com" || host === "videos.wordpress.com" || host === "video.wordpress.com") {
    const match = path.match(/\/v\/([A-Za-z0-9]+)/i);
    return match ? `https://videopress.com/embed/${match[1]}` : "";
  }
  if (host === "xvideos.com") {
    const match = path.match(/\/video(\d+)|\/embedframe\/(\d+)/i);
    return match ? `https://www.xvideos.com/embedframe/${match[1] || match[2]}` : "";
  }

  return "";
}

/* The src of an iframe must be a real https address on a real host. Anything
   else (`javascript:`, `data:`, `http:`, a relative path, a missing src) is
   refused — those are exactly the values that would run code in the frame or
   leak the visitor's context. */
function normalizeFrameSrc(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw || raw.length > MAX_URL) return "";
  const lower = raw.toLowerCase();
  if (lower.startsWith("javascript:") || lower.startsWith("data:") || lower.startsWith("vbscript:")) {
    return "";
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (error) {
    return "";
  }
  if (parsed.protocol !== "https:") return "";
  if (!parsed.hostname || !parsed.hostname.includes(".")) return "";
  return parsed.href.slice(0, MAX_URL);
}

/* A frame address that points at a Telegram post is still a Telegram post: it
   is played by the widget, exactly like the widget code for the same post. */
function resultForSrc(src, frame) {
  const post = postFromLink(src);
  return post ? telegramResult(post) : iframeResult(src, frame);
}

/* ---- script widgets ------------------------------------------------------ */

const ALLOWED_SCRIPT_ATTR = /^(?:src|async|defer|data-[a-z0-9-]{1,40})$/i;
const CONTAINER_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/* Reads every `name="value"` pair of a tag's attribute text. */
function allAttributes(attributes) {
  const out = [];
  const re = /([a-zA-Z_:@][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match;
  while ((match = re.exec(attributes || ""))) {
    const value = match[2] != null ? match[2] : match[3] != null ? match[3] : match[4] != null ? match[4] : null;
    out.push({
      name: match[1],
      value: value == null ? null : decodeEntities(value)
    });
  }
  return out;
}

/* The widget spec of ONE <script> tag: its https src, its data-* attributes,
   nothing else. Returns { src, attrs } or { error }. */
function widgetScriptSpec(attributes) {
  const attrs = {};
  let src = "";
  let count = 0;
  for (const attribute of allAttributes(attributes)) {
    const name = attribute.name.toLowerCase();
    if (!ALLOWED_SCRIPT_ATTR.test(name)) return { error: EMBED_WIDGET_ATTRS };
    if (name === "src") {
      src = normalizeFrameSrc(attribute.value);
      if (!src) return { error: EMBED_NOT_HTTPS };
      continue;
    }
    if (name === "async" || name === "defer") continue;
    /* data-* */
    count += 1;
    if (count > MAX_WIDGET_ATTRS) return { error: EMBED_WIDGET_PIECES };
    const value = String(attribute.value == null ? "" : attribute.value).slice(0, MAX_WIDGET_VALUE);
    /* Lower-cased keys so data-A and data-a are one attribute everywhere. */
    attrs[name] = value;
  }
  if (!src) return { error: EMBED_INLINE_SCRIPT };
  return { src, attrs };
}

/* The whole paste must be exactly: optional <div id="…"> wrapper + one
   <script src="https://…"> with only allowed attributes and an empty body +
   closing </div> when the wrapper is there. Anything else is "more than the
   allowed pieces" and is refused with the reason. */
function parseWidget(text) {
  const whole = /^\s*(?:<div\b([^>]*)>\s*)?(<script\b[^>]*>[\s\S]*?<\/script\s*>|<script\b[^>]*?\/?>)\s*(?:<\/div\s*>)?\s*$/i.exec(text);
  if (!whole) {
    if (/<div\b/i.test(text) && !/^[\s\S]*<div\b[^>]*>[\s\S]*<\/div>[\s\S]*$/i.test(text)) {
      return rejected(EMBED_WIDGET_PIECES);
    }
    return rejected(EMBED_WIDGET_PIECES);
  }

  let container = "";
  if (whole[1] != null) {
    const divAttrs = allAttributes(whole[1]);
    if (divAttrs.length > 1) return rejected(EMBED_WIDGET_PIECES);
    const idAttr = divAttrs.find((a) => a.name.toLowerCase() === "id");
    if (!idAttr || !CONTAINER_ID_RE.test(idAttr.value || "")) {
      return rejected(EMBED_WIDGET_PIECES);
    }
    container = idAttr.value;
  }

  SCRIPT_RE.lastIndex = 0;
  const match = SCRIPT_RE.exec(whole[2]);
  if (!match) {
    /* A self-closing or unclosed <script …> has no body but may still name a
       loader; an unclosed tag with a body would have failed the whole-text
       regex above, so anything left is a bare tag. */
    SCRIPT_OPEN_RE.lastIndex = 0;
    const open = SCRIPT_OPEN_RE.exec(whole[2]);
    if (!open) return rejected(EMBED_WIDGET_PIECES);
    const spec = widgetScriptSpec(open[1] || "");
    if (spec.error) return rejected(spec.error);
    return widgetResult(spec.src, { attrs: spec.attrs, container });
  }

  if (String(match[2] || "").trim()) return rejected(EMBED_INLINE_SCRIPT);
  const spec = widgetScriptSpec(match[1] || "");
  if (spec.error) return rejected(spec.error);
  return widgetResult(spec.src, { attrs: spec.attrs, container });
}

/* A Telegram widget script is accepted only when its src host is exactly
   `telegram.org` (not a subdomain, not a lookalike) and the post value is
   valid. Inline code inside the tag is refused: there is nothing to keep. */
function telegramFromScripts(scripts) {
  for (const script of scripts) {
    const src = readAttribute(script.attributes, "src");
    if (!src || !src.trim()) continue;
    let parsed;
    try {
      parsed = new URL(src.trim());
    } catch (error) {
      continue;
    }
    if (parsed.hostname !== TELEGRAM_HOST) continue;
    if (parsed.protocol !== "https:") continue;
    /* Nothing beyond the allowed pieces: a body on the tag is inline script
       code, refused like any other. */
    if (String(script.body || "").trim()) return rejected(EMBED_INLINE_SCRIPT);
    const post = cleanPost(readAttribute(script.attributes, "data-telegram-post"));
    if (!post) return rejected(EMBED_WIDGET_PIECES);
    return telegramResult(post);
  }
  return null;
}

/* ---- the entry point ----------------------------------------------------- */

/**
 * Parse a pasted embed: an iframe snippet, a plain https link (converted when
 * it is a provider page), a script widget code, or a bare Telegram post link.
 *
 * @param {string} raw exactly what the admin pasted
 * @returns {{ok: boolean, error?: string, type?: ""|"telegram"|"iframe"|"script",
 *            post?: string, url?: string, frame?: {width:number,height:number}|null,
 *            widget?: {attrs: Object, container: string}|null}}
 */
export function parseEmbedCode(raw) {
  const text = typeof raw === "string" ? raw.slice(0, MAX_CODE) : "";
  if (!text.trim()) return { ok: true, error: "", type: "", post: "", url: "", frame: null, widget: null };

  /* A plain Telegram post link pasted into the box behaves exactly like the
     widget code for that post. */
  const linked = postFromLink(text.trim());
  if (linked) return telegramResult(linked);

  const scripts = [];
  SCRIPT_RE.lastIndex = 0;
  let match;
  while ((match = SCRIPT_RE.exec(text))) {
    scripts.push({ attributes: match[1] || "", body: match[2] || "" });
  }
  /* An unclosed <script src="…"> still names the loader. */
  if (!scripts.length) {
    SCRIPT_OPEN_RE.lastIndex = 0;
    let open;
    while ((open = SCRIPT_OPEN_RE.exec(text))) scripts.push({ attributes: open[1] || "", body: "" });
  }

  if (scripts.length) {
    const telegram = telegramFromScripts(scripts);
    if (telegram) return telegram;
    /* Anything with a <script> that is not the Telegram widget is a widget
       code: it must satisfy the widget rules exactly, or it is refused. A
       script plus an iframe is "more than the allowed pieces" and never
       silently reduced to the iframe. */
    return parseWidget(text);
  }

  /* An iframe snippet: only its https src and integer size survive. */
  IFRAME_RE.lastIndex = 0;
  let frame;
  while ((frame = IFRAME_RE.exec(text))) {
    const src = normalizeFrameSrc(readAttribute(frame[1], "src"));
    if (src) return resultForSrc(src, frameFrom(frame[1]));
  }
  if (/<iframe\b/i.test(text)) return rejected(EMBED_NOT_HTTPS);

  /* A bare link, with no markup around it: converted when it is a provider
     page, otherwise kept as an iframe source as it is. */
  if (!/[<>]/.test(text.trim())) {
    const bare = text.trim().split(/\s+/)[0];
    const provider = providerEmbedUrl(bare);
    if (provider) return iframeResult(provider, null);
    const src = normalizeFrameSrc(bare);
    if (src) return resultForSrc(src, null);
    const lower = bare.toLowerCase();
    if (lower.startsWith("javascript:") || lower.startsWith("data:") || /^http:\/\//i.test(bare)) {
      return rejected(EMBED_NOT_HTTPS);
    }
  }

  return rejected();
}

/* ---- stored values, shown back and re-saved ------------------------------ */

/* The value shown back to the admin as a plain description of what was kept
   (never the raw paste). The host is named; the full address is in the box. */
export function embedPreview({ embed_type, embed_post, embed_url, embed_data } = {}) {
  const type = embedTypeOf({ embed_type, embed_post, embed_url, embed_data });
  if (type === "telegram") return `Telegram post: ${cleanPost(embed_post)}`;
  if (type === "script") {
    const host = hostOf(embed_url);
    return `Script widget: ${host || embed_url}`;
  }
  if (type === "iframe") {
    const host = hostOf(embed_url);
    return `Iframe: ${host || embed_url}`;
  }
  return "";
}

function hostOf(value) {
  try {
    return new URL(String(value || "")).hostname.replace(/^www\./, "");
  } catch (error) {
    return "";
  }
}

/* The parsed widget spec of a stored row, or null. Never trusts the column:
   the JSON is re-validated here, so a hand-edited row cannot smuggle markup. */
export function embedDataOf(row) {
  const raw = String((row && row.embed_data) || "").trim();
  if (!raw || raw.length > 4000) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return null;
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
}

/* Rows written before this field existed carry no embed_type. A Telegram post
   that was saved as `t.me/<name>/<id>?embed=1` in embed_url is recognised here
   so those videos keep working without a data migration. */
export function embedTypeOf(row) {
  const type = String((row && row.embed_type) || "").trim();
  if (type === "telegram") return cleanPost(row && row.embed_post) ? "telegram" : "";
  if (type === "script") return String((row && row.embed_url) || "").trim() ? "script" : "";
  if (type === "iframe") return String((row && row.embed_url) || "").trim() ? "iframe" : "";
  const post = postFromLink(row && row.embed_url);
  return post ? "telegram" : String((row && row.embed_url) || "").trim() ? "iframe" : "";
}

export function embedPostOf(row) {
  const type = String((row && row.embed_type) || "").trim();
  if (type === "telegram") return cleanPost(row && row.embed_post);
  if (type) return "";
  return postFromLink(row && row.embed_url);
}

/* The inert snippet that round-trips through parseEmbedCode() to the SAME
   stored values. This is what the edit box shows for a saved row — a
   reconstruction from stored columns, never the original paste. */
export function embedCodeFor(row) {
  const type = embedTypeOf(row);
  if (type === "telegram") return `https://t.me/${embedPostOf(row)}`;
  if (type === "iframe") return String(row.embed_url || "").trim();
  if (type === "script") {
    const spec = embedDataOf(row);
    const attrs = spec && spec.attrs && typeof spec.attrs === "object" ? spec.attrs : {};
    const parts = [`src="${String(row.embed_url || "").trim()}"`];
    for (const name of Object.keys(attrs).sort()) {
      if (!/^data-[a-z0-9-]{1,40}$/i.test(name)) continue;
      const value = String(attrs[name] == null ? "" : attrs[name]).replace(/"/g, "&quot;");
      parts.push(`${name}="${value}"`);
    }
    const script = `<script ${parts.join(" ")}></script>`;
    const container = spec && spec.container ? String(spec.container) : "";
    return CONTAINER_ID_RE.test(container) ? `<div id="${container}">\n  ${script}\n</div>` : script;
  }
  return "";
}

/* The stored `embed_type`. Exactly one of the three values is ever written;
   an empty string means "an ordinary embed link, or no embed at all". */
export function cleanEmbedType(value) {
  const raw = String(value == null ? "" : value).trim().toLowerCase().slice(0, MAX_TYPE);
  return raw === "telegram" || raw === "iframe" || raw === "script" ? raw : "";
}

/* Serialise the inert extras of a parse result for the `embed_data` column.
   Iframe size and widget spec — JSON, never markup. */
export function embedDataFor(parsed) {
  if (!parsed || !parsed.ok) return "";
  if (parsed.type === "iframe" && parsed.frame && parsed.frame.width && parsed.frame.height) {
    return JSON.stringify({ width: parsed.frame.width, height: parsed.frame.height });
  }
  if (parsed.type === "script" && parsed.widget) {
    const attrs = {};
    for (const name of Object.keys(parsed.widget.attrs || {}).sort()) {
      if (/^data-[a-z0-9-]{1,40}$/i.test(name)) {
        attrs[name] = String(parsed.widget.attrs[name]).slice(0, MAX_WIDGET_VALUE);
      }
    }
    return JSON.stringify({ attrs, container: String(parsed.widget.container || "") });
  }
  return "";
}

export const EMBED_LIMITS = {
  MAX_CODE, MAX_URL, MAX_POST, MAX_TYPE, MAX_WIDGET_ATTRS, MAX_WIDGET_VALUE
};
