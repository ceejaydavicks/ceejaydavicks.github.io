/* A MODULE MUST NOT DEPEND ON ANOTHER MODULE'S EXPORTS ARRIVING TOGETHER.
   ---------------------------------------------------------------------------
   A module specifier is resolved and fetched by the BROWSER, so the `v=` the
   server appends to <script src="/assets/watch.js?v=…"> never reaches this
   import. That is how a NEW watch.js could be served beside a STALE, cached
   watch-url.js: this file asked for hasPlayableSource, the old one did not
   export it, linking failed with a SyntaxError — and a module that fails to
   link executes NOTHING. The visitor got a frozen skeleton, not an error.

   The fix is to stop needing anything but stable exports. What is imported
   here is now only what a watch-url.js from any recent deploy has defined; the
   helpers this page needs were moved in, so a version skew can cost freshness,
   never execution. Keep it that way: adding a new named export to the import
   list reintroduces exactly this failure. */
import { watchPathFor } from "./watch-url.js";

/* ============================================================================
   THE WATCH PAGE — /watch/<id>-<slug>
   ----------------------------------------------------------------------------
   A video of its own: its own address, its own title and meta tags, its own
   player and a "More like this" list that keeps loading while the visitor
   scrolls. The page is a static file, so a refresh or a pasted link works on
   Cloudflare Pages exactly like any other page.
   ========================================================================== */

const $ = (selector, root = document) => root.querySelector(selector);

const esc = (value) =>
  String(value == null ? "" : value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[character]));

const clean = (value) => (typeof value === "string" ? value.trim() : "");

/* ---- the three helpers this page needs, kept LOCAL -----------------------
   These live in watch-url.js, and importing them is what broke the page: a new
   watch.js beside a stale cached watch-url.js asked for exports the old file
   did not have, the module failed to LINK, and a module that fails to link runs
   nothing at all — so the skeleton stayed and the video never played.

   Nothing here is duplicated logic: watch-url.js keeps its own copies for the
   home page and for the tests, and these are byte-identical to them. The single
   import that remains is watchPathFor, which every version of that file has
   defined, so a version skew can cost freshness but can never stop this module
   from executing. */

/* Does this row carry a source — and is this row even the full one?
   /api/videos sends a LEAN card row (cardOf): no video_url, but always
   has_thumb. A video that genuinely has no source has video_url === "".
   Truthiness alone cannot tell those apart; has_thumb is the discriminator. */
const cleanUrl = (value) => (typeof value === "string" ? value.trim() : "");
const hasPlayableSource = (row) =>
  Boolean(row) && Boolean(cleanUrl(row.video_url) || cleanUrl(row.embed_url));
const isLeanRow = (row) => Boolean(row) && row.has_thumb != null;

/* A URL, or "" when there is not one.
   `new URL("", page)` returns the PAGE ITSELF, and its protocol is https:, so
   validating the protocol after parsing accepted an ABSENT source and handed
   back the watch page — which the <video> then tried to load as a video. The
   empty check has to happen BEFORE parsing, not after. */
const safeMediaUrl = (value, base) => {
  const candidate = cleanUrl(value);
  if (!candidate) return "";
  try {
    const parsed = new URL(candidate, base);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.href : "";
  } catch (error) {
    return "";
  }
};

/* A URL, or "" when there is not one. The empty check is BEFORE parsing:
   `new URL("", page)` returns the page itself, which is how an absent source
   became a request for this page's own HTML. See safeMediaUrl. */
const safeUrl = (value) => safeMediaUrl(value, window.location.href);

const formatDuration = (seconds) => {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${secs}` : `${minutes}:${secs}`;
};

const plural = (count) => (count === 1 ? "" : "s");

const tone = (index) =>
  ["244, 63, 94", "225, 29, 72", "251, 113, 133", "190, 18, 60", "253, 164, 175"][index % 5];

const ICONS = {
  play: '<path d="M7 4.8c0-.7.8-1.1 1.4-.7l11 7.2a.9.9 0 0 1 0 1.4l-11 7.2c-.6.4-1.4 0-1.4-.7V4.8Z"/>',
  bookmark: '<path d="M6.5 4.5h11a1 1 0 0 1 1 1v14l-6.5-4-6.5 4v-14a1 1 0 0 1 1-1Z"/>',
  share: '<circle cx="18" cy="5" r="2.6"/><circle cx="6" cy="12" r="2.6"/><circle cx="18" cy="19" r="2.6"/><path d="m8.3 10.7 7.4-4.2M8.3 13.3l7.4 4.2"/>',
  telegram: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>'
};

const svg = (name, cls = "icon") =>
  `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[name] || ""}</svg>`;

/* ---- configuration ------------------------------------------------------ */

let SITE_NAME = "BootyMansion";
let TELEGRAM_URL = "";

/* Advertisements are configured in /admin (Settings → "Ads and links") and
   injected by assets/ads.js: at most one native slot on this page, under the
   title/actions and above "More like this" — never next to the player. */

const API_TIMEOUT = 7000;
const RELATED_PAGE = 12;
/* Start the next batch this far before the visitor reaches the bottom. */
const RELATED_LOAD_AHEAD_PX = 800;

/* Cards are images only. Posters are generated when a video is saved, so a
   card never has to load the video file just to find a frame. */
const CARD_PLACEHOLDER = "/assets/embed-placeholder.webp";
function cardThumb(url) {
  const value = clean(url) || CARD_PLACEHOLDER;
  /* safeUrl() turns relative R2 paths into absolute URLs, so compare the
     pathname instead of the raw string. */
  let path = value;
  try {
    const parsed = new URL(value, window.location.href);
    if (parsed.origin === window.location.origin) path = parsed.pathname + parsed.search;
  } catch (error) { /* leave unusual values alone */ }
  if (path.indexOf("/api/media/thumbs/") !== 0) return value;
  return value + (value.includes("?") ? "&w=480" : "?w=480");
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT);
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      credentials: "same-origin",
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`${url} responded ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/* ---- the catalogue ------------------------------------------------------ */

function splitTags(value) {
  const list = Array.isArray(value) ? value : String(value == null ? "" : value).split(",");
  return list.map((tag) => clean(tag)).filter(Boolean);
}

/* THE ROW AS THE PAGE KNOWS IT.
   `hasSource` is the load-bearing field: it answers "is the playable URL
   MISSING FROM THIS ROW, or genuinely absent from this video?" A lean card row
   and an unplayable video both have an empty video_url, so without this flag
   they are indistinguishable — and treating the first as the second is what
   showed "This video cannot play here" on videos that play fine.
   `url`/`directUrl` are kept strictly in step: `url` is what the player and the
   error's "open in a new tab" link use. */
function rowToVideo(row) {
  if (!row || typeof row !== "object") return null;

  const embedUrl = clean(row.embed_url);
  const videoUrl = clean(row.video_url);
  const title = clean(row.title);
  if (!title) return null;

  const directUrl = safeUrl(videoUrl);
  const embed = /^https?:\/\//i.test(embedUrl) ? embedUrl : "";

  const durationSeconds = RULES.seconds(row.duration_seconds) || RULES.seconds(row.duration);

  return {
    id: row.id != null ? `a${row.id}` : null,
    title,
    creator: clean(row.creator),
    views: clean(row.views),
    duration: clean(row.duration) || formatDuration(durationSeconds),
    durationSeconds,
    tag: clean(row.tag),
    tags: splitTags(row.tags).length ? splitTags(row.tags) : splitTags(row.tag),
    category: clean(row.tag),
    caption: clean(row.caption),
    description: clean(row.caption),
    thumb: safeUrl(row.thumbnail_url),
    hasThumb: row.has_thumb != null
      ? Boolean(Number(row.has_thumb))
      : Boolean(row.thumbnail_url && row.thumbnail_url !== "/assets/embed-placeholder.webp"),
    frameUrl: clean(row.frame_url),
    url: directUrl || embed,
    directUrl,
    /* Does this row carry a source at all — and is this row even the full one?
       See hasPlayableSource/isLeanRow in watch-url.js. */
    hasSource: hasPlayableSource(row),
    lean: isLeanRow(row),
    embed: embed || null,
    embedUrl,
    /* A row saved from a pasted Telegram widget code. Only the post reference
       ("channel/123") is stored — the widget itself is built in the player
       from a fixed script address, never from anything the admin pasted. */
    embedType: clean(row.embed_type) === "telegram" ? "telegram" : "",
    embedPost: clean(row.embed_post),
    orientation: row.orientation === "vertical" ? "vertical" : "horizontal",
    /* No upload date is sent to the browser: the public API sorts the list
       newest-first on the server and never returns created_at. */
    ratio: 0
  };
}

