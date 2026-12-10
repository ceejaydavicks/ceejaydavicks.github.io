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
export const OG_LOGO = "/assets/og-logo-v2.png";

/* The home page's own title: "BootyMansion - …" plus a short description of the
   site, kept under 60 characters. The longer description belongs in
   <meta name="description">. */
export const HOME_TITLE = "BootyMansion - Curated Movies & Shorts";
export const HOME_DESCRIPTION =
  "BootyMansion is an 18+ video library: curated Movies, quick Shorts and new picks, sorted by category and always one tap from playback.";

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

/* `/watch/61-legs-up-dick-in` — id first, then the slug. */
export function watchPath(id, title) {
  const clean = String(id == null ? "" : id).replace(/[^0-9]/g, "").slice(0, 20);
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
     /watch/?v=61  /watch?v=61   (the address the site used before)
     /watch/61?any=thing
   Returns { id, canonical:true|false } or null when the path is not a video.
   `legacy` marks the two address shapes that are redirected permanently: the
   `?v=` query on its own, and a watch path carrying an id that is not the one
   in the query. The caller decides — this function only reads. */
export function watchTarget(pathname, searchParams) {
  const path = String(pathname || "");
  const match = /^\/watch\/(\d{1,20})(?:-([a-z0-9-]*))?\/?$/i.exec(path);
  if (match) {
    const id = match[1];
    const slug = String(match[2] || "").toLowerCase();
    const queryId = String((searchParams && searchParams.get("v")) || "").replace(/[^0-9]/g, "");
    /* The path names the video. Any other query — an old `?v=` from a shared
       link, an old tracking parameter — is stripped by the caller's redirect
       to the same page without it, so the address a visitor ends up on is
       always the one address of that video. */
    const canonical = !queryId || queryId === id;
    return { id, slug, canonical, legacy: false, hasQuery: Boolean(queryId) };
  }
  const legacyId = String((searchParams && searchParams.get("v")) || "").replace(/[^0-9]/g, "").slice(0, 20);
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
    url: `${origin}/`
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

  for (const data of meta.jsonLd || []) tags.push(jsonLdScript(data));

  head = head.replace(/\s+$/, "");
  return `${head}\n  ${tags.join("\n  ")}\n${rest}`;
}

export { websiteJsonLd, breadcrumbJsonLd };
