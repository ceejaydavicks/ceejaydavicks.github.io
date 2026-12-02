/* ============================================================================
   Ad snippet parsing — the ONLY place a pasted ad snippet is understood.
   ----------------------------------------------------------------------------
   The admin pastes whatever the ad network gave them. We never store and never
   publish that raw HTML. Instead the pasted text is read once, here, and only
   two strictly limited things are kept:

     - the first <script src="…"> address (https only), plus the loading
       attributes the network relies on (async, data-cfasync="false",
       fetchpriority);
     - for the native banner, the id of its container <div id="…">.

   Everything else (inline code, javascript:/data: URLs, http, extra markup,
   unknown attributes, event handlers) is discarded or rejected with a message
   the admin can act on.

   The stored values are therefore inert data: a URL, a short attribute map and
   an id. The public page rebuilds the script element in JavaScript, so no
   pasted markup is ever parsed as HTML.
   ========================================================================== */

const MAX_CODE = 4000;
const MAX_URL = 2048;
const MAX_ID = 120;

/* Attributes that change how the network's loader behaves. Anything else is
   dropped: an unknown attribute on a saved snippet is a place for surprises. */
const KEPT_ATTRIBUTES = ["async", "data-cfasync", "fetchpriority"];
const FETCH_PRIORITIES = ["high", "low", "auto"];

const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const SCRIPT_OPEN_RE = /<script\b([^>]*)\/?>/gi;
const DIV_ID_RE = /<div\b[^>]*?\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const ID_RE = /^[A-Za-z][A-Za-z0-9_:.-]*$/;

function readAttribute(attributes, name) {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const match = pattern.exec(attributes);
  if (!match) return null;
  return match[1] != null ? match[1] : match[2] != null ? match[2] : match[3] != null ? match[3] : "";
}

function hasAttribute(attributes, name) {
  return new RegExp(`(?:^|\\s)${name}(?=[\\s=>/]|$)`, "i").test(attributes);
}

/* Keeps only the three attributes the ad loader needs, with validated values. */
function keptAttributes(attributes) {
  const kept = {};
  if (!attributes) return kept;

  if (hasAttribute(attributes, "async")) kept.async = true;

  const cfasync = readAttribute(attributes, "data-cfasync");
  if (cfasync !== null) {
    const value = String(cfasync).trim().toLowerCase();
    if (value === "false" || value === "true") kept["data-cfasync"] = value;
  }

  const priority = readAttribute(attributes, "fetchpriority");
  if (priority !== null) {
    const value = String(priority).trim().toLowerCase();
    if (FETCH_PRIORITIES.includes(value)) kept.fetchpriority = value;
  }

  return kept;
}

function urlError(value) {
  const lower = value.toLowerCase();
  if (lower.startsWith("javascript:")) return "That is a javascript: address. Ad scripts must use an https:// URL.";
  if (lower.startsWith("data:")) return "That is a data: address. Ad scripts must use an https:// URL.";
  if (lower.startsWith("http://")) return "That address uses http://. Only https:// ad scripts are accepted.";
  return "";
}

function normalizeUrl(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return { error: "No ad script address was found in the pasted text." };
  if (raw.length > MAX_URL) return { error: "That ad script address is too long." };

  const rejected = urlError(raw);
  if (rejected) return { error: rejected };

  let parsed;
  try {
    parsed = new URL(raw);
  } catch (error) {
    return { error: "That ad script address is not a valid https:// URL." };
  }

  if (parsed.protocol !== "https:") {
    return { error: "Only https:// ad scripts are accepted (no http, javascript: or data:)." };
  }
  if (!parsed.hostname || !parsed.hostname.includes(".")) {
    return { error: "That ad script address has no valid host name." };
  }

  return { url: parsed.href.slice(0, MAX_URL) };
}

/* The container div's id, when the snippet has one. An invalid id is ignored:
   a malformed div must not stop a perfectly good script from being saved. */