/* DURATION RULES, WITH THE SHARED MODULE AS A PREFERENCE.
   window.VideoRules comes from assets/video-rules.js, a classic script loaded
   with `defer` BEFORE this module — but "before" is not a guarantee. A failed
   or blocked request for it left window.VideoRules undefined, and the first
   call threw out of the module entirely, which is another way this page could
   freeze with nothing rendered. The fallback below is the same 60-second rule
   the module uses, so behaviour is identical whether it loaded or not. */
const RULES = window.VideoRules || {
  seconds(value) {
    if (value == null || value === "") return 0;
    const text = String(value).trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
    const parts = text.split(":").map(Number);
    if (!parts.length || parts.some((n) => !Number.isFinite(n))) return 0;
    return parts.reduce((total, part) => total * 60 + part, 0);
  },
  isShort(value) {
    const seconds = this.seconds(value);
    return seconds > 0 && seconds <= 60;
  }
};

const isShort = (video) => RULES.isShort(video.durationSeconds);

/* ---- data ---------------------------------------------------------------

   NOTHING ON THIS PAGE WAITS FOR THE CATALOGUE ANY MORE.
   ---------------------------------------------------------------------------
   This module used to open with `await Promise.all([Catalogue.load(),
   Catalogue.settings()])` — a top-level await on the WHOLE catalogue. A module
   that awaits at the top level does not finish evaluating, and a document with
   such a module does not fire `load`, so on a slow connection every line below
   this point (the player upgrade, "More like this", hiding the skeleton, and
   the loader's own hide) waited for a ~185 KB download. The loader sat on the
   screen until its 8-second failsafe hid it over a page with no cards on it.
   That is the "tap does nothing / stays blank" report.

   The server already writes the video's title, player and source into THIS
   document (functions/_lib/seo-page.js), so the page is playable before any
   script runs. Everything else — the ranked related list, settings — is
   loaded in the background by `startLoading()` and painted when it arrives.
   ========================================================================== */

let loadError = false;
/* Filled by applyCatalogue(); the page never blocks on it. */
let VIDEOS = [];
let RECENCY_RANK = new Map();

function recencyScore(video) {
  const rank = RECENCY_RANK.get(video && video.id);
  return Number.isFinite(rank) ? VIDEOS.length - rank : 0;
}

