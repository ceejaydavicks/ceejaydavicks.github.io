/* ============================================================================
   Embed code parsing — the ONLY place a pasted embed snippet is understood.
   ----------------------------------------------------------------------------
   The admin may paste the widget code Telegram gives them for a post:

     <script async src="https://telegram.org/js/telegram-widget.js?24"
             data-telegram-post="channel/123" data-width="100%"></script>

   …or an <iframe> snippet from any host, …or a plain Telegram post link.

   That raw HTML is NEVER stored and NEVER published. It is read once here and
   only two inert values survive:

     - a Telegram post reference, `<channel>/<message id>`, with
       `embed_type = "telegram"`. The public watch page rebuilds the widget with
       its OWN fixed script address — nothing from the paste is used for the
       script URL, the attributes or the markup.
     - for anything else, the https address of an iframe's `src`, which is
       stored as the site's existing "embed link" (`embed_url`). Every other
       attribute of the iframe is ignored.

   Rejected outright: inline script code, `javascript:` and `data:` addresses,
   a widget script that is not served from exactly `telegram.org`, and a post
   value that is not `name/id`. The rejection message is intentionally the same
   for all of them so the admin always gets one actionable sentence.
   ========================================================================== */

const MAX_CODE = 8000;
const MAX_URL = 2048;

/* Fixed, never taken from the paste. Keeping this here as well as in the watch
   page means both sides agree on the one accepted widget loader. */
export const TELEGRAM_WIDGET_SRC = "https://telegram.org/js/telegram-widget.js?24";
export const TELEGRAM_HOST = "telegram.org";
export const TELEGRAM_POST_RE = /^[A-Za-z0-9_]{4,32}\/\d+$/;

export const EMBED_REJECTED =
  "This embed code isn't supported. Paste a Telegram post widget code or an iframe code.";

/* Hard limits on the values we are willing to keep. */
const MAX_POST = 64;
const MAX_TYPE = 16;

const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const SCRIPT_OPEN_RE = /<script\b([^>]*?)\/?>/gi;
const IFRAME_RE = /<iframe\b([^>]*)>/gi;
const TME_RE =
  /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?([A-Za-z0-9_]{4,32})\/(\d+)(?:[?#].*)?$/i;

function rejected(error = EMBED_REJECTED) {
  return { ok: false, error };
}

function readAttribute(attributes, name) {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
    "i"
  );
  const match = pattern.exec(attributes || "");
  if (!match) return null;
  if (match[1] != null) return match[1];
  if (match[2] != null) return match[2];
  if (match[3] != null) return match[3];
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
    url: ""
  };
}

function iframeResult(src) {
  return { ok: true, error: "", type: "iframe", post: "", url: src };
}

/* A frame address that points at a Telegram post is still a Telegram post: it
   is played by the widget, exactly like the widget code for the same post. */
function resultForSrc(src) {
  const post = postFromLink(src);
  return post ? telegramResult(post) : iframeResult(src);
}

/* The src of an iframe must be a real http(s) address on a real host. Anything
   else (`javascript:`, `data:`, `about:`, a relative path, a missing src) is
   refused — those are exactly the values that would run code in the frame. */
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
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
  if (!parsed.hostname || !parsed.hostname.includes(".")) return "";
  return parsed.href.slice(0, MAX_URL);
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
    const post = cleanPost(readAttribute(script.attributes, "data-telegram-post"));
    if (!post) return rejected();
    return telegramResult(post);
  }
  return null;
}

/**
 * Parse a pasted embed code (a Telegram widget, an iframe snippet) or a bare
 * Telegram post link.
 *
 * @param {string} raw exactly what the admin pasted
 * @returns {{ok: boolean, error?: string, type?: "telegram"|"iframe", post?: string, url?: string}}
 */
export function parseEmbedCode(raw) {
  const text = typeof raw === "string" ? raw.slice(0, MAX_CODE) : "";
  if (!text.trim()) return { ok: true, error: "", type: "", post: "", url: "" };

  /* A plain Telegram post link pasted into the code box behaves exactly like
     the widget code for that post. */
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

  /* Inline script code can never be stored or run. A snippet that only has
     inline code has nothing left to keep, so it is refused. */
  const hasInlineCode = scripts.some(
    (script) => !readAttribute(script.attributes, "src") && Boolean(String(script.body).trim())
  );

  if (scripts.length) {
    const telegram = telegramFromScripts(scripts);
    if (telegram) return telegram;
    /* A script that is not the Telegram widget is refused even when an iframe
       is also present: the paste is asking for code we will not run. */
    if (hasInlineCode) return rejected();
    if (!/<iframe\b/i.test(text)) return rejected();
  }

  /* An iframe snippet: only its https src survives. */
  IFRAME_RE.lastIndex = 0;
  let frame;
  while ((frame = IFRAME_RE.exec(text))) {
    const src = normalizeFrameSrc(readAttribute(frame[1], "src"));
    if (src) return resultForSrc(src);
  }

  /* A bare iframe address, with no markup around it. */
  if (!/[<>]/.test(text.trim())) {
    const bare = text.trim().split(/\s+/)[0];
    const src = normalizeFrameSrc(bare);
    if (src) return resultForSrc(src);
  }

  return rejected();
}

/* The value stored for an existing row, shown back to the admin as a plain
   description of what was kept (never the raw paste). */
export function embedPreview({ embed_type, embed_post, embed_url } = {}) {
  if (embed_type === "telegram" && cleanPost(embed_post)) return `Telegram post: ${cleanPost(embed_post)}`;
  if (embed_url) return `Iframe: ${embed_url}`;
  return "";
}

/* Rows written before this field existed carry no embed_type. A Telegram post
   that was saved as `t.me/<name>/<id>?embed=1` in embed_url is recognised here
   so those videos keep working without a data migration. */
export function embedTypeOf(row) {
  const type = String((row && row.embed_type) || "").trim();
  if (type === "telegram") return cleanPost(row && row.embed_post) ? "telegram" : "";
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

/* The stored `embed_type`. Exactly one of the two values is ever written;
   an empty string means "an ordinary embed link, or no embed at all". */
export function cleanEmbedType(value) {
  const raw = String(value == null ? "" : value).trim().toLowerCase().slice(0, MAX_TYPE);
  return raw === "telegram" || raw === "iframe" ? raw : "";
}

export const EMBED_LIMITS = { MAX_CODE, MAX_URL, MAX_POST, MAX_TYPE };
