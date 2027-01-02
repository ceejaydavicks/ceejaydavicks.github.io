/* ============================================================================
   SEO — one canonical address, one readable URL shape, one place that builds
   the tags crawlers read.
   ----------------------------------------------------------------------------
   Everything here is derived from the request, never hardcoded to a host, so
   the same code is correct on https://bootymansion.com, on the Pages preview
   host, and under `wrangler pages dev`. `CANONICAL_ORIGIN` is the only place a
   production host is named, and it is used for exactly one thing: knowing which
   OTHER hosts must be redirected to it (www. and the pages.dev preview).
   ========================================================================== */

export const SITE_NAME = "BootyMansion";
export const CANONICAL_ORIGIN = "https://bootymansion.com";
export const OG_LOGO = "/assets/og-logo-v3.png";

/* The home page's own title: "BootyMansion - …" plus a short description of the
   site. 49 characters, so Google shows it whole. The longer description
   belongs in <meta name="description">. */
export const HOME_TITLE = "BootyMansion - Porn Videos, Movies & Shorts (18+)";

/* THE HOME PAGE DESCRIPTION, word for word.
   Set by the owner as the exact public copy, so it is written once here and
   never composed or shortened: the same string is the meta description, the
   og/twitter description, and the WebSite JSON-LD description. 297 characters;
   Google shows roughly the first 155 of them, which is why the opening
   sentence has to stand on its own — nothing is ever prepended.
   Escaping happens at the point of use (escapeAttr / JSON.stringify), so the
   apostrophes and quotes below are stored exactly as published. */
export const HOME_DESCRIPTION =
  "Everyone's watching, and you won't stop at just one. See what's racking up 1M+ views, from sizzling Shorts to full-length Movies, with fresh videos dropping constantly and sorted so you find your favorite in seconds. No signup, no cost, just press play. Warning: one tap is never enough. 18+ only.";

/* The paragraph UNDER the home grid — visible prose, not a meta tag.
   Same six ideas as HOME_DESCRIPTION (Shorts, Movies, categories, no signup,
   free, 18+) said in plain sentences, because a page that repeats its own
   meta description verbatim under the fold is keyword stuffing. It is only
   used when the admin has not written a site description of their own. */
export const HOME_INTRO =
  "BootyMansion keeps Shorts and full-length Movies in one place, sorted into categories so the next one is always a tap away. Everything here is free and needs no signup \u2014 just press play. 18+ only.";

/* Is the admin's site description worth showing as the intro?
   Same defect the category descriptions had: a stored value that is really a
   leftover default, or a single line that just restates the page, reads as
   filler under the grid. Anything too short to say two things is ignored, and
   the home page keeps its own paragraph. */
export function cleanCopy(text) {
  const value = String(text == null ? "" : text)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (value.length < 60) return "";
  if (value.split(/(?<=[.!?])\s+/).filter(Boolean).length < 2) return "";
  return value;
}

/* The names Google may associate with the site (WebSite alternateName).
   "Booty Mansion" is the spaced form people search; the bare domain is the
   other. Neither adds a new page — this is the name of the site itself. */
export const SITE_ALTERNATE_NAMES = ["Booty Mansion", "bootymansion.com"];

/* ---- favicon set ----------------------------------------------------------
   New file names, not the old /favicon-v2-* ones: those were served
   `max-age=31536000, immutable`, so a browser that has them will never ask
   again. A new name is the only way to replace a file under an immutable URL.
   These are served for one day (see _headers and FAVICON_CACHE_CONTROL). */
export const FAVICON_ICO = "/favicon.ico?v=3";
export const FAVICON_48 = "/favicon-48x48.png?v=3";
export const FAVICON_96 = "/favicon-96x96.png?v=3";
export const FAVICON_192 = "/favicon-192x192.png?v=3";
export const APPLE_TOUCH_ICON = "/apple-touch-icon.png?v=3";
export const FAVICON_512 = "/icon-512.png?v=3";
export const WEBMANIFEST = "/site.webmanifest?v=3";