function applySettings(settings) {
  const siteName = clean(settings.siteName);
  if (siteName) SITE_NAME = siteName.slice(0, 60);
  const telegram = clean(settings.telegramUrl);
  if (/^https?:\/\//i.test(telegram)) TELEGRAM_URL = telegram;
  /* The three ad placements (loaded by assets/ads.js, which shares this
     settings response — no extra request). */
  window.SiteAds?.fromSettings?.(settings);
}

/* Rows arrive once, from the same in-flight request the shared nav uses. */
function applyCatalogue(catalogue) {
  const rows = Array.isArray(catalogue && catalogue.videos) ? catalogue.videos : [];
  VIDEOS = rows.map(rowToVideo).filter(Boolean);
  RECENCY_RANK = new Map(VIDEOS.map((video, index) => [video.id, index]));
}

/* ---- the video that was asked for --------------------------------------- */

/* The video is in the ADDRESS: /watch/61-legs-up-dick-in. The old
   /watch/?v=61 links still work — the server answers them with a 301 to the
   readable address — but the id is read from the path, with `?v=` as a
   fallback for a page that arrives some other way. */
const PATH_ID = (() => {
  /* Both id forms: a site video (61) and a bot video (tg-98882ffa340f). The
     bot form used to be dropped here, so its page could never find itself in
     the catalogue even when the row existed. */
  const match = /^\/watch\/(tg-[0-9a-f]{12}|\d{1,20})(?:-|\/|$)/i.exec(window.location.pathname);
  return match ? match[1].toLowerCase() : "";
})();
const requested = PATH_ID || clean(new URLSearchParams(window.location.search).get("v"));

/* THE DATABASE ID BEHIND THE ADDRESS.
   A bot video's address carries the bot's own id (tg-<hex>), but that video's
   row in the catalogue — and its entry in /api/videos/<id> — is keyed by the
   numeric D1 id (489). The public API never exposes source_id (deliberately:
   it is read by every visitor), so the address alone cannot tell us 489.

   The catalogue can, when it carries the row: that is the ONE association in
   this browser, and it costs nothing. The server-rendered page can too, via the
   share link it already writes with the numeric id. Either way the answer is
   free; without it the player has no stream to load.

   `resolveDetailId` is used for the DETAIL request, which must be keyed
   numerically. Everything else (canonical address, links) keeps `requested`. */
function numericIdFor(botId) {
  if (!botId) return "";
  /* A site video: the address already IS the database id. */
  if (/^\d+$/.test(botId)) return botId;
  /* A bot video: the server wrote the numeric id onto the player element it
     rendered. The canonical link cannot be used for this — it carries the same
     tg-<hex> address we started from. */
  try {
    const value = $("#watch-player")?.dataset?.videoId || "";
    if (/^\d{1,20}$/.test(value)) return value;
  } catch (error) { /* not fatal */ }
  return "";
}
/* The catalogue's own ids carry an "a" prefix on numeric rows (a61) and are
   bare for bot rows (tg-98882ffa340f), so compare on the bare form. */
const bareId = (value) => String(value == null ? "" : value).replace(/^a(?=\d)/, "");
/* Resolved from the catalogue when it arrives (see `resolveFromCatalogue`),
   and from the server's own row immediately below. Never a blocking wait. */
let current = null;

/* True when the document arrived already rendered for this video, so the
   caption, title and meta on screen are the server's own. */
let infoServedByServer = false;

function findCurrent() {
  return VIDEOS.find((video) => bareId(video.id) === requested) ||
    VIDEOS.find((video) => String(video.id) === requested) ||
    null;
}

/* The list is deliberately lean: only the watch page needs the playable URL
   and the longer description. A detail prefetched from a card on the home
   page lets this render with no network wait at all. */
/* Fold a full detail row into the video the page already holds.
   THE ORDER HERE IS THE BUG FIX. `cachedDetail()` is filled by
   Catalogue.prefetch(), which stores a LEAN card row — so `direct` was "", and
   assigning it unconditionally REPLACED the playable URL with nothing. The
   player then had no source and said "cannot play here". A value from the
   detail row now only ever ADDS: an empty field never overwrites a good one.
   The row that produced this also proves the video IS playable, so hasSource
   and lean are updated from it — that is what lets the player tell a
   still-unloaded source apart from a video that genuinely has none. */
function mergeDetail(video, row) {
  if (!video || !row) return video;
  const embed = clean(row.embed_url);
  const direct = safeUrl(row.video_url);
  const caption = clean(row.caption) || video.caption;
  const embedType = clean(row.embed_type) === "telegram" ? "telegram" : video.embedType;
  const embedPost = clean(row.embed_post) || video.embedPost;
  const embedUrl = embed || video.embedUrl;
  const directUrl = direct || video.directUrl;
  const merged = {
    ...video,
    creator: clean(row.creator) || video.creator,
    caption,
    description: caption || video.description,
    thumb: safeUrl(row.thumbnail_url) || video.thumb,
    directUrl,
    embedUrl,
    embed: safeUrl(embedUrl) || null,
    embedType,
    embedPost,
    /* `url` is the player's source and the fallback link's target, so it is
       derived from the two fields above rather than stored separately. */
    url: directUrl || (embedType === "telegram" && embedPost ? "" : safeUrl(embedUrl)) || ""
  };
  if (hasPlayableSource(row)) {
    merged.hasSource = true;
    merged.lean = false;
  }
  return merged;
}

/* THE DETAIL IS WHAT MAKES A VIDEO PLAY, SO IT MUST NOT DEPEND ON `current`.
   This used to run only when `current` was already truthy — i.e. when the
   CACHED CATALOGUE happened to resolve the address. For a bot video the
   catalogue holds only the numeric id, so `current` stayed null, this block
   was skipped, and the player rendered its "cannot play here" fallback with no
   source. The browser never requested the stream; that is why Observability
   showed zero requests to /api/videos/tg-…/*.

   One detail request per watch page, only when the catalogue did not already
   carry the playable row. The full row it returns rebuilds `current` even when
   the catalogue missed, so a bot video needs no source_id on the public API. */
/* THE SOURCE THE SERVER ALREADY SENT.
   The page the browser just received was rendered from the video's real row, so
   it can carry the playable URL in a JSON block. Reading it costs nothing: no
   request, no read, no cache. It also makes a card tap and a cold load start
   identical — the whole point of this change — because neither has to go and
   ask for something the document already contains. */
function serverPlayerSource() {
  try {
    const node = document.getElementById("watch-source");
    if (!node) return null;
    const data = JSON.parse(node.textContent || "{}");
    return data && typeof data === "object" ? data : null;
  } catch (error) {
    return null;
  }
}

const served = serverPlayerSource();
if (served) {
  const patch = {
    video_url: clean(served.video_url),
    embed_url: clean(served.embed_url),
    embed_type: clean(served.embed_type),
    embed_post: clean(served.embed_post)
  };
  if (hasPlayableSource(patch)) {
    /* Build the video from the served row where the page has none yet, then
       fold the source in. `current` may be null when the catalogue could not
       resolve the address at all — the server's own row still makes the page
       playable, which is exactly the fallback the server-side lookup owes. */
    if (!current) {
      current = rowToVideo({ id: numericIdFor(requested) || undefined, title: ($("#watch-title")?.textContent || "Video").trim(), ...patch });
    } else {
      current = mergeDetail(current, patch);
    }
  }
}

/* THE DETAIL IS A FALLBACK, NEVER A GATE.
   ---------------------------------------------------------------------------
   This block used to run at module TOP LEVEL, with two `await`s, so the whole
   page waited for it. It now runs after the page is already on screen, and
   only when the document did not already carry a playable source.

   It is still exactly ONE request (see assets/catalogue.js: the detail is a
   single GET with a 15-second budget), and it is skipped entirely on every
   page the server rendered with its source embedded. */
async function resolveDetail() {
  const detailId = numericIdFor(requested);

  if (window.Catalogue) {
    if (current) {
      /* A PREFETCHED ROW IS NOT A DETAIL.
         `cachedDetail` is filled by prefetch() with a lean card row, and it
         used to be the ONLY thing consulted, so a video whose card had been
         prefetched was merged with a row that has no video_url and never asked
         the server for the real one. A lean cached row is used for its text,
         and the real detail is still fetched unless it was a full row. */
      const cached = window.Catalogue.cachedDetail(detailId || requested);
      if (cached) current = mergeDetail(current, cached);
      /* THE INVARIANT: never render a player for a row that has no source while
         a source might still exist. `!current.hasSource` is the condition — not
         "the player is empty" — because a lean row can look complete. */
      if (detailId && !(current && current.hasSource)) {
        const detail = await window.Catalogue.detail(detailId);
        if (detail) current = mergeDetail(current, detail);
      }
    } else if (detailId) {
      const detail = await window.Catalogue.detail(detailId);
      if (detail) current = rowToVideo(detail);
    }
    if (detailId) window.Catalogue.prefetch(detailId);
    return Boolean(current);
  }

  if (requested && (!current || !current.hasSource)) {
    /* NO CATALOGUE MODULE, OR THE PAGE HAS NO SOURCE.
       Ask the detail endpoint directly. Still exactly ONE request, and only
       when the page has no playable source yet. */
    const direct = /^\d+$/.test(requested)
      ? requested
      : numericIdFor(requested) ||
        (/\/watch\/(\d{1,20})(?:-|$)/.exec(document.querySelector('link[rel="canonical"]')?.getAttribute("href") || "") || [])[1];
    if (direct) {
      try {
        const payload = await fetchJson(`/api/videos/${encodeURIComponent(direct)}?shape=nodates2`);
        if (payload && payload.video) {
          current = current ? mergeDetail(current, payload.video) : rowToVideo(payload.video);
        }
      } catch (error) {
        /* Leave `current` as it is: the player reports its own reason. */
      }
    }
  }
  return Boolean(current);
}

/* ---- page title and meta tags ------------------------------------------ */

function setMeta(selector, attribute, value) {
  const node = $(selector);
  if (!node) return;
  if (value) node.setAttribute(attribute, value);
  else node.removeAttribute(attribute);
}

function applyHead(video) {
  /* A page the server rendered already has its one head: its own title, its
     caption as the description, the video's share image as og:image and the
     readable canonical address. Writing them again from the browser would only
     make the visible tags differ from the ones a crawler read. A page without
     that mark (a local static preview) still gets them here. */
  if (document.documentElement.getAttribute("data-seo") === "1") return;

  if (!video) {
    document.title = `Watch · ${SITE_NAME}`;
    setMeta("#meta-description", "content", "");
    setMeta("#og-title", "content", "");
    setMeta("#og-description", "content", "");
    setMeta("#og-image", "content", `${window.location.origin}/assets/og-logo-v3.png`);
    return;
  }

  const title = `${video.title} · ${SITE_NAME}`;
  document.title = title;

  const description =
    clean(video.caption) ||
    [video.creator, video.duration, video.views ? `${video.views} views` : ""]
      .filter(Boolean)
      .join(" · ") ||
    `Watch ${video.title} on ${SITE_NAME}.`;

  setMeta("#meta-description", "content", description.slice(0, 300));
  setMeta("#og-title", "content", title);
  setMeta("#og-description", "content", description.slice(0, 300));
  /* Link previews use the site logo, never the video poster. */
  setMeta("#og-image", "content", `${window.location.origin}/assets/og-logo-v3.png`);

  const canonical = $("#canonical");
  if (canonical) canonical.setAttribute("href", publicWatchUrl(video));
}

/* ---- the player --------------------------------------------------------- */

function playerBackdrop(video) {
  if (!video || !video.thumb) return null;
  const blur = document.createElement("img");
  blur.className = "video-frame__blur";
  blur.src = video.thumb;
  blur.alt = "";
  blur.decoding = "async";
  blur.setAttribute("aria-hidden", "true");
  return blur;
}

/* The sources to try for a video, best first, without duplicates.
   The SAME video can be stored under more than one address — a bot video's
   stream, a direct file, an embed — and a single dead host must not be the end
   of the page. This is a bounded list, not a retry loop: it is walked once,
   only after the browser reports a load error. */
function sourceCandidates(video) {
  if (!video) return [];
  const list = [];
  const push = (value) => {
    const url = safeUrl(value);
    if (url && !list.includes(url)) list.push(url);
  };
  push(video.directUrl);
  push(video.url);
  push(video.embedUrl);
  return list;
}

/* The dead end is now recoverable.
   A visitor whose first source failed gets a "Try again" that advances to the
   next known source (or re-sets the same one), plus a link that opens the video
   on its own, outside the page. Neither is a refresh of the whole page and
   neither issues a request until it is pressed. */
function makeFallback(video, { onRetry, canRetry, target } = {}) {
  const fallback = document.createElement("div");
  fallback.className = "player-empty";
  const message = document.createElement("strong");
  message.textContent = canRetry
    ? "This source did not load."
    : "This video cannot play here.";
  fallback.append(message);

  const actions = document.createElement("div");
  actions.className = "player-empty__actions";

  if (onRetry && canRetry) {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn btn-accent";
    retry.textContent = "Try again";
    retry.addEventListener("click", onRetry, { once: true });
    actions.append(retry);
  }

  /* Open the video itself — never the watch page, which would just reload this
     page. A Telegram post is opened at its own post address. */
  const href =
    safeUrl(target) ||
    (video && video.embedType === "telegram" && video.embedPost
      ? safeUrl(`https://t.me/${video.embedPost}`)
      : "");
  if (href) {
    const link = document.createElement("a");
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open in a new tab";
    actions.append(link);
  }

  if (actions.childNodes.length) fallback.append(actions);
  return fallback;
}

/* ---- a Telegram post ------------------------------------------------------
   A post is shown by Telegram's own widget. Nothing the admin pasted is used
   here: the address is a constant of this file, the only variable is the post
   reference that was validated on the server (`^[A-Za-z0-9_]{4,32}/\d+$`).
   The container reserves the space the widget needs, so the page never jumps,
   and if the widget has not appeared after eight seconds the visitor gets a
   link to the post instead. There is no autoplay — Telegram's widget decides
   what it shows and starts nothing by itself. */

const TELEGRAM_WIDGET_SRC = "https://telegram.org/js/telegram-widget.js?24";
const TELEGRAM_POST_RE = /^[A-Za-z0-9_]{4,32}\/\d+$/;
const TELEGRAM_READY_MS = 8000;

function telegramPostUrl(post) {
  return `https://t.me/${post}`;
}

function telegramUnavailable(holder, post) {
  if (!holder || holder.dataset.failed === "1") return;
  holder.dataset.failed = "1";
  holder.replaceChildren();

  const panel = document.createElement("div");
  panel.className = "player-empty player-empty--telegram";

  const line = document.createElement("strong");
  line.textContent = "This video can't be shown here.";
  panel.append(line);

  if (post) {
    const link = document.createElement("a");
    link.href = telegramPostUrl(post);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open in Telegram";
    panel.append(link);
  }

  holder.append(panel);
  holder.classList.remove("is-loading");
  holder.classList.add("is-failed");
}

function renderTelegramPost(frame, post, backdrop) {
  const holder = document.createElement("div");
  holder.className = "watch__telegram is-loading";
  /* The height is reserved here, before anything loads, so the list under the
     player never moves when the widget arrives. */
  holder.style.setProperty("--telegram-height", "420px");

  /* The skeleton is a placeholder only: the widget script replaces it. */
  const skeleton = document.createElement("div");
  skeleton.className = "watch__telegram-skeleton";
  skeleton.setAttribute("aria-hidden", "true");
  holder.append(skeleton);

  frame.append(...(backdrop ? [backdrop] : []), holder);

  /* The 16:9 frame is replaced by the reserved, taller box of a post. The
     class is the only thing the stylesheet needs to know. */
  frame.classList.add("is-telegram");

  /* The post reference is set as an attribute of a script built here. It can
     only ever be `<name>/<digits>`: anything else would not be rendered. */
  const script = document.createElement("script");
  script.src = TELEGRAM_WIDGET_SRC;
  script.async = true;
  script.setAttribute("data-telegram-post", post);
  script.setAttribute("data-width", "100%");
  script.addEventListener("error", () => telegramUnavailable(holder, post), { once: true });
  holder.append(script);

  /* The widget swaps the skeleton for an <iframe>. Watching the holder's own
     height lets the reserved space grow to whatever the post needs, without
     ever shrinking below the reserved 420px (no jump either way). */
  let settled = false;
  const settle = (ok) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (!ok) {
      telegramUnavailable(holder, post);
      return;
    }
    holder.classList.remove("is-loading");
  };

  const timer = setTimeout(() => {
    if (holder.querySelector("iframe")) settle(true);
    else settle(false);
  }, TELEGRAM_READY_MS);

  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1];
      if (!box) return;
      const height = Math.round(box.contentRect.height);
      if (!height) return;
      holder.style.setProperty("--telegram-height", `${Math.max(420, height)}px`);
      /* A visible widget that has taken real space is the ready signal; the
         skeleton alone is not. */
      const widget = holder.querySelector("iframe, .tgme_widget_message, .telegram-post");
      if (widget && height > 60) settle(true);
    });
    observer.observe(holder);
  }
}

