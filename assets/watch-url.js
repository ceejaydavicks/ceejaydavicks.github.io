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

/** The path of a video's page. `slug` wins when it was written by the server. */
export function watchPathFor(id, title, slug) {
  /* Ids are numeric (61) and may arrive with the catalogue's "a" prefix (a61);
     the server keeps digits only, so this does too. */
  const key = String(id == null ? "" : id).replace(/[^0-9]/g, "").slice(0, 20);
  if (!key) return "/";
  const text = String(slug || "").trim() || slugify(title);
  return text ? `/watch/${key}-${text}` : `/watch/${key}`;
}

/** The full address, for sharing and for the canonical tag. */
export function watchUrlFor(id, title, slug, origin = window.location.origin) {
  return `${origin}${watchPathFor(id, title, slug)}`;
}
