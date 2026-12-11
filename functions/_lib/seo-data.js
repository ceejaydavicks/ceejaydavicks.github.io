/* ============================================================================
   SEO DATA — settings, categories and the server-rendered video cards.
   ----------------------------------------------------------------------------
   The public pages are static files with a JavaScript feed. Crawlers that do
   not run JavaScript would therefore see an empty grid. This module reads the
   same catalogue the browser reads and renders the FIRST PAGE of real cards
   into the HTML: a real <a href> to the readable watch URL, an <img> with
   width/height/alt and lazy loading, and the title as text.

   The markup is deliberately the same shape the client builds, so the browser's
   first paint replaces it with an identical-looking grid — no flash, no jump.
   ========================================================================== */

import { EMBED_PLACEHOLDER } from "./catalogue.js";
import { readCatalogueSnapshot } from "./catalogue-cache.js";
import { CATEGORY_DESCRIPTION_PREFIX, ensureSchema, readDescriptions } from "./db.js";
import { cleanText } from "./http.js";
import { slugify, watchPath } from "./seo.js";

/* One page of cards is enough for a crawler and for the first screen. */
export const SEO_CARD_LIMIT = 24;

const TONES = ["244, 63, 94", "225, 19, 72", "251, 113, 133", "190, 18, 60", "253, 164, 175"];

function tone(value) {
  return TONES[(Number(value) || 0) % TONES.length];
}

export function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* ---- descriptions and categories ----------------------------------------
   The site description lives in the admin (Settings → "Site description") and
   a category description is optional, per category, in the same place. Both are
   plain text: the panel stores no markup. */

export { CATEGORY_DESCRIPTION_PREFIX };

/* The descriptions are stored under their own keys (not in SETTINGS_KEYS), and
   db.js reads them in one query. */

export async function readSiteDescription(env) {
  try {
    await ensureSchema(env);
    const { siteDescription } = await readDescriptions(env);
    return cleanText(siteDescription, 1200);
  } catch (error) {
    return "";
  }
}

/* Every stored category description, keyed by the lower-cased category name,
   so a lookup never has to care how the admin capitalised the tag. */
export async function readCategoryDescriptions(env) {
  try {
    await ensureSchema(env);
    const { categoryDescriptions } = await readDescriptions(env);
    const map = new Map();
    for (const [name, value] of Object.entries(categoryDescriptions || {})) {
      const key = String(name || "").trim().toLowerCase();
      const text = cleanText(value, 1200);
      if (key && text) map.set(key, text);
    }
    return map;
  } catch (error) {
    return new Map();
  }
}

/* All categories of the given rows, in the same normalised form the drawer and
   the chips use: trimmed, de-duplicated case-insensitively, first letter
   capitalised, "All"/"Shorts"/"Movies" reserved. Sorted with numbers first,
   then alphabetically. */
/* The category list on its own, from the snapshot's DISTINCT read.
   This is what lets a cold page render its chips without pulling the whole
   catalogue: the chips are a property of "what categories exist", not of the
   24 cards on the page. */
export async function catalogueCategories(env) {
  try {
    const snapshot = await readCatalogueSnapshot(env, { withSettings: false, want: 1 });
    if (Array.isArray(snapshot.categories) && snapshot.categories.length) {
      return normalizeCategories(snapshot.categories);
    }
  } catch (error) {
    /* Fall through to an empty list; the page still renders. */
  }
  return [];
}

export function normalizeCategories(values) {
  const reserved = /^(all|shorts|movies)$/i;
  const unique = new Map();
  for (const raw of values || []) {
    const value = String(raw || "").trim();
    if (!value || reserved.test(value)) continue;
    const key = value.toLowerCase();
    if (unique.has(key)) continue;
    unique.set(key, value.charAt(0).toUpperCase() + value.slice(1));
  }
  return sortCategories([...unique.values()]);
}

export function categoriesOf(rows) {
  const reserved = /^(all|shorts|movies)$/i;
  const unique = new Map();
  for (const row of rows || []) {
    const list = `${row && row.tag ? row.tag : ""},${row && row.tags ? row.tags : ""}`.split(",");
    for (const raw of list) {
      const value = String(raw || "").trim();
      if (!value || reserved.test(value)) continue;
      const key = value.toLowerCase();
      if (unique.has(key)) continue;
      unique.set(key, value.charAt(0).toUpperCase() + value.slice(1));
    }
  }
  return sortCategories([...unique.values()]);
}