/* ---- framed embeds: provider iframes and sandboxed widgets ---------------
   LOCAL COPIES of the builders in watch-url.js — see the version-skew note at
   the top of this file: only watchPathFor may be imported, so these are kept
   byte-identical to the copies the tests drive. */

export const PROVIDER_IFRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-presentation allow-popups allow-forms";
const WIDGET_IFRAME_SANDBOX =
  "allow-scripts allow-popups allow-presentation allow-forms";

const WIDGET_ATTR_RE = /^data-[a-z0-9-]{1,40}$/i;
const CONTAINER_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** The parsed `embed_data` JSON of a row, or null. Never trusts the column. */
function embedDataOf(row) {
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
function embedRatio(row) {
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
function widgetSpecOf(row) {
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
function widgetSrcdoc(spec) {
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

function mountEmbedFrame(frame, video, backdrop, build) {
  frame.style.setProperty("--watch-ar", embedRatio(video));

  const holder = document.createElement("div");
  holder.className = "watch__embed is-loading";
  const skeleton = document.createElement("div");
  skeleton.className = "watch__embed-skeleton";
  skeleton.setAttribute("aria-hidden", "true");
  holder.append(skeleton);
  frame.append(...(backdrop ? [backdrop] : []), holder);

  let settled = false;
  const settle = (loaded) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    holder.classList.remove("is-loading");
    skeleton.remove();
    if (!loaded) {
      const url = safeUrl(video.embedUrl);
      if (url) {
        const link = document.createElement("a");
        link.className = "watch__embed-open";
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "Open original";
        holder.append(link);
      }
    }
  };
  const timer = setTimeout(() => settle(false), EMBED_READY_MS);

  const built = build();
  built.addEventListener("load", () => {
    if (!settled) {
      settle(true);
      return;
    }
    /* It loaded after the button appeared: the escape hatch has done its
       job and the frame is now usable. */
    const open = holder.querySelector(".watch__embed-open");
    if (open) open.remove();
    holder.classList.remove("is-failed");
  });
  built.addEventListener("error", () => {
    holder.classList.add("is-failed");
    settle(false);
  });
  holder.append(built);
}

function renderPlayer(video) {
  const frame = $("#watch-player");
  if (!frame || !video) return;

  /* A frame hidden by an earlier verdict is still a frame: showing the player
     is part of rendering it. */
  frame.hidden = false;

  /* The frame keeps the wide shape of the site: a wide video fills it, and a
     vertical one keeps its own ratio in the middle while the blurred poster
     fills the sides — no black bars. */
  frame.style.setProperty("--watch-ar", "16 / 9");

  const backdrop = playerBackdrop(video);

  /* ADOPT THE SERVER'S <video> RATHER THAN REPLACING IT.
     The server now writes the player, so it is already loading the clip when
     this runs. Re-creating the element would throw away a request that is
     already in flight — and on a slow phone that is the difference between
     almost-instant and a second wait. Reusing it also means a module that
     failed to run at all still leaves a working player behind, which is the
     whole point of rendering it server-side.
     `src` is only re-set when it differs from the source we are about to use,
     so the adopted element is not restarted needlessly. */
  const adopted = frame.querySelector("video");

  /* CLEAR THE FRAME WITHOUT DETACHING A PLAYER THAT IS ALREADY LOADING.
     `replaceChildren()` took the server's <video> out of the document, and a
     media element that leaves the document goes back to NETWORK_EMPTY — its
     download is aborted. The element was therefore "adopted" only to be
     restarted from zero (and its autoplay attempt raced that reload, which is
     how a page ends up with a player that shows a black box and never plays).
     The video now stays exactly where the server put it; only its siblings are
     cleared, and the branches below that do not use it call discardPlayer(). */
  const discardPlayer = () => {
    if (adopted && adopted.parentNode === frame) adopted.remove();
  };
  Array.prototype.slice.call(frame.children).forEach((child) => {
    if (child !== adopted) child.remove();
  });

  /* A Telegram post comes first: its value is valid, then it is played by the
     widget — never by the iframe branch below, which would add autoplay. */
  if (video.embedType === "telegram" && TELEGRAM_POST_RE.test(String(video.embedPost || ""))) {
    discardPlayer();
    renderTelegramPost(frame, video.embedPost, backdrop);
    return;
  }

  if (video.embedType === "telegram") {
    /* A stored reference that no longer validates: never guess, never build a
       script from it, just explain it. */
    discardPlayer();
    frame.append(...(backdrop ? [backdrop] : []), makeFallback(video));
    return;
  }

  /* A third-party widget runs in a sandboxed srcdoc frame WITHOUT
     allow-same-origin: it can never read this site's cookies, localStorage or
     the admin session. The only things that run are the https loader and the
     data-* attributes the parser kept. */
  if (video.embedType === "script") {
    const spec = widgetSpecOf(video);
    if (spec) {
      discardPlayer();
      mountEmbedFrame(frame, video, backdrop, () => {
        const iframe = document.createElement("iframe");
        iframe.srcdoc = widgetSrcdoc(spec);
        iframe.title = `${video.title} widget`;
        iframe.loading = "lazy";
        iframe.referrerPolicy = "no-referrer-when-downgrade";
        iframe.allow = "autoplay; fullscreen; picture-in-picture; encrypted-media";
        iframe.setAttribute("allowfullscreen", "");
        iframe.setAttribute("sandbox", WIDGET_IFRAME_SANDBOX);
        return iframe;
      });
      return;
    }
    /* A stored widget that no longer validates: never guess, never build a
       script from it, just explain it. */
    frame.append(...(backdrop ? [backdrop] : []), makeFallback(video));
    return;
  }

  if (video.embedUrl) {
    const embed = safeUrl(video.embedUrl);
    if (embed) {
      discardPlayer();
      mountEmbedFrame(frame, video, backdrop, () => {
        const iframe = document.createElement("iframe");
        const target = new URL(embed);
        target.searchParams.set("autoplay", "1");
        target.searchParams.set("muted", "1");
        iframe.src = target.href;
        iframe.title = `${video.title} video`;
        iframe.loading = "lazy";
        iframe.referrerPolicy = "no-referrer-when-downgrade";
        iframe.allow = "autoplay; fullscreen; picture-in-picture; encrypted-media";
        iframe.setAttribute("allowfullscreen", "");
        /* A real provider's player may use its own storage, but nothing gets
           to move the top page: allow-top-navigation is deliberately absent. */
        iframe.setAttribute("sandbox", PROVIDER_IFRAME_SANDBOX);
        return iframe;
      });
      return;
    }
  }

  /* EVERY KNOWN SOURCE, NOT JUST THE FIRST.
     One dead host used to end the page. The same video now has its candidates
     walked in order — direct file, stream, embed — and only when none of them
     loads does the visitor see the error. The walk is bounded by the length of
     that list (three at most), happens only on a real error event, and never
     runs on its own: nothing is retried unless it fails. */
  const sources = sourceCandidates(video);
  if (!sources.length) {
    /* Genuinely nothing to play. Report the reason honestly rather than
       blaming the browser, and only after the detail fetch in the block above
       had its chance to supply a source. */
    discardPlayer();
    frame.append(...(backdrop ? [backdrop] : []), makeFallback(video));
    return;
  }

  const media = adopted || document.createElement("video");
  media.controls = true;
  media.playsInline = true;
  media.preload = "metadata";
  media.autoplay = true;
  media.muted = true;
  media.setAttribute("aria-label", `${video.title} video`);
  if (video.thumb) media.poster = video.thumb;

  /* The big play button: it is there when autoplay is blocked, and it is
     always the way to start the video with a single tap. */
  const playButton = document.createElement("button");
  playButton.type = "button";
  playButton.className = "watch__play";
  playButton.setAttribute("aria-label", `Play ${video.title}`);
  playButton.innerHTML = svg("play", "icon icon--fill");

  const start = () => {
    const started = media.play();
    if (started && typeof started.catch === "function") started.catch(() => {});
    frame.classList.add("is-playing");
  };

  playButton.addEventListener("click", start);
  media.addEventListener("play", () => frame.classList.add("is-playing"));

  let index = 0;

  /* Mount a source. `autoplayOnLoad` is false for a source the visitor asked
     for by pressing "Try again" — the press is the gesture, not a reason to
     start over loudly. */
  const mount = (autoplayOnLoad) => {
    media.autoplay = autoplayOnLoad;
    /* Keep an already-loading element on the same source: re-assigning `src`
       makes the browser discard and re-request everything it has buffered.

       `currentSrc` IS EMPTY UNTIL THE BROWSER HAS PICKED A SOURCE, and a
       server-rendered player carries its URL in a <source> CHILD — which
       leaves `media.src` empty too. Comparing only those two therefore
       concluded "no source yet" for a player that was already streaming, and
       assigned `src`, which DROPS the <source> child and restarts the download
       from byte zero. On a phone that is a video that never starts: it was
       playing (or buffering) and the first upgrade threw it away. The child is
       consulted first now, so the element that is already loading is kept. */
    let current = media.currentSrc || media.src || "";
    if (!current) {
      const child = media.querySelector("source[src]");
      const raw = child && child.getAttribute("src");
      if (raw) {
        try { current = new URL(raw, window.location.href).href; } catch (error) { current = raw; }
      }
    }
    if (current !== sources[index]) media.src = sources[index];
    if (autoplayOnLoad) {
      const started = media.play();
      if (started && typeof started.catch === "function") {
        started.then(() => frame.classList.add("is-playing")).catch(() => frame.classList.remove("is-playing"));
      }
    }
  };

  /* A source failed: move to the next one, silently, before showing anything.
     When the list is exhausted the error is shown — with a Try again that
     re-walks from the current source, and a link that opens it directly. */
  const offerFallback = () => {
    const canRetry = sources.length > 0;
    frame.replaceChildren(
      ...(backdrop ? [backdrop] : []),
      makeFallback(video, {
        canRetry,
        target: sources[index],
        onRetry: () => {
          frame.replaceChildren(...(backdrop ? [backdrop] : []), media, playButton);
          mount(false);
          start();
        }
      })
    );
  };

  media.addEventListener("error", () => {
    if (!frame.contains(media)) return;
    index += 1;
    if (index < sources.length) {
      mount(true);
      return;
    }
    /* Every candidate is dead. Stay on the last one for "open in a new tab". */
    index = sources.length - 1;
    offerFallback();
  });

  /* Same reason as above: an adopted player is already a child, so it is not
     appended a second time (which would move it and restart nothing but would
     also reorder the backdrop). The professional order is backdrop, video,
     button. */
  if (backdrop) frame.insertBefore(backdrop, frame.firstChild);
  if (adopted !== media || media.parentNode !== frame) frame.append(media);
  frame.append(playButton);
  mount(true);
}

/* ---- the details under the player --------------------------------------- */

function renderInfo(video) {
  const title = $("#watch-title");
  const caption = $("#watch-caption");
  const meta = $("#watch-meta");

  if (!video) return;

  title.textContent = video.title;

  if (video.caption) {
    caption.textContent = video.caption;
    caption.hidden = false;
  } else if (!infoServedByServer) {
    /* The server writes this page's caption into the HTML. A row that did not
       carry one (the source the server embedded, or a lean card) must not
       erase it. */
    caption.hidden = true;
  }

  const bits = [];
  if (video.creator) bits.push(`<span>${esc(video.creator)}</span>`);
  if (video.views) bits.push(`<span>${esc(video.views)} views</span>`);
  if (video.duration) bits.push(`<span>${esc(video.duration)}</span>`);
  /* Upload dates/times are deliberately never shown to visitors. */
  if (isShort(video)) bits.push(`<span class="watch__short">Short</span>`);
  meta.innerHTML = bits.join('<span class="watch__dot" aria-hidden="true">·</span>');

}

/* ---- share, save, telegram ---------------------------------------------- */

const SAVED_KEY = `saved:${SITE_NAME}`;

function savedSet() {
  try {
    return new Set(JSON.parse(localStorage.getItem(SAVED_KEY) || "[]"));
  } catch (error) {
    return new Set();
  }
}

function syncSaveButton(saved) {
  const button = $("#watch-save");
  if (!button) return;
  button.classList.toggle("is-on", saved);
  button.setAttribute("aria-pressed", String(saved));
  const label = button.querySelector("span:last-child");
  if (label) label.textContent = saved ? "Saved" : "Save";
}

function toggleSave() {
  if (!current) return;
  const saved = savedSet();
  const nowSaved = !saved.has(current.id);
  if (nowSaved) saved.add(current.id);
  else saved.delete(current.id);
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify([...saved]));
  } catch (error) {
    /* Private mode: saving is skipped silently. */
  }
  syncSaveButton(nowSaved);
}

/* Always share the video's canonical page — never the media file, an /api/
   URL or a thumbnail.
   On a watch page the address bar already IS the canonical address: the server
   answered the old /watch/?v=61 form with a 301 to /watch/61-legs-up-dick-in,
   so the path carries both the id and the title slug and no query at all. That
   path is used as it stands — it is authoritative even before the video itself
   is known, which matters because a seeding `?v=` query may still be on the
   address bar until the catalogue answers. Anything else is built from the id
   and the title. */
function publicWatchUrl(video) {
  const origin = window.location.origin;
  const here = window.location.pathname;
  const canonicalHere = /^\/watch\/\d+(?:-[^/]*)?$/.test(here) ? `${origin}${here}` : "";
  if (!video) return canonicalHere;
  const id = String(video.id || "").replace(/^a/, "");
  const match = /^\/watch\/(\d+)(?:-[^/]*)?$/.exec(here);
  if (canonicalHere && match && match[1] === id) return canonicalHere;
  return `${origin}${watchUrl(video)}`;
}

async function shareCurrent() {
  if (!current) return;
  /* Only the bare URL is shared. A title/text field is what messaging apps
     paste in front of the link; the per-video og: preview supplies the title
     on its own when the link unfurls. */
  const url = publicWatchUrl(current).trim();

  if (navigator.share) {
    try {
      await navigator.share({ url });
      return;
    } catch (error) {
      /* The visitor dismissed the sheet — fall through to copying. */
    }
  }

  try {
    await navigator.clipboard.writeText(url);
    const note = $("#watch-note");
    if (note) {
      note.textContent = "Link copied";
      note.classList.add("is-visible");
      window.setTimeout(() => note.classList.remove("is-visible"), 2200);
    }
  } catch (error) {
    /* Nothing else to try — the address bar has the link. */
  }
}

function setupActions() {
  const save = $("#watch-save");
  if (save) save.addEventListener("click", toggleSave);

  const share = $("#watch-share");
  if (share) share.addEventListener("click", shareCurrent);

  const telegram = $("#watch-telegram");
  if (telegram) {
    if (/^https?:\/\//i.test(TELEGRAM_URL)) {
      telegram.href = TELEGRAM_URL;
      telegram.target = "_blank";
      telegram.rel = "noopener noreferrer";
    } else {
      telegram.hidden = true;
    }
  }

}

/* ---- the related list --------------------------------------------------- */

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "video", "clip", "this", "that", "from", "your", "you",
  "are", "was", "here", "have", "will", "not", "but", "all", "can", "her", "his", "she",
  "him", "they", "them", "its", "out", "into", "over", "when", "what", "some", "more",
  "telegram", "instagram", "http", "https", "www", "com"
]);

