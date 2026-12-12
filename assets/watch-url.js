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