/* One route per public page. The home page is `/`; the three section pages are
   the existing `?view=` addresses (already what every link on the site points
   at); a category page is `/?category=<tag>`. */
export const SECTION_ROUTES = {
  home: { query: "", label: "Home", title: HOME_TITLE, description: HOME_DESCRIPTION },
  shorts: { query: "view=shorts", label: "Shorts", title: "Shorts videos - BootyMansion", description: "Short clips under a minute: the quickest videos in the BootyMansion library, all in one place." },
  movies: { query: "view=movies", label: "Movies", title: "Movies - BootyMansion", description: "Longer videos: the full-length Movies in the BootyMansion library, from one minute to over an hour." },
  library: { query: "view=library", label: "Library", title: "Full video library - BootyMansion", description: "Every video in the BootyMansion library, newest first, in one continuous list." }
};

export function sectionPath(key) {
  const section = SECTION_ROUTES[key];
  return section && section.query ? `/?${section.query}` : "/";
}

/* ---- slug -----------------------------------------------------------------
   An ASCII-only slug of a title, capped at 60 characters. Accents are stripped,
   anything that is not a letter or a digit becomes a dash, and the result never
   starts or ends with one. An empty result (a title in a non-Latin script, or
   only punctuation) yields "" — the URL is then just the id, which is still
   unique and still readable. */
export function slugify(value, max = 60) {
  const text = String(value == null ? "" : value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .toLowerCase();
  const ascii = text
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!ascii) return "";
  if (ascii.length <= max) return ascii;
  /* Cut on a word boundary when there is one near the limit. */
  const cut = ascii.slice(0, max);
  const lastDash = cut.lastIndexOf("-");
  const trimmed = lastDash > max * 0.6 ? cut.slice(0, lastDash) : cut;
  return trimmed.replace(/-+$/g, "");
}

/* THE TWO ID FORMS A WATCH ADDRESS MAY CARRY.
   ----------------------------------------------------------------------------
   - A site video is a number: 61, 489.
   - A video that came from the Telegram bot keeps the bot's own id:
     `tg-` followed by twelve lowercase hex characters (the Worker builds it as
     `tg-${shortHash(fileUniqueId)}` — six random bytes, zero-padded).

   THIS USED TO BE `.replace(/[^0-9]/g, "")` FOR BOTH, WHICH IS DATA LOSS, NOT
   NORMALISATION. `tg-98882ffa340f` became `98882`: a perfectly well-formed
   address that resolves to a DIFFERENT video. The bot's video therefore had no
   reachable page at all — /watch/tg-98882ffa340f answered "This video is not
   available" — and its related list, the sitemap entry and the shared link all
   pointed at somebody else's video. Nothing was broken loudly, which is why it
   survived.

   Both forms are now preserved through the whole path: canonical URL, slug,
   parse and back-link. The bot id is matched case-insensitively and emitted
   lowercase, so one video has exactly one address. */
const SLUG_ID = /^(?:\d{1,20}|tg-[0-9a-f]{12})$/i;

/** The id exactly as it must appear in an address, or "" if there is none. */
export function watchIdOf(value) {
  /* The catalogue renders a numeric id as "a61"; the address is "61". Dropping
     the prefix here (and nowhere else) keeps the browser and the server
     producing byte-identical addresses for the same row. */
  const raw = String(value == null ? "" : value).trim().toLowerCase().replace(/^a(?=\d)/, "");
  return SLUG_ID.test(raw) ? raw : "";
}

/* `/watch/61-legs-up-dick-in`, `/watch/tg-98882ffa340f-sending-love`.
   Id first, then the slug. */
export function watchPath(id, title) {
  const clean = watchIdOf(id);
  if (!clean) return "/";
  const slug = slugify(title);
  return slug ? `/watch/${clean}-${slug}` : `/watch/${clean}`;
}