function keywordSet(video) {
  const text = `${video.title} ${video.caption || ""} ${video.description || ""}`.toLowerCase();
  const words = text.split(/[^a-z0-9']+/).filter((word) => word.length >= 3 && !STOP_WORDS.has(word));
  return new Set(words);
}

/* How close two videos are: shared tags first, then the words they share,
   then a similar length or the same shape, and finally the newest one. */
function rankRelated(video, current, currentTags, currentWords) {
  const tags = (video.tags || []).map((tag) => tag.toLowerCase());
  let shared = 0;
  currentTags.forEach((tag) => {
    if (tags.includes(tag)) shared += 1;
  });

  const words = keywordSet(video);
  let keywords = 0;
  currentWords.forEach((word) => {
    if (words.has(word)) keywords += 1;
  });

  let close = 0;
  const here = Number(current.durationSeconds) || 0;
  const there = Number(video.durationSeconds) || 0;
  if (here > 0 && there > 0) {
    close = Math.max(0, 1 - Math.abs(here - there) / Math.max(here, there));
  }

  return { video, shared, keywords, close, at: recencyScore(video) };
}

function relatedVideos(video) {
  const currentTags = new Set((video.tags || []).map((tag) => tag.toLowerCase()));
  const currentWords = keywordSet(video);

  return VIDEOS.filter((item) => item.id !== video.id)
    .map((item) => rankRelated(item, video, currentTags, currentWords))
    .sort((a, b) => {
      if (b.shared !== a.shared) return b.shared - a.shared;
      if (b.keywords !== a.keywords) return b.keywords - a.keywords;
      if (b.close !== a.close) return b.close - a.close;
      return b.at - a.at;
    })
    .map((entry) => entry.video);
}

/* ---- the cards ---------------------------------------------------------- */

/* The readable watch address. Server-rendered cards carry their own href
   (/watch/61-legs-up-dick-in), so the client's cards are given the same one
   instead of a link that would need a 301 first; the id alone is correct if a
   title is ever missing (the server redirects it to the full form). */
function watchUrl(video) {
  const key = String(video.id || "").replace(/^a/, "");
  return watchPathFor(key, video && video.title, video && video.slug);
}

function createCard(video, index) {
  const card = document.createElement("article");
  card.className = "media-card masonry-card";

  const poster = document.createElement("div");
  poster.className = "poster poster--masonry";
  poster.style.setProperty("--tone", tone(index));
  /* Stable shape from the video's stored orientation, reserved BEFORE the
     image loads and never changed afterwards. */
  poster.style.setProperty("--ar", String(video.ratio || (video.orientation === "vertical" ? 9 / 16 : 16 / 9)));

  const button = document.createElement("a");
  button.className = "poster__btn";
  button.href = watchUrl(video);
  button.setAttribute("aria-label", `Watch ${video.title}`);
  button.innerHTML = [
    '<span class="poster__art" aria-hidden="true"></span>',
    '<span class="poster__shade" aria-hidden="true"></span>',
    isShort(video) ? '<span class="poster__short">Short</span>' : "",
    `<span class="poster__dur">${esc(video.duration || (video.durationSeconds ? formatDuration(video.durationSeconds) : "—"))}</span>`,
    `<span class="poster__play" aria-hidden="true">${svg("play", "icon icon--fill")}</span>`
  ].join("");
  poster.append(button);

  {
    const hasSaved = video.hasThumb === undefined
      ? Boolean(video.thumb)
      : Boolean(video.hasThumb);
    const image = document.createElement("img");
    image.className = "poster__media";
    image.alt = "";
    image.decoding = "async";
    image.loading = "lazy";
    const ratio = Number(video.ratio) || (isShort(video) ? 9 / 16 : 16 / 9);
    image.width = 480;
    image.height = Math.max(1, Math.round(480 / ratio));
    image.src = hasSaved ? cardThumb(video.thumb) : CARD_PLACEHOLDER;
    /* Decoding a picture only fades it in. It must never resize the poster,
       move an already-placed card or rebuild the masonry columns. */
    image.addEventListener("load", () => poster.classList.add("has-media"), { once: true });
    image.addEventListener("error", () => {
      if (image.src.endsWith(CARD_PLACEHOLDER)) { image.remove(); return; }
      image.src = CARD_PLACEHOLDER;
    }, { once: true });
    poster.append(image);

    if (!hasSaved && video.frameUrl && window.FrameFallback) {
      window.FrameFallback.request(
        poster,
        video.frameUrl,
        (still) => {
          if (still) image.src = still;
          poster.classList.add("has-media");
        },
        () => {
          if (!image.src.endsWith(CARD_PLACEHOLDER)) image.src = CARD_PLACEHOLDER;
          poster.classList.add("has-media");
        }
      );
    }
  }

  const body = document.createElement("div");
  body.className = "card__body";
  body.innerHTML = [
    '<div class="card__text">',
    `<h3 class="card__title"><a href="${esc(watchUrl(video))}">${esc(video.title)}</a></h3>`,
    `<p class="card__meta">${esc(video.views || "0")} views</p>`,
    "</div>"
  ].join("");

  card.append(poster, body);
  return card;
}

/* ---- masonry ------------------------------------------------------------ */

const masonryMobile = window.matchMedia("(max-width: 767px)");

function masonryColumnCount() {
  return masonryMobile.matches ? 3 : 2;
}

function masonryGap(grid) {
  const value = parseFloat(getComputedStyle(grid).columnGap);
  return Number.isFinite(value) ? value : 20;
}

function estimatedCardHeight(card, columnWidth) {
  const poster = card.querySelector(".poster");
  const known = parseFloat(poster && poster.style.getPropertyValue("--ar"));
  const ratio = Number.isFinite(known) && known > 0 ? known : 16 / 9;
  return columnWidth / ratio + 66;
}

/* APPEND-ONLY masonry. The old version wiped the grid with
   replaceChildren() on every batch and on every image load, which briefly
   collapsed the document height and snapped scrollY back to the top. */
function ensureMasonryColumns(grid) {
  const cols = masonryColumnCount();
  if (grid._masonryColumns && grid._masonryColumns.length === cols) return grid._masonryColumns;

  /* Only on first paint or a phone/desktop breakpoint change. Hold the old
     height while rebuilding so the page cannot shrink mid-scroll. */
  const height = grid.getBoundingClientRect().height;
  if (height > 0) grid.style.minHeight = `${height}px`;
  const existing = (grid._masonryCards || []).slice();
  grid.replaceChildren();

  const columns = [];
  for (let i = 0; i < cols; i += 1) {
    const column = document.createElement("div");
    column.className = "masonry__col";
    grid.append(column);
    columns.push(column);
  }
  grid._masonryColumns = columns;
  grid._columnHeights = new Array(cols).fill(0);
  grid.dataset.masonryCols = String(cols);
  if (existing.length) placeMasonryCards(grid, existing);
  window.requestAnimationFrame(() => { grid.style.minHeight = ""; });
  return columns;
}

/* Estimated heights: no offsetHeight reads per card, and existing cards are
   never detached or moved while the visitor scrolls. */
function placeMasonryCards(grid, cards) {
  const columns = ensureMasonryColumns(grid);
  const heights = grid._columnHeights;
  const gap = masonryGap(grid);
  const width = grid.clientWidth;
  const columnWidth = width ? Math.max(80, (width - gap * (columns.length - 1)) / columns.length) : 460;
  cards.forEach((card) => {
    let target = 0;
    for (let i = 1; i < columns.length; i += 1) {
      if (heights[i] < heights[target]) target = i;
    }
    columns[target].append(card);
    heights[target] += estimatedCardHeight(card, columnWidth) + gap;
  });
}

let masonryTimer = 0;

function scheduleMasonryReflow() {
  window.clearTimeout(masonryTimer);
  masonryTimer = window.setTimeout(() => {
    const grid = $("#related-grid");
    if (!grid || !grid._masonryCards || !grid._masonryCards.length) return;
    const cols = masonryColumnCount();
    if (grid._masonryColumns && grid._masonryColumns.length === cols) return;
    ensureMasonryColumns(grid);
  }, 120);
}

window.addEventListener("resize", scheduleMasonryReflow, { passive: true });

/* ---- the list itself ---------------------------------------------------- */

const SEEN_KEY = "bootymansion:watch-session-seen";
const sessionSeen = (() => {
  try { return new Set(JSON.parse(sessionStorage.getItem(SEEN_KEY) || "[]")); }
  catch (_) { return new Set(); }
})();

function rememberSeen(id) {
  if (!id) return;
  sessionSeen.add(String(id));
  try { sessionStorage.setItem(SEEN_KEY, JSON.stringify([...sessionSeen])); }
  catch (_) { /* Session storage can be unavailable in private browsing. */ }
}

let relatedItems = [];
let relatedShown = 0;
let fallbackCursor = 0;
const shownOnThisPage = new Set();

function newestOtherVideos() {
  /* VIDEOS is already newest-first from the server. No date is needed. */
  return VIDEOS.filter((video) => video.id !== (current && current.id));
}

function nextEndlessChunk() {
  const newest = newestOtherVideos();
  const unseen = newest.filter((video) => !sessionSeen.has(video.id) && !shownOnThisPage.has(video.id));
  if (unseen.length) return unseen.slice(0, RELATED_PAGE);

  /* Nothing unseen remains in this browser session. Keep the page alive by
     looping through the newest other videos, never including the current one. */
  if (!newest.length) return [];
  const chunk = [];
  for (let i = 0; i < RELATED_PAGE; i += 1) {
    chunk.push(newest[(fallbackCursor + i) % newest.length]);
  }
  fallbackCursor = (fallbackCursor + chunk.length) % newest.length;
  return chunk;
}

/* One batch per animation frame: no duplicate or overlapping loads. */
let relatedScheduled = false;

function relatedSentinelNear() {
  const sentinel = $("#related-sentinel");
  if (!sentinel) return false;
  return sentinel.getBoundingClientRect().top <= window.innerHeight + RELATED_LOAD_AHEAD_PX;
}

function scheduleRelatedChunk() {
  if (relatedScheduled) return;
  relatedScheduled = true;
  window.requestAnimationFrame(() => {
    relatedScheduled = false;
    renderRelatedChunk();
  });
}

function renderRelatedChunk() {
  const grid = $("#related-grid");
  if (!grid) return;

  let chunk = relatedItems.slice(relatedShown, relatedShown + RELATED_PAGE);
  if (!chunk.length) chunk = nextEndlessChunk();
  if (!chunk.length) {
    /* THE END OF WHAT THIS PAGE HAS. The first page is 60 rows; the rest of
       the catalogue is asked for only now — when the visitor has actually
       reached the end of the list — instead of downloading it on every watch
       page. `requestRest` is idempotent and a no-op once it has run. */
    requestRest();
    return;
  }

  const cards = grid._masonryCards || (grid._masonryCards = []);
  const additions = [];
  chunk.forEach((video, index) => {
    const card = createCard(video, cards.length + index);
    cards.push(card);
    additions.push(card);
    shownOnThisPage.add(video.id);
    rememberSeen(video.id);
  });

  relatedShown += chunk.length;
  /* Only the new cards are appended; no existing card is touched. */
  placeMasonryCards(grid, additions);

  /* Keep feeding until the sentinel is outside the 800px look-ahead, so a
     short batch can never leave the list stalled with the sentinel on screen. */
  if (relatedSentinelNear()) scheduleRelatedChunk();
}

let restRequested = false;
function requestRest() {
  if (restRequested || !window.Catalogue || typeof window.Catalogue.load !== "function") return;
  restRequested = true;
  window.Catalogue.load()
    .then((all) => {
      const before = VIDEOS.length;
      applyCatalogue(all);
      if (VIDEOS.length <= before || !current) return;
      /* Everything already on screen stays where it is; the new rows are what
         the next chunk is chosen from. */
      relatedItems = relatedVideos(current).filter((video) => !shownOnThisPage.has(video.id));
      renderRelatedChunk();
    })
    .catch(() => { /* the cards already on screen are enough */ });
}

function setupInfiniteScroll() {
  const sentinel = $("#related-sentinel");
  if (!sentinel) return;

  /* Passive, rAF-throttled scroll check alongside the observer: a fast flick
     can outrun IntersectionObserver on mobile, and the feed must never stop. */
  let checkFrame = 0;
  window.addEventListener("scroll", () => {
    if (checkFrame) return;
    checkFrame = window.requestAnimationFrame(() => {
      checkFrame = 0;
      if (relatedSentinelNear()) scheduleRelatedChunk();
    });
  }, { passive: true });

  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) scheduleRelatedChunk();
      },
      { rootMargin: `${RELATED_LOAD_AHEAD_PX}px 0px` }
    );
    observer.observe(sentinel);
  }
}