function sortCategories(values) {
  return values.sort((a, b) => {
    const aNumber = /^[0-9]/.test(a);
    const bNumber = /^[0-9]/.test(b);
    if (aNumber !== bNumber) return aNumber ? -1 : 1;
    return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0;
  });
}

export function isShortSeconds(seconds) {
  const total = Math.round(Number(seconds) || 0);
  return total > 0 && total <= 60;
}

/* The rows a section page lists, newest first (the order the API returns). */
export function rowsForSection(rows, sectionKey) {
  if (sectionKey === "shorts") return rows.filter((row) => isShortSeconds(row.duration_seconds));
  if (sectionKey === "movies") return rows.filter((row) => !isShortSeconds(row.duration_seconds));
  return rows.slice();
}

export function rowsForCategory(rows, category) {
  const wanted = String(category || "").trim().toLowerCase();
  if (!wanted) return rows.slice();
  return rows.filter((row) => {
    const list = `${row.tag || ""},${row.tags || ""}`
      .split(",")
      .map((value) => value.trim().toLowerCase());
    return list.includes(wanted);
  });
}

/* ---- the shared catalogue read ------------------------------------------ */

/* The published catalogue, newest first, for the server-rendered pages.

   This used to page through D1 on EVERY crawler request: the home page read
   50 rows in 2 queries, a category page the same again, and the watch page
   read 60 rows for its "More like this" grid plus a separate settings read.
   Crawlers (and bots pretending to be crawlers) request those pages far more
   often than people do, so this was the single largest consumer of the daily
   rows-read.

   It now comes from the shared snapshot: one read from D1 per cache TTL for
   the whole site, then zero. A missing D1 binding, an unreadable table, or a
   catalogue that is refusing reads yields an empty list rather than throwing,
   so the page still renders. */
export async function readCatalogue(env, limit = 400) {
  try {
    const wanted = Math.max(1, Math.min(2000, Math.round(limit)));
    /* The snapshot is asked for `wanted` rows, not for everything: a page that
       renders 24 cards should not make the server read 423 rows on a cold
       edge. The cache still fills with the full copy when a route needs it. */
    const snapshot = await readCatalogueSnapshot(env, { withSettings: false, want: wanted });
    return (snapshot.rows || []).slice(0, wanted);
  } catch (error) {
    return [];
  }
}

/* The site + category descriptions, from the same snapshot. `readDescriptions`
   used to run once per rendered page (twice on a category page). */
export async function snapshotDescriptions(env) {
  try {
    const snapshot = await readCatalogueSnapshot(env);
    const stored = (snapshot && snapshot.descriptions) || {};
    return {
      siteDescription: cleanText(stored.siteDescription, 1200),
      categoryDescriptions: stored.categoryDescriptions || {}
    };
  } catch (error) {
    return { siteDescription: "", categoryDescriptions: {} };
  }
}

/* ---- card markup ---------------------------------------------------------
   The classes and inline variables are exactly the ones the browser builds
   (index.html createPoster/createVideoCard and watch.js createCard), so the
   client's first paint replaces this grid with an identical-looking one. */