function containerIdFrom(text) {
  DIV_ID_RE.lastIndex = 0;
  let match;
  while ((match = DIV_ID_RE.exec(text))) {
    const value = String(match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (value && value.length <= MAX_ID && ID_RE.test(value)) return value;
  }
  return "";
}

/**
 * Parse a pasted ad snippet (or a bare script URL).
 *
 * @param {string} raw         exactly what the admin pasted
 * @param {object} [options]
 * @param {boolean} [options.needsContainer] native banner: report the div id too
 * @returns {{ok: boolean, error?: string, src?: string, attrs?: object, containerId?: string}}
 */
export function parseAdSnippet(raw, { needsContainer = false } = {}) {
  const text = typeof raw === "string" ? raw.slice(0, MAX_CODE) : "";
  if (!text.trim()) return { ok: true, src: "", attrs: {}, containerId: "" };

  const scripts = [];
  SCRIPT_RE.lastIndex = 0;
  let match;
  while ((match = SCRIPT_RE.exec(text))) {
    scripts.push({ attributes: match[1] || "", body: match[2] || "" });
  }

  /* Inline script code (anything between a <script> and its closing tag) can
     never be stored: only an https address is kept. A snippet that mixes an
     external loader with an inline bootstrap is fine — the loader is kept and
     the inline part is ignored. A snippet that is *only* inline code is
     refused, because there would be nothing left to save. */
  const hasInlineCode = scripts.some(
    (script) => !readAttribute(script.attributes, "src") && Boolean(script.body.trim())
  );

  /* An unclosed <script src="…"> (no closing tag) still names the loader. */
  if (!scripts.length) {
    SCRIPT_OPEN_RE.lastIndex = 0;
    let open;
    while ((open = SCRIPT_OPEN_RE.exec(text))) scripts.push({ attributes: open[1] || "", body: "" });
  }

  let chosen = null;
  for (const script of scripts) {
    const src = readAttribute(script.attributes, "src");
    if (src && src.trim()) {
      chosen = { src, attributes: script.attributes };
      break;
    }
  }

  if (!chosen) {
    if (hasInlineCode) {
      return {
        ok: false,
        error:
          "That snippet is inline script code, which is never stored or run. " +
          "Paste the script's https:// address, or its <script src=\"…\"></script> tag."
      };
    }
    /* No <script> tag at all: accept a bare address. Anything else (HTML
       without a script src) is refused rather than guessed at. */
    if (/[<>]/.test(text)) {
      return {
        ok: false,
        error:
          "No <script src=\"…\"> address was found in the pasted text. " +
          "Paste the snippet the network gave you, or just its https:// script address."
      };
    }
    const bare = text.trim().split(/\s+/)[0];
    chosen = { src: bare, attributes: "" };
  }

  const normalized = normalizeUrl(chosen.src);
  if (normalized.error) return { ok: false, error: normalized.error };

  return {
    ok: true,
    src: normalized.url,
    attrs: keptAttributes(chosen.attributes),
    containerId: needsContainer ? containerIdFrom(text) : ""
  };
}

/* The admin panel shows what was actually stored, so it can be reviewed
   without the network's surrounding markup. This is generated from the saved
   values — it is never the raw paste. */
export function snippetPreview({ src, attrs, containerId } = {}) {
  if (!src) return "";
  const map = attrs && typeof attrs === "object" ? attrs : {};
  const parts = [`src="${src}"`];
  if (map.async) parts.push("async");
  if (map["data-cfasync"]) parts.push(`data-cfasync="${map["data-cfasync"]}"`);
  if (map.fetchpriority) parts.push(`fetchpriority="${map.fetchpriority}"`);
  const tag = `<script ${parts.join(" ")}></script>`;
  return containerId ? `${tag}\n<div id="${containerId}"></div>` : tag;
}

export const AD_LIMITS = { MAX_CODE, MAX_URL, MAX_ID, KEPT_ATTRIBUTES };