/* ---- the native ad slot ------------------------------------------------- */

/* The slot is in the page body between the actions and "More like this", so it
   is already in the right place in the markup. This only tells assets/ads.js
   that it exists; that module decides whether an ad is configured at all. */
function mountAd() {
  try { window.SiteAds?.refresh?.(); } catch (error) { /* an ad must never break the page */ }
}

/* ---- start -------------------------------------------------------------- */

/* True when the server rendered a real video into this document (title filled
   in, or a player mounted) instead of leaving the JS shell's placeholders. */
function servedByServer() {
  const title = $(".watch__title");
  if (!title) return false;
  /* `.trim()` is load-bearing: the shell's own text node carries surrounding
     whitespace, so a whitespace-only title must not count as content. */
  const text = String(title.textContent || "").trim();
  if (!text) return false;
  return text !== "Loading…" && text !== "This video is not available";
}

function renderNotFound() {
  const title = $("#watch-title");
  const caption = $("#watch-caption");
  if (title) title.textContent = "This video is not available";
  if (caption) {
    caption.hidden = false;
    caption.textContent = "It may have been removed from the library.";
  }
  const frame = $("#watch-player");
  if (frame) frame.hidden = true;
  const related = $("#related-section");
  if (related) related.hidden = true;
}

function ensureWatchVisible() {
  const skeleton = $("#watch-skeleton");
  if (skeleton) skeleton.hidden = true;
  const preloader = $("#preloader");
  if (preloader) preloader.classList.add("is-done");
  /* The page's own content is on screen, so the shared loader is told to go —
     it must not wait for every image on a slow connection. */
  try { window.Preloader?.done?.(); } catch (error) { /* an overlay must never break the page */ }
}