export function watchUrl(origin, id, title) {
  return `${origin}${watchPath(id, title)}`;
}

/* Reads the id out of any of the accepted watch addresses:
     /watch/61-legs-up-dick-in   (current)
     /watch/61                   (title-less)
     /watch/tg-98882ffa340f-sending-love   (a bot video, same shapes)
     /watch/?v=61  /watch?v=61   (the address the site used before)
     /watch/61?any=thing
   Returns { id, canonical:true|false } or null when the path is not a video.
   `legacy` marks the two address shapes that are redirected permanently: the
   `?v=` query on its own, and a watch path carrying an id that is not the one
   in the query. The caller decides — this function only reads. */
export function watchTarget(pathname, searchParams) {
  const path = String(pathname || "");
  /* The id is greedy-but-bounded so a bot id keeps its `tg-<hex>` and the slug
     that follows is still separable: /watch/tg-98882ffa340f-sending-love splits
     into `tg-98882ffa340f` and `sending-love`. A numeric id behaves as before. */
  const match = /^\/watch\/(tg-[0-9a-f]{12}|\d{1,20})(?:-([a-z0-9-]*))?\/?$/i.exec(path);
  if (match) {
    const id = watchIdOf(match[1]);
    const slug = String(match[2] || "").toLowerCase();
    const queryId = watchIdOf((searchParams && searchParams.get("v")) || "");
    /* The path names the video. Any other query — an old `?v=` from a shared
       link, an old tracking parameter — is stripped by the caller's redirect
       to the same page without it, so the address a visitor ends up on is
       always the one address of that video. */
    const canonical = !queryId || queryId === id;
    return { id, slug, canonical, legacy: false, hasQuery: Boolean(queryId) };
  }
  const legacyId = watchIdOf((searchParams && searchParams.get("v")) || "");
  if (legacyId) return { id: legacyId, slug: "", canonical: false, legacy: true };
  return null;
}

/* ---- page metadata --------------------------------------------------------
   Every public page gets exactly one shape: a unique <title> (< 60 chars), a
   description (< 155 chars), the canonical URL, the social tags and — when the
   page has one — its structured data. Nothing here ever emits a date. */

/* The canonical address of a page. A shared link can carry anything: a
   tracking parameter, a sort order, a page number, an old `?v=` id. Only the
   parameters a page is ABOUT survive; everything else is dropped, and the
   surviving ones are written in one fixed order so the same page always has
   the same canonical string. */
export function cleanUrl(origin, pathname, params, keep = []) {
  const url = new URL(String(pathname || "/"), origin);
  url.search = "";
  for (const name of keep) {
    const value = params && typeof params.get === "function" ? params.get(name) : null;
    if (value != null && String(value).trim() !== "") url.searchParams.set(name, String(value));
  }
  /* No trailing slash except for the one directory that needs it. */
  if (url.pathname.length > 1 && url.pathname.endsWith("/") && url.pathname !== "/watch/") {
    url.pathname = url.pathname.replace(/\/+$/, "");
  }
  return url.toString();
}

