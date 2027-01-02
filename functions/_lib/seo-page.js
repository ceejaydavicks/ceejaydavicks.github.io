/* ============================================================================
   PUBLIC PAGES — server-rendered content, readable URLs, one canonical address.
   ----------------------------------------------------------------------------
   Every public page is a static HTML file. This Function fills that file in
   before it reaches the browser, so the page is complete with JavaScript off:

     - the first 24 video cards, as real markup (real <a href>, <img> with
       width/height/alt, the title as text);
     - one <h1> per page and a sensible heading order;
     - a unique <title>, description, canonical, social tags and JSON-LD;
     - on a watch page, the video's own title, caption and breadcrumb.

   It also owns the URL shapes:
     /watch/61-legs-up-dick-in   the readable form (canonical)
     /watch/61  /watch/61?x=1    → 301 to the readable form
     /watch/?v=61 (the old URL)  → 301 to the readable form
     ?sort=… ?filter=… ?q=…      → rendered, but noindex

   Nothing here serves a different body to a crawler: the same HTML goes to
   everyone. The age gate stays a visual overlay on top of it.
   ========================================================================== */

import {
  breadcrumbJsonLd,
  clampText,
  cleanCopy,
  cleanUrl,
  escapeAttr,
  HOME_DESCRIPTION,
  HOME_INTRO,
  injectHead,
  SECTION_ROUTES,
  sectionBreadcrumb,
  sectionPath,
  SITE_NAME,
  watchPath,
  websiteJsonLd
} from "./seo.js";
import {
  catalogueCategories,
  categoriesOf,
  isShortSeconds,
  readCatalogue,
  snapshotDescriptions,
  rowsForCategory,
  rowsForSection,
  SEO_CARD_LIMIT,
  seoGrid,
  seoIntro
} from "./seo-data.js";
import { absoluteImageUrl, watchMeta } from "./watch-meta.js";

/* Does this row carry something the <video> element can be pointed at?
   Mirrors hasPlayableSource() in assets/watch-url.js — the server and the
   browser must agree on "this video is playable" or the page and its script
   will disagree about whether to render a player at all. */
function hasPlayableSource(row) {
  if (!row) return false;
  return Boolean(String(row.video_url || "").trim() || String(row.embed_url || "").trim());
}

const PLACEHOLDER = "/assets/embed-placeholder.webp";

/* How many server-rendered cards a list page needs. The crawler sees these;
   the browser replaces the grid with its own paged render, so this is a
   budget, not a limit on what the page can show. */
const LIVE_CARDS = 24;

/* The intro paragraph the visitor reads at the bottom of the page. The admin's
   own text always wins; when it is missing the section uses one short, honest
   sentence so the page is never bare. */
function defaultIntro(section, category) {
  if (category) return `${category} videos on ${SITE_NAME}, newest first.`;
  if (section === "shorts") return `Short clips on ${SITE_NAME}, newest first.`;
  if (section === "movies") return `Full-length videos on ${SITE_NAME}, newest first.`;
  if (section === "library") return `Every video on ${SITE_NAME}, newest first.`;
  return "";
}

/* ---- small HTML helpers -------------------------------------------------- */

function setAttribute(html, selector, attribute, value) {
  const pattern = selectorToRegExp(selector);
  return html.replace(pattern, (tag) => {
    const cleaned = tag.replace(
      new RegExp(`\\s${attribute}\\s*=\\s*("[^"]*"|'[^']*')`, "i"),
      ""
    );
    return cleaned.replace(/>$/, ` ${attribute}="${escapeAttr(value)}">`);
  });
}