/* "More like this" has three states and says which one it is in, instead of
   leaving an empty area. */
function relatedState(state) {
  const skeleton = $("#related-skeleton");
  const error = $("#related-error");
  if (skeleton) skeleton.hidden = state !== "loading";
  if (error) error.hidden = state !== "error";
  if (state === "error") {
    /* Under real cards the message is about MORE videos; on an empty area it
       is about the list itself. Either way there is a way forward. */
    const text = error && error.querySelector(".feed-error__text");
    if (text) {
      text.textContent = serverRelatedCards()
        ? "Couldn't load more videos."
        : "Couldn't load these videos.";
    }
  }
}

function serverRelatedCards() {
  const grid = $("#related-grid");
  return Boolean(grid && grid.children.length);
}

let retryWired = false;
function wireRetry() {
  const openAnyway = $("#open-anyway");
  if (openAnyway) {
    /* The address this page is already at, in its canonical form: a plain
       browser navigation that needs no script at all. */
    const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href") || "";
    openAnyway.href = canonical || `${window.location.origin}${window.location.pathname}`;
  }

  if (retryWired) return;
  retryWired = true;
  /* Retry asks the server again and repaints in place. It is never a reload of
     a page that already has its player. */
  $("#retry-watch")?.addEventListener("click", () => {
    window.Catalogue?.clear();
    relatedState("loading");
    startLoading(true);
  });
  $("#retry-related")?.addEventListener("click", () => {
    window.Catalogue?.clear();
    relatedState("loading");
    startLoading(true);
  });
}