export function clampText(value, max) {
  const text = String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, "")}…`;
}

export function escapeAttr(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* JSON inside a <script> must not be able to close the tag. */
export function jsonLdScript(data) {
  const json = JSON.stringify(data).replace(/</g, "\\u003c").replace(/-->/g, "--\\>");
  return `<script type="application/ld+json">${json}</script>`;
}

function websiteJsonLd(origin) {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: SITE_NAME,
    alternateName: [...SITE_ALTERNATE_NAMES],
    url: `${origin}/`,
    description: HOME_DESCRIPTION
  };
}

function breadcrumbJsonLd(origin, trail) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: trail.map((step, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: step.name,
      item: `${origin}${step.path}`
    }))
  };
}

/* A category page's trail: Home → Category. A watch page: Home → Section (or
   the video's category) → the video. A step with no `path` is the page itself. */
export function homeBreadcrumb() {
  return [{ name: "Home", path: "/" }];
}

export function sectionBreadcrumb(key, categoryName) {
  const section = SECTION_ROUTES[key];
  if (categoryName) {
    return [
      { name: "Home", path: "/" },
      { name: categoryName, path: `/?category=${encodeURIComponent(categoryName)}` }
    ];
  }
  if (!section || key === "home") return homeBreadcrumb();
  return [{ name: "Home", path: "/" }, { name: section.label, path: sectionPath(key) }];
}

/* ---- the tag block -------------------------------------------------------- */

const MANAGED_META = /<meta\s+name="(?:description|robots|twitter:card|twitter:title|twitter:description|twitter:image)"[^>]*>\s*/gi;
const MANAGED_OG = /<meta\s+property="og:(?:title|description|image|image:width|image:height|image:type|url|type|site_name)"[^>]*>\s*/gi;
const MANAGED_LINKS = /<link\s+rel="canonical"[^>]*>\s*/gi;
/* A static shell may still carry an older icon set (the /favicon-v2-* files are
   cached for a year under those names). They are removed before the set below
   is written, so no page ever offers two different favicons. */
const MANAGED_ICONS = /<link\s+rel="(?:icon|shortcut icon|apple-touch-icon(?:-precomposed)?|manifest)"[^>]*>\s*/gi;
const MANAGED_JSONLD = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>\s*/gi;

/**
 * Rebuild the head of a page. Idempotent: every managed tag is removed first,
 * so running it twice (middleware + a page Function) is harmless.
 *
 * @param {string} html
 * @param {object} meta
 * @param {string} meta.title
 * @param {string} meta.description
 * @param {string} meta.canonical       absolute URL
 * @param {string} meta.ogImage         absolute URL
 * @param {boolean} [meta.noindex]
 * @param {object[]} [meta.jsonLd]      structured-data objects
 */
export function injectHead(html, meta) {
  const e = escapeAttr;
  const cut = html.indexOf("</head>");
  let head = cut >= 0 ? html.slice(0, cut) : html;
  const rest = cut >= 0 ? html.slice(cut) : "";

  /* A page whose <title> is set here is the page's only <title>. The static
     file may carry a placeholder; it is replaced, never duplicated. */
  head = head
    .replace(/<title>[\s\S]*?<\/title>\s*/i, "")
    .replace(MANAGED_META, "")
    .replace(MANAGED_OG, "")
    .replace(MANAGED_LINKS, "")
    .replace(MANAGED_ICONS, "")
    .replace(MANAGED_JSONLD, "")
    /* No date may be recoverable from hidden data either. */
    .replace(
      /<meta\s+(?:property|name)="(?:article:(?:published|modified)_time|og:updated_time|video:release_date|date|dc\.date|lastmod)"[^>]*>\s*/gi,
      ""
    );

  /* Mark the document as server-rendered. A page script that used to rewrite
     the title and description at runtime checks this and leaves them alone:
     the head below is the page's one and only head. */
  if (!/\sdata-seo="1"/.test(head)) {
    head = head.replace(/<html\b/i, '<html data-seo="1"');
  }

  const tags = [`<title>${e(meta.title)}</title>`];
  if (meta.description) {
    tags.push(`<meta name="description" content="${e(meta.description)}">`);
  }
  tags.push(
    `<meta name="robots" content="${meta.noindex ? "noindex, nofollow" : "index, follow"}">`
  );

  const ogImage = meta.ogImage || "";
  tags.push(`<meta property="og:type" content="${meta.ogType || "website"}">`);
  tags.push(`<meta property="og:site_name" content="${e(SITE_NAME)}">`);
  tags.push(`<meta property="og:title" content="${e(meta.title)}">`);
  if (meta.description) tags.push(`<meta property="og:description" content="${e(meta.description)}">`);
  tags.push(`<meta property="og:url" content="${e(meta.canonical)}">`);
  if (ogImage) tags.push(`<meta property="og:image" content="${e(ogImage)}">`);
  if (meta.imageWidth && meta.imageHeight) {
    tags.push(`<meta property="og:image:width" content="${meta.imageWidth}">`);
    tags.push(`<meta property="og:image:height" content="${meta.imageHeight}">`);
  }
  if (meta.imageType) tags.push(`<meta property="og:image:type" content="${e(meta.imageType)}">`);

  tags.push(`<meta name="twitter:card" content="summary_large_image">`);
  tags.push(`<meta name="twitter:title" content="${e(meta.title)}">`);
  if (meta.description) tags.push(`<meta name="twitter:description" content="${e(meta.description)}">`);
  if (ogImage) tags.push(`<meta name="twitter:image" content="${e(ogImage)}">`);

  tags.push(`<link rel="canonical" href="${e(meta.canonical)}">`);

  /* The favicon set, written here so every public page gets exactly the same
     one from one place. The 48px .ico and the 48px PNG are the pair browsers
     choose between; the apple-touch-icon is the home-screen tile; the manifest
     carries the larger sizes. */
  tags.push(
    `<link rel="icon" href="${FAVICON_ICO}" sizes="48x48">`,
    `<link rel="icon" type="image/png" sizes="48x48" href="${FAVICON_48}">`,
    `<link rel="icon" type="image/png" sizes="96x96" href="${FAVICON_96}">`,
    `<link rel="icon" type="image/png" sizes="192x192" href="${FAVICON_192}">`,
    `<link rel="apple-touch-icon" sizes="180x180" href="${APPLE_TOUCH_ICON}">`,
    `<link rel="manifest" href="${WEBMANIFEST}">`
  );

  for (const data of meta.jsonLd || []) tags.push(jsonLdScript(data));

  head = head.replace(/\s+$/, "");
  return `${head}\n  ${tags.join("\n  ")}\n${rest}`;
}

/* ---- the favicon set, for a document that did not come from injectHead -----
   Every page built by a Function goes through injectHead, which writes the
   icons itself. Two kinds of document never do: the static files (404.html and
   the shells) and anything served straight from the asset binding. This adds
   the same set to those, and does nothing at all to a page that already has it
   — so it is safe to run on every HTML response.

   An old /favicon-v2-* link is REMOVED rather than left beside the new one:
   those files are cached for a year under their own names, so a browser that
   has them keeps showing the old logo for as long as the link is there. */
export function ensureFaviconLinks(html) {
  const doc = String(html || "");
  if (!doc) return doc;

  const set = [
    `<link rel="icon" href="${FAVICON_ICO}" sizes="48x48">`,
    `<link rel="icon" type="image/png" sizes="48x48" href="${FAVICON_48}">`,
    `<link rel="icon" type="image/png" sizes="96x96" href="${FAVICON_96}">`,
    `<link rel="icon" type="image/png" sizes="192x192" href="${FAVICON_192}">`,
    `<link rel="apple-touch-icon" sizes="180x180" href="${APPLE_TOUCH_ICON}">`,
    `<link rel="manifest" href="${WEBMANIFEST}">`
  ].join("\n  ");

  /* Already complete? Then leave the bytes alone (the ETag must not churn). */
  if (doc.includes(`href="${FAVICON_48}"`) && doc.includes(`href="${WEBMANIFEST}"`)) {
    return doc;
  }

  const stripped = doc.replace(
    /\s*<link\s+rel="(?:icon|shortcut icon|apple-touch-icon(?:-precomposed)?|manifest)"[^>]*>/gi,
    ""
  );

  return /<\/head>/i.test(stripped)
    ? stripped.replace(/<\/head>/i, `  ${set}\n</head>`)
    : stripped.replace(/<head\b[^>]*>/i, (head) => `${head}\n  ${set}`);
}

export { websiteJsonLd, breadcrumbJsonLd };