function selectorToRegExp(selector) {
  const id = String(selector || "").replace(/^#/, "");
  return new RegExp(`<([a-z0-9-]+)([^>]*\\sid="${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*)>`, "i");
}

/* The server owns these headings: it always writes its own text into them
   (the shell ships a placeholder like "Discover", and a category page has to
   rename it). */
function setText(html, selector, text) {
  const id = String(selector || "").replace(/^#/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(<([a-z0-9-]+)\\b[^>]*?\\sid="${id}"[^>]*>)([\\s\\S]*?)(</\\2>)`,
    "i"
  );
  return html.replace(pattern, (whole, open, tag, inner, close) => `${open}${text}${close}`);
}

/* Replace the contents of an empty element, whatever order its attributes are
   in (id before class or after). A non-empty element is left alone: the client
   already put something there. */
/* The database id of the video this page is about, on the element the page's
   own script looks for. A bot video's ADDRESS carries the bot's id
   (tg-<hex>), while its row in /api/videos/<id> is keyed numerically (489) -
   and the public API deliberately does not expose source_id. Writing the
   number here is how the script knows which detail to ask for, with no extra
   request and no API change. */
function markPlayerId(html, id) {
  const numeric = String(id == null ? "" : id).replace(/[^0-9]/g, "");
  if (!numeric) return html;
  return String(html).replace(
    /(<div[^>]*id="watch-player"[^>]*)(>)/,
    `$1 data-video-id="${numeric}"$2`
  );
}

/* THE PLAYER'S SOURCE, WRITTEN INTO THE PAGE THE SERVER IS ALREADY SENDING.
   ---------------------------------------------------------------------------
   This server has the video's row in hand when it renders the watch page — it
   read it to write the title, the caption and the canonical tag. The page's
   script, on the other hand, only ever sees the LEAN rows the list endpoint
   sends, which carry no playable URL, so it had to make a second request for
   the detail just to learn what to play.

   That second request is what the two paths disagreed about, and it is also a
   read per page view. Handing the source over here instead means:

     - a card tap and a cold load start from exactly the same data, because
       both are the same server response;
     - the player can play immediately, before any script fetches anything;
     - the detail request happens only when this element is missing (a page
       served from another path) or when the first source fails.

   Only the source URL and the embed fields are exposed — the same values the
   public detail endpoint already returns — so nothing new is published. The
   values are written as JSON in a <script type="application/json"> block, which
   cannot execute, and every "<" is escaped so a caption can never close it. */
function playerSourceJson(row) {
  if (!row) return "";
  const payload = {
    video_url: String(row.video_url || ""),
    embed_url: String(row.embed_url || ""),
    embed_type: String(row.embed_type || ""),
    embed_post: String(row.embed_post || ""),
    /* The widget/iframe extras as JSON text. The frame is rebuilt from these
       stored values alone; the pasted markup is long gone. */
    embed_data: String(row.embed_data || "")
  };
  if (!payload.video_url && !payload.embed_url) return "";
  const json = JSON.stringify(payload).replace(/</g, "\\u003c");
  return `<script type="application/json" id="watch-source">${json}</script>`;
}

/* THE PLAYER ITSELF, IN THE SERVER'S OWN HTML.
   ---------------------------------------------------------------------------
   The player used to be built ONLY by assets/watch.js. That made playback
   depend on a JavaScript module that is fetched by the browser as a module
   graph: watch.js imports from ./watch-url.js, and a module that fails to LINK
   executes nothing at all. A newer watch.js served beside an older cached
   watch-url.js is enough to do it (their URLs carry no version, so a stale copy
   survives a deploy), and the result is not "the video does not play" — it is a
   page where no script ran, frozen on its skeleton.

   So the server writes the <video> itself. The bytes stream even if every
   script on the page fails. watch.js still runs and still upgrades this element
   (poster, ad-free source fallbacks, its own error handling, its own controls
   overlay) by ADOPTING it rather than replacing it, so an in-flight request is
   never thrown away. It is no longer REQUIRED for a video to play.

   `controls` is deliberately present here: without a script there is no play
   button and no other way to start the clip, and native controls are the only
   honest fallback. watch.js leaves them on and adds its own overlay button.

   Returns { html, rendered } so the caller knows whether the skeleton may be
   hidden — the two decisions must never disagree. */
/* The 480px poster the cards use, or "" when there is no real picture. A
   placeholder is deliberately not used as a player poster: it would hide the
   video's own first frame behind the site logo. */
function posterFor(row) {
  const raw = String((row && row.thumbnail_url) || "").trim();
  if (!raw || raw.endsWith("/embed-placeholder.webp")) return "";
  if (!/^https?:\/\//i.test(raw) && !raw.startsWith("/")) return "";
  return raw.includes("?") ? `${raw}&w=480` : `${raw}?w=480`;
}

function fillPlayerVideo(html, row) {
  const empty = { html, rendered: false };
  if (!hasPlayableSource(row)) return empty;
  const raw = String(row.video_url || "").trim();
  /* An embed-only row is played by the iframe branch in watch.js; a <video>
     with no src would only add a second, broken thing to the page. */
  if (!raw) return empty;

  const slot = /(<div[^>]*id="watch-player"[^>]*>)([\s\S]*?)(<\/div>)/;
  const match = slot.exec(String(html));
  if (!match || match[2].trim()) return empty;

  const url = escapeAttr(raw);
  const label = escapeAttr(`${row.title || "Video"} video`);
  /* The poster is the same 480px variant the cards already ask for, so the
     first frame is on screen the moment the HTML parses instead of a black
     rectangle that waits for metadata. `preload="metadata"` keeps the browser
     from fetching the file itself until a tap. */
  const poster = posterFor(row);
  const posterAttr = poster ? ` poster="${escapeAttr(poster)}"` : "";
  const video = `<video controls playsinline preload="metadata"${posterAttr} aria-label="${label}"><source src="${url}" type="video/mp4"/></video>`;
  return {
    html: String(html).replace(slot, (whole, open, inner, close) => `${open}${video}${close}`),
    rendered: true
  };
}

function fillPlayerSource(html, row) {
  const json = playerSourceJson(row);
  if (!json) return html;
  return String(html).replace(/(<\/body>)/i, `${json}$1`);
}

function fillById(html, id, markup) {
  if (!markup) return html;
  const safe = String(id || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(<([a-z0-9-]+)\\b[^>]*?\\sid="${safe}"[^>]*?>)([\\s\\S]*?)(</\\2>)`,
    "i"
  );
  return html.replace(pattern, (whole, open, tag, inner, close) =>
    inner.trim() ? whole : `${open}${markup}${close}`
  );
}

function showById(html, id) {
  const safe = String(id || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return html.replace(
    new RegExp(`(<[a-z0-9-]+\\b[^>]*\\sid="${safe}"[^>]*?)\\s+hidden(?=[\\s>])`, "gi"),
    "$1"
  );
}

function injectBeforeClose(html, tag, markup) {
  if (!markup) return html;
  const close = `</${tag}>`;
  const at = html.lastIndexOf(close);
  if (at < 0) return html;
  return `${html.slice(0, at)}${markup}\n${html.slice(at)}`;
}

/* Hide an element (an attribute the shell's own script also uses). */
function hideById(html, id) {
  const safe = String(id || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return html.replace(
    new RegExp(`(<[a-z0-9-]+\\b[^>]*?\\sid="${safe}")(?=[\\s>])`, "i"),
    '$1 hidden'
  );
}

/* The same rows the cards were built from, as JSON. A page whose feed request
   fails still has these, so the browser can draw the landing view itself
   instead of a skeleton. Only the fields a card needs; no dates, ever. The
   JSON is escaped so a title can never close the <script>. */
export function cardsJson(rows) {
  const list = (rows || []).map((row) => ({
    id: String(row.id == null ? "" : row.id),
    title: String(row.title || ""),
    thumbnail_url: String(row.thumbnail_url || ""),
    duration: String(row.duration || ""),
    duration_seconds: Number(row.duration_seconds) || 0,
    orientation: row.orientation === "vertical" ? "vertical" : "horizontal",
    views: String(row.views == null ? "" : row.views),
    tag: String(row.tag || ""),
    tags: String(row.tags || ""),
    creator: String(row.creator || "")
  }));
  if (!list.length) return "";
  return `<script type="application/json" id="seo-cards">${JSON.stringify(list).replace(
    /</g,
    "\\u003c"
  )}</script>`;
}

/* The intro block is the last thing inside <main>: visible text at the bottom
   of the page, still part of the page's own content (a paragraph after the
   footer would be both odd to read and easy for a crawler to discount). */
function injectIntro(html, markup) {
  if (!markup) return html;
  const at = html.lastIndexOf("</main>");
  if (at < 0) return html;
  return `${html.slice(0, at)}${markup}\n  ${html.slice(at)}`;
}

function sectionHeading(section, category) {
  if (category) return category;
  if (section === "shorts") return "Shorts";
  if (section === "movies") return "Movies";
  if (section === "library") return "Full library";
  return "Discover";
}

/* ---- the grid ------------------------------------------------------------ */

function gridFor(html, rows) {
  if (!rows.length) return html;
  return fillById(html, "discover-grid", seoGrid(rows, { columns: 4 }));
}

/* Home: the Discover grid. Shorts / Movies / Library: the catalogue grid with
   its heading. A category: the filtered grid. */
function renderListPage(html, { rows, section, category, columns }) {
  const heading = sectionHeading(section, category);
  const cards = seoGrid(rows, { columns });

  if (section === "home" && !category) {
    let out = fillById(html, "discover-grid", cards);
    out = showById(out, "discover-section");
    return out;
  }

  if (section === "home" && category) {
    /* A category is still the Discover feed, just filtered: the one <h1> names
       the category, and the section is shown with the filtered cards. */
    let out = fillById(html, "discover-grid", cards);
    out = setText(out, "discover-title", escapeHtmlText(heading));
    out = showById(out, "discover-section");
    return out;
  }

  let out = fillById(html, "catalogue-seo-grid", cards);
  out = setText(out, "catalogue-title", escapeHtmlText(heading));
  out = showById(out, "catalogue-section");
  return out;
}

function escapeHtmlText(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/* ---- the watch page ------------------------------------------------------ */

function renderWatch(html, { title, caption, metaLine, breadcrumb }) {
  let out = html;
  out = setText(out, "watch-title", escapeHtmlText(title));
  if (caption) {
    out = setText(out, "watch-caption", escapeHtmlText(caption));
    out = showById(out, "watch-caption");
  }
  if (metaLine) {
    out = setText(out, "watch-meta", metaLine);
  }
  return out;
}

/* ---- the entry point ----------------------------------------------------- */

/* Which addresses are not pages in their own right: a search, a filter, a sort,
   a page number, or a shared link carrying tracking parameters. They render
   normally — a visitor who followed the link gets exactly what they asked for —
   but they are noindex and they point at the clean page.
   `utm_*`, `fbclid`, `gclid`, `ref` and friends are on the list for the same
   reason: two thousand inbound links with two thousand different tails must not
   look like two thousand pages. */
const NOINDEX_PARAMS = [
  "q",
  "query",
  "search",
  "sort",
  "filter",
  "page",
  "p",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "ref"
];

function isSearchNoindex(url) {
  const params = url.searchParams;
  return NOINDEX_PARAMS.some((name) => (params.get(name) || "").trim() !== "");
}

/* The canonical origin of THIS request. Production is https; a local
   `wrangler pages dev` origin is http. Everything is derived from it, so the
   tags are correct on the domain, on the preview host and locally. */
function originOf(url) {
  return url.origin;
}

/* A Telegram / WhatsApp preview needs a real image. The share image wins, then
   the thumbnail, then the site's own 1200x630 logo. */
function socialImage(row, origin) {
  const share = absoluteImageUrl(row && row.share_image_url, origin);
  if (share) return { url: share, width: 1200, height: 630, type: "image/jpeg" };
  const thumb = absoluteImageUrl(row && row.thumbnail_url, origin);
  if (thumb) return { url: thumb, width: 0, height: 0, type: "" };
  return { url: `${origin}/assets/og-logo-v3.png`, width: 1200, height: 630, type: "image/png" };
}

export async function pageMeta(env, url, catalogue = null) {
  const params = url.searchParams;
  const origin = originOf(url);
  const view = String(params.get("view") || "").trim().toLowerCase();
  const section = SECTION_ROUTES[view] ? view : "home";
  const category = String(params.get("category") || "").trim();
  const noindex = isSearchNoindex(url);

  /* Home, Shorts, Movies, Library and category pages share one canonical
     address each; a filtered or sorted view is the same page, so it is
     noindex and points at the unfiltered canonical. */
  let canonical;
  let title;
  let description;
  let jsonLd = [];
  let heading;
  let introText = "";
  let rows = [];
  let categoryName = "";

  if (category) {
    categoryName = category.slice(0, 64);
    canonical = cleanUrl(origin, "/", new URLSearchParams(`category=${categoryName}`), ["category"]);
    heading = categoryName;
    const all = catalogue || (await readCatalogue(env, 600));
    rows = rowsForCategory(all, categoryName);
    /* Titles stay under 60 characters and descriptions under 155, whatever the
       tag is called: a very long category name is shortened for the search
       result, never for the page itself. */
    const shortName = clampText(categoryName, 36);
    title = clampText(`${shortName} videos - ${SITE_NAME}`, 59);
    description = clampText(
      `${categoryName} videos on ${SITE_NAME}: ${rows.length} clip${
        rows.length === 1 ? "" : "s"
      }, newest first, each with a poster, its length and one tap to playback.`,
      154
    );
  } else {
    const route = SECTION_ROUTES[section];
    canonical = cleanUrl(origin, "/", new URLSearchParams(sectionPath(section).split("?")[1] || ""), [
      "view"
    ]);
    title = route.title;
    description = route.description;
    heading = sectionHeading(section, "");
    const all = catalogue || (await readCatalogue(env, 600));
    rows = section === "home" ? all : rowsForSection(all, section);
  }

  /* One snapshot read for both: the site description and every category
     description. These used to be two separate settings reads per page. */
  const storedDescriptions = await snapshotDescriptions(env);
  /* The visible intro under the grid says the same thing as the description
     crawlers read: Shorts, Movies, categories, no signup, free, 18+. It is
     normally the admin's own copy from Settings, but if that copy was never
     written for this site — a leftover default, or a single sentence that
     repeats the <title> — the home page falls back to a calm paragraph on the
     same themes. Nothing is added in front of the published description, and
     nothing here is hidden: it is ordinary, visible text.
     A category's own description always wins: an admin chose it for that page. */
  const adminCopy = cleanCopy(storedDescriptions.siteDescription);
  const siteDescription = adminCopy || HOME_DESCRIPTION;
  const descriptions = category
    ? new Map(
        Object.entries(storedDescriptions.categoryDescriptions || {}).map(([name, text]) => [
          String(name || "").trim().toLowerCase(),
          text
        ])
      )
    : new Map();

  /* The visible intro paragraph: a category's own description, otherwise the
     site description the admin wrote, otherwise one calm sentence. Never an
     empty heading with no text under it. */
  if (category) {
    introText =
      descriptions.get(categoryName.toLowerCase()) ||
      siteDescription ||
      defaultIntro(section, categoryName);
  } else if (section === "home") {
    /* The <meta> description is written for a search result, not as a
       paragraph: five sentences and a warning. Read aloud under the grid it
       would repeat the tags word for word, which is exactly the keyword
       stuffing this page must not do. So the home page's visible intro is a
       short paragraph on the same themes — the admin's copy if they wrote one,
       otherwise HOME_INTRO. */
    introText = adminCopy || HOME_INTRO;
  } else {
    introText = siteDescription || defaultIntro(section, "");
  }

  if (!category && section === "home") {
    description = HOME_DESCRIPTION;
    jsonLd.push(websiteJsonLd(origin));
  } else {
    jsonLd.push(breadcrumbJsonLd(origin, sectionBreadcrumb(section, category ? categoryName : "")));
  }

  return {
    kind: "list",
    origin,
    noindex,
    section,
    category: categoryName,
    canonical,
    title,
    description,
    heading,
    rows: rows.slice(0, SEO_CARD_LIMIT),
    jsonLd,
    intro: introText,
    siteDescription
  };
}

export async function renderListHtml(env, url, html) {
  /* A PAGE OF CARDS, PLUS THE CATEGORY LIST — not the whole catalogue.

     The cards need `LIVE_CARDS` rows. The chips need "what categories exist",
     which now comes from a DISTINCT read kept in the snapshot rather than
     being derived from every row. On a cold edge that is 24 rows + 12 tags
     instead of 423 rows, and on a warm one it is nothing at all. */
  const catalogue = await readCatalogue(env, LIVE_CARDS);
  const meta = await pageMeta(env, url, catalogue);
  const known = await catalogueCategories(env);
  const categories = known.length ? known : categoriesOf(catalogue);

  let out = renderListPage(html, {
    rows: meta.rows,
    section: meta.section,
    category: meta.category,
    columns: 4
  });

  /* Category links stay crawlers-visible even when JavaScript never runs. */
  if (categories.length) {
    const current = String(meta.category || "").toLowerCase();
    const chip = (label) =>
      `<a class="chip${label.toLowerCase() === current ? " is-active" : ""}" href="${
        label === "All" ? "/" : `/?category=${encodeURIComponent(label)}`
      }" data-chip="${escapeAttr(label)}"${
        label.toLowerCase() === current ? ' aria-current="page"' : ""
      } data-seo-chip>${escapeHtmlText(label)}</a>`;

    out = out.replace(
      /<div class="chips" id="chips" role="group" aria-label="Filter videos by category"><\/div>/i,
      `<div class="chips" id="chips" role="group" aria-label="Filter videos by category">${[
        chip("All"),
        ...categories.map(chip)
      ].join("")}</div>`
    );
  }

  /* The intro heading names the page, the text is the admin's own copy. */
  const introHeading = meta.category ? `About ${meta.category}` : `About ${SITE_NAME}`;
  out = injectIntro(out, cardsJson(meta.rows) + seoIntro(meta.intro, introHeading));

  return injectHead(out, {
    title: meta.title,
    description: meta.description,
    canonical: meta.canonical,
    ogImage: `${meta.origin}/assets/og-logo-v3.png`,
    imageWidth: 1200,
    imageHeight: 630,
    imageType: "image/png",
    noindex: meta.noindex,
    jsonLd: meta.jsonLd
  });
}

/* The watch page: readable URL, own title/caption/head, breadcrumb, and the
   same 24-card "More like this" grid the browser fills in later. */
/* Two reasons the page's own script would stop showing the video, both handled
   before the page is sent:
   - the server could not read the row (a database hiccup). The page's script
     still has the catalogue and will render the video, so the server leaves the
     shell alone instead of writing "not available" over a working video.
   - the row exists but is a draft (no playable source), so the page says so —
     in the HTML, for a visitor without JavaScript too. */
export async function renderWatchMissingHtml(env, url, html, target, row) {
  const origin = originOf(url);
  const path = watchPath(target.id, "");
  const meta = await watchMeta(env, origin, target.id);

  if (!row) {
    return injectHead(html, {
      title: `Watch · ${SITE_NAME}`,
      description: HOME_DESCRIPTION,
      canonical: `${origin}${path}`,
      ogImage: `${origin}/assets/og-logo-v3.png`,
      imageWidth: 1200,
      imageHeight: 630,
      imageType: "image/png",
      ogType: "video.other",
      noindex: true
    });
  }

  const title = `${row.title || "Video"} · ${SITE_NAME}`;
  const description = `This video is not available on ${SITE_NAME}.`;
  let out = setText(html, "watch-title", "This video is not available");
  out = setText(out, "watch-caption", "It may have been removed from the library.");
  out = showById(out, "watch-caption");
  out = hideById(out, "watch-player");

  return injectHead(out, {
    title,
    description,
    canonical: `${origin}${path}`,
    ogImage: `${origin}/assets/og-logo-v3.png`,
    imageWidth: 1200,
    imageHeight: 630,
    imageType: "image/png",
    ogType: "video.other",
    noindex: true
  });
}

export async function renderWatchHtml(env, url, html, target, row) {
  const origin = originOf(url);
  const path = watchPath(target.id, row && row.title);
  /* `meta` is built from the row we already have, not from a second primary-key
     read: the watch page used to fetch the same video twice per request. */
  const meta = await watchMeta(env, origin, target.id, row);
  const title = row && row.title ? meta.title : `Watch · ${SITE_NAME}`;
  /* Under 155 characters whatever the caption's length: the full caption is on
     the page, the description is the one line a search result shows. */
  const description = clampText((row && meta.description) || HOME_DESCRIPTION, 154);

  /* The same three lines the page's own script writes, in the same markup, so
     enabling JavaScript never reflows the page. */
  const metaBits = row
    ? [
        row.creator ? `<span>${escapeHtmlText(row.creator)}</span>` : "",
        row.views ? `<span>${escapeHtmlText(row.views)} views</span>` : "",
        row.duration ? `<span>${escapeHtmlText(row.duration)}</span>` : "",
        isShortSeconds(Number(row.duration_seconds) || 0)
          ? '<span class="watch__short">Short</span>'
          : ""
      ].filter(Boolean)
    : [];

  let out = renderWatch(html, {
    title: row ? row.title : "Video",
    caption: row ? row.caption : "",
    metaLine: metaBits.join('<span class="watch__dot" aria-hidden="true">·</span>')
  });
  /* The numeric id, for the script that loads the playable source. */
  if (row) out = markPlayerId(out, row.id);
  /* The playable URL, so the player needs no request to learn it. */
  if (row) out = fillPlayerSource(out, row);
  /* And the player itself, so it plays even if no script runs. */
  if (row) {
    const player = fillPlayerVideo(out, row);
    out = player.html;
    /* The skeleton belongs to the static shell and is normally hidden by
       watch.js. With the player already rendered there is nothing left to wait
       for, so hide it here too: if every script on the page fails, the visitor
       gets the video instead of a skeleton. `[hidden]` is already
       `display:none !important` in the stylesheet, so this needs no CSS and no
       `:has()` support. */
    if (player.rendered) out = hideById(out, "watch-skeleton");
  }

  /* "More like this": newest-first, without the video itself. Served from the
     shared snapshot — 60 rows from D1 on every watch page was a large part of
     the daily rows-read, and it produced the same list for every visitor. */
  const catalogue = await readCatalogue(env, 60);
  const related = catalogue.filter((item) => String(item.id) !== String(target.id)).slice(0, SEO_CARD_LIMIT);
  out = fillById(out, "related-grid", seoGrid(related, { columns: 4 }));

  const image = socialImage(row, origin);

  return injectHead(out, {
    title,
    description,
    canonical: `${origin}${path}`,
    ogImage: image.url,
    imageWidth: image.width,
    imageHeight: image.height,
    imageType: image.type,
    ogType: "video.other",
    jsonLd: [
      breadcrumbJsonLd(origin, [
        { name: "Home", path: "/" },
        { name: (row && row.tag) || "Videos", path: (row && row.tag) ? `/?category=${encodeURIComponent(row.tag)}` : "/?view=library" },
        { name: (row && row.title) || "Video", path }
      ])
    ]
  });
}

export { PLACEHOLDER, isSearchNoindex };