/* The video's own player and title, from the row the SERVER already sent. No
   request, no waiting: on the reported bad connection this is the difference
   between a playable page and a loader over an empty one. */
let playerRendered = false;
function renderVideoNow() {
  if (!current) return;
  if (playerRendered) return;
  playerRendered = true;
  rememberSeen(current.id);
  renderPlayer(current);
  renderInfo(current);
  setupActions();
  syncSaveButton(savedSet().has(current.id));
}

let relatedWired = false;
function renderRelatedFromCatalogue() {
  if (!current) return;
  const grid = $("#related-grid");
  if (grid) {
    /* The server's cards are replaced by the ranked list only now, once there
       is one. Before this, they are real cards with real links and are left
       exactly as they arrived. */
    grid.replaceChildren();
    grid._masonryCards = [];
    grid._masonryColumns = null;
    delete grid._columnHeights;
  }
  relatedItems = relatedVideos(current).slice(0, RELATED_PAGE);
  relatedShown = 0;
  shownOnThisPage.clear();
  renderRelatedChunk();
  if (!relatedWired) {
    relatedWired = true;
    setupInfiniteScroll();
  }
  relatedState("done");
}

/* Everything that can wait, waits here — after the page is on screen. */
async function startLoading(isRetry) {
  /* Every attempt starts from "not failed": a retry that works must clear the
     message the previous attempt left. */
  loadError = false;
  if (isRetry) {
    playerRendered = false;
    relatedWired = false;
    relatedShown = 0;
    shownOnThisPage.clear();
    relatedItems = [];
  }

  if (!window.Catalogue) {
    loadError = true;
    if (!serverRelatedCards()) relatedState("error");
    if (!servedByServer()) { showWatchError(); renderNotFound(); }
    return;
  }

  /* Settings are decorative and never gate anything. */
  window.Catalogue.settings().then(applySettings).catch(() => {});

  /* THE FIRST PAGE IS ALL THIS PAGE NEEDS TO BE COMPLETE: 60 rows, one cached
     request, no D1 read of its own. */
  let firstOk = false;
  try {
    const first = await window.Catalogue.first();
    applyCatalogue(first);
    firstOk = true;
  } catch (error) {
    loadError = true;
    console.warn("Video catalogue unavailable after retries.", error);
  }

  if (firstOk) {
    const found = findCurrent();
    if (found) current = current ? mergeDetail(current, found) : found;
  }
  /* One detail request, only when this document did not carry a source. */
  if (!current || !current.hasSource) {
    try { await resolveDetail(); } catch (error) { /* the player reports its own reason */ }
  }

  if (current) {
    renderVideoNow();
    applyHead(current);
  } else if (servedByServer()) {
    /* THE SERVER SAID THIS VIDEO IS PLAYABLE; WE DID NOT.
       `current` is found by matching the address against the catalogue, whose
       ids are numeric; a bot video's address is tg-<hex>. Leaving the server's
       own title, player and cards alone is the whole point. */
  } else {
    /* A page with no video in it is a 404, not a slow connection. */
    renderNotFound();
    if (loadError) showWatchError();
  }

  if (current && VIDEOS.length) renderRelatedFromCatalogue();
  else if (loadError) {
    /* The list could not be had, so even a page whose server cards are on
       screen cannot extend them: say so, under the cards that are there. */
    relatedState("error");
  } else if (serverRelatedCards()) relatedState("done");
  else relatedState("loading");

  /* THE REST OF THE CATALOGUE IS NOT FETCHED HERE. "More like this" is built
     from the first page (60 rows = several batches of cards); the remainder is
     asked for by `requestRest` only when the visitor scrolls to the end of
     them. A watch page no longer downloads a whole catalogue to show eight
     related videos. */
  if (current) hideWatchError();
}

function showWatchError() {
  const panel = $("#watch-error");
  if (panel) panel.hidden = false;
}

function hideWatchError() {
  const panel = $("#watch-error");
  if (panel) panel.hidden = true;
}

/* ---- start -------------------------------------------------------------- */

ensureWatchVisible();
wireRetry();
infoServedByServer = servedByServer();
applyHead(current);

/* NO VERDICT BEFORE THE DATA.
   A page with no row yet is NOT a missing video: `watch/?v=<id>` (the shell)
   arrives with an empty title and no source by design. Declaring it
   "not available" here hid the player frame, and the player that startLoading
   then built inside that frame was invisible — the page showed a title, a
   spinner's leftovers and no video at all. startLoading makes this decision,
   once the catalogue and the detail request have had their say. */

/* THE PLAYER BELONGS TO THE SERVER UNTIL THIS PAGE HAS ITS OWN ROW.
   ---------------------------------------------------------------------
   The server writes the <video> and its <source> into this document, so it is
   already loading and can already play. Upgrading it here — a few milliseconds
   after parsing, before the browser has chosen a source — is what restarted
   the stream: the upgrade compared an empty `currentSrc` with the real URL,
   decided the source was missing, and re-assigned it. The upgrade now happens
   once the page has its row (see startLoading), exactly as it used to, and the
   player is left alone until then. */
/* (renderNotFound is decided at the end of startLoading, never here.) */

/* The related area says what it is doing from the first frame: the server's
   cards are shown as they are, and a shell gets a skeleton until they arrive. */
if (serverRelatedCards()) relatedState("done");
else relatedState("loading");

mountAd();
startLoading(false);