function formatDuration(seconds) {
  const total = Math.round(Number(seconds) || 0);
  if (!Number.isFinite(total) || total <= 0) return "";
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${secs}` : `${minutes}:${secs}`;
}

/* A saved picture is a real poster; the placeholder is not.
   `thumb` is the server-resized variant (short edge 480px) that the browser's
   cards use, so the server never ships a full-size original into a grid. The
   helper leaves a path that does not look like our own storage untouched. */
function posterOf(row) {
  const raw = String((row && row.thumbnail_url) || "").trim();
  if (!raw || raw === EMBED_PLACEHOLDER || raw.endsWith("/embed-placeholder.webp")) {
    return { src: EMBED_PLACEHOLDER, saved: false };
  }
  const sized = raw.startsWith("/") ? cardThumb(raw) : raw;
  return { src: sized, saved: true };
}

/* The same 480px variant the browser requests (`&w=480` / `?w=480`). Anything
   that is not a stored thumbnail path is returned unchanged. */
function cardThumb(path) {
  if (!path.startsWith("/api/media/thumbs/")) return path;
  return path.includes("?") ? `${path}&w=480` : `${path}?w=480`;
}

const PLAY_ICON =
  '<svg class="icon icon--fill" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
  '<path d="M7 4.8c0-.7.8-1.1 1.4-.7l11 7.2a.9.9 0 0 1 0 1.4l-11 7.2c-.6.4-1.4 0-1.4-.7V4.8Z"/></svg>';

/**
 * One card, as server HTML. The structure, the classes and the inline custom
 * properties match the client's card. The poster <img> carries the video's
 * title as its alt and a width/height pair, so the space is reserved before
 * the bytes arrive; below-the-fold cards are lazy.
 *
 * @param {object} row               a CARD_COLUMNS row
 * @param {object} [options]
 * @param {boolean} [options.eager]  the first cards load immediately
 * @param {"card"|"masonry"} [options.variant] poster variant class
 */
export function seoCard(row, { eager = false, variant = "card" } = {}) {
  if (!row || row.id == null) return "";
  const id = String(row.id);
  const rawTitle = String(row.title || "").trim();
  const title = rawTitle || "Untitled";
  const durationSeconds = Number(row.duration_seconds) || 0;
  const short = isShortSeconds(durationSeconds);
  const ratio = row.orientation === "vertical" ? 9 / 16 : 16 / 9;
  const duration = String(row.duration || "").trim() || formatDuration(durationSeconds) || "—";
  const poster = posterOf(row);
  /* The address uses the stored title, exactly as the browser's own builder
     does, so both produce the same URL even when the title is empty. */
  const href = watchPath(id, rawTitle);
  const views = String(row.views || "").trim();

  const width = 480;
  const height = Math.max(1, Math.round(480 / ratio));

  /* One <img>: reserved size, title as alt, lazy below the fold. */
  const img = `<img class="poster__media" src="${escapeHtml(poster.src)}" alt="${escapeHtml(
    title
  )}" width="${width}" height="${height}" decoding="async" ${
    eager ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"'
  }>`;

  return (
    `<article class="media-card video-card masonry-card">` +
    `<div class="poster poster--${variant}${poster.saved ? " has-media" : ""}" style="--tone:${tone(
      Number(id.replace(/\D/g, "")) || 0
    )};--ar:${ratio}">` +
    `<a class="poster__btn" href="${escapeHtml(href)}" data-video-id="a${escapeHtml(
      id
    )}" aria-label="Watch ${escapeHtml(title)}">` +
    `<span class="poster__art" aria-hidden="true"></span>` +
    `<span class="poster__shade" aria-hidden="true"></span>` +
    (short ? `<span class="poster__short">Short</span>` : "") +
    `<span class="poster__dur">${escapeHtml(duration)}</span>` +
    `<span class="poster__play" aria-hidden="true">${PLAY_ICON}</span>` +
    `</a>${img}</div>` +
    `<div class="card__body">` +
    `<h3 class="card__title"><a href="${escapeHtml(href)}">${escapeHtml(title)}</a></h3>` +
    `<p class="card__meta">${escapeHtml(views || "0")} views</p>` +
    `</div></article>`
  );
}

/* The cards, in the masonry column wrappers the client uses, so the stylesheet
   lays them out exactly as it lays out its own. `--ar` is a number (16/9 =
   1.777…), which is what aspect-ratio expects. */
export function seoGrid(rows, { columns = 4, eagerCount = 4 } = {}) {
  const cols = Math.max(1, Math.min(6, columns));
  const buckets = Array.from({ length: cols }, () => []);
  const heights = new Array(cols).fill(0);
  (rows || []).forEach((row, index) => {
    let target = 0;
    for (let i = 1; i < cols; i += 1) if (heights[i] < heights[target]) target = i;
    buckets[target].push(seoCard(row, { eager: index < eagerCount }));
    /* Rough column fill: a landscape card is ~9/16 as tall as a vertical one. */
    heights[target] += row.orientation === "vertical" ? 16 / 9 : 9 / 16;
  });
  return buckets
    .filter((bucket) => bucket.length)
    .map((bucket) => `<div class="masonry__col">${bucket.join("")}</div>`)
    .join("");
}

/* A quiet intro paragraph, shown at the bottom of the page. Empty when the
   admin has not written one — nothing is invented. */
export function seoIntro(text, heading) {
  const body = cleanText(text, 1200);
  if (!body) return "";
  return (
    `<section class="seo-about" aria-labelledby="seo-about-title">` +
    `<h2 id="seo-about-title">${escapeHtml(heading || "About this page")}</h2>` +
    `<p>${escapeHtml(body)}</p>` +
    `</section>`
  );
}

export const SEO_LIMITS = { SEO_CARD_LIMIT, CATEGORY_DESCRIPTION_PREFIX };
