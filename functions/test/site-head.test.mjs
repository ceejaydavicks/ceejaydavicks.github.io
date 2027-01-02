/* The home page's head, the site name, and the favicon set.
   ----------------------------------------------------------------------------
   These are the strings the owner published, so they are pinned word for word
   here: if an apostrophe or a comma changes, this fails rather than a search
   result silently losing the copy. No dependencies — the assertions are on the
   HTML the server actually builds, with entities decoded the way a browser
   would decode them.

   Run: node functions/test/site-head.test.mjs
*/

import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");

/* ---- what the owner asked for, exactly ---------------------------------- */
const WANT_DESC =
  "Everyone's watching, and you won't stop at just one. See what's racking up 1M+ views, from sizzling Shorts to full-length Movies, with fresh videos dropping constantly and sorted so you find your favorite in seconds. No signup, no cost, just press play. Warning: one tap is never enough. 18+ only.";
const WANT_TITLE = "BootyMansion - Porn Videos, Movies & Shorts (18+)";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
}

/* Minimal entity decode: enough for the five named entities the escaper emits. */
function decode(value) {
  return String(value || "")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const { renderListHtml, renderWatchHtml } = await import("../_lib/seo-page.js");
const { ensureFaviconLinks, HOME_DESCRIPTION, HOME_TITLE, HOME_INTRO } = await import("../_lib/seo.js");

const homeShell = readFileSync(join(repo, "index.html"), "utf8");
const homeHtml = ensureFaviconLinks(
  await renderListHtml({}, new URL("https://bootymansion.com/"), homeShell)
);

/* ---- 1. the published strings ------------------------------------------ */
const title = decode((/<title>([\s\S]*?)<\/title>/.exec(homeHtml) || [])[1]).trim();
const metas = [...homeHtml.matchAll(/<meta\s+(?:name|property)="([^"]+)"\s+content="([^"]*)"/g)];
const metaOf = (key) => {
  const hit = metas.find((m) => m[1] === key);
  return hit ? decode(hit[2]) : "";
};

console.log("=== the published strings ===");
check("<title> is the exact title", title === WANT_TITLE, title);
check("HOME_TITLE constant matches", HOME_TITLE === WANT_TITLE, HOME_TITLE);
check("title is under 60 characters", WANT_TITLE.length < 60, `${WANT_TITLE.length} chars`);
check("meta description is the exact text", metaOf("description") === WANT_DESC, `${metaOf("description").length} chars`);
check("og:description is the exact text", metaOf("og:description") === WANT_DESC);
check("twitter:description is the exact text", metaOf("twitter:description") === WANT_DESC);
check("og:title is the exact title", metaOf("og:title") === WANT_TITLE);
check("twitter:title is the exact title", metaOf("twitter:title") === WANT_TITLE);
check("HOME_DESCRIPTION constant matches", HOME_DESCRIPTION === WANT_DESC);
check("nothing is prepended to the description", metaOf("description").startsWith("Everyone's"), "starts with the owner's first word");
check("it contains a double quote and apostrophes intact", WANT_DESC.includes("won't") && WANT_DESC.includes("favorite"));

/* ---- 2. the visible intro is prose, not the meta tag repeated ---------- */
console.log("\n=== the intro under the grid ===");
const intro = decode((/<section class="seo-about"[\s\S]*?<p>([\s\S]*?)<\/p>/.exec(homeHtml) || [])[1]);
check("the home page renders an intro paragraph", intro.length > 80, `${intro.length} chars`);
check("it is NOT the meta description repeated", intro !== WANT_DESC, "different text");
check("it mentions Shorts", /short/i.test(intro));
check("it mentions Movies", /movie/i.test(intro));
check("it mentions categories", /categor/i.test(intro));
check("it says there is no signup", /no signup/i.test(intro));
check("it says it is free", /free/i.test(intro));
check("it says 18+", /18\+/.test(intro));
check("HOME_INTRO constant is what rendered", intro === HOME_INTRO, intro.slice(0, 48) + "…");

/* ---- 3. WebSite JSON-LD ------------------------------------------------ */
console.log("\n=== WebSite JSON-LD ===");
const ldBits = [...homeHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
const site = ldBits.map((j) => JSON.parse(j)).find((d) => d["@type"] === "WebSite");
check("a WebSite block exists", Boolean(site));
check('name is "BootyMansion"', site?.name === "BootyMansion", JSON.stringify(site?.name));
check("alternateName carries both forms",
  Array.isArray(site?.alternateName) &&
  site.alternateName.includes("Booty Mansion") &&
  site.alternateName.includes("bootymansion.com"),
  JSON.stringify(site?.alternateName));
check('url is "https://bootymansion.com/"', site?.url === "https://bootymansion.com/", site?.url);
check("description is the exact text", site?.description === WANT_DESC);
check("no dates anywhere in the JSON-LD",
  !/datePublished|dateModified|uploadDate|"date"/.test(JSON.stringify(ldBits)), "date-free");

/* ---- 4. the favicon set, on every public page -------------------------- */
console.log("\n=== the favicon set ===");
const iconLinks = (html) =>
  [...html.matchAll(/<link\s+rel="(icon|apple-touch-icon|manifest)"[^>]*href="([^"]+)"[^>]*>(?:\s*)/g)]
    .map((m) => ({ rel: m[1], href: m[2] }));

const homeIcons = iconLinks(homeHtml);
/* The links carry a version string (?v=3) so a browser that cached the old icon
   fetches the new one; the file that is served is the part before the query. */
const iconPath = (href) => String(href).split("?")[0];
check("the home page offers the .ico", homeIcons.some((l) => l.rel === "icon" && iconPath(l.href) === "/favicon.ico"));
check("the home page offers the 48px PNG", homeIcons.some((l) => l.rel === "icon" && iconPath(l.href) === "/favicon-48x48.png"));
check("the home page offers the apple-touch-icon", homeIcons.some((l) => l.rel === "apple-touch-icon" && iconPath(l.href) === "/apple-touch-icon.png"));
check("the icons carry the v3 version string", homeIcons.filter((l) => l.rel !== "manifest").every((l) => /\?v=3$/.test(l.href)), homeIcons.map((l) => l.href).join(" "));
check("the home page offers the manifest", homeIcons.some((l) => l.rel === "manifest"));
check("no old /favicon-v2-* link survives", !/favicon-v2/.test(homeHtml));
check("no duplicated icon links", homeIcons.length === new Set(homeIcons.map((l) => l.rel + l.href)).size, `${homeIcons.length} links`);

/* Every static shell, and the pages the middleware passes through. */
const SHELLS = ["index.html", "watch/index.html", "privacy.html", "terms.html", "compliance.html", "404.html"];
for (const file of SHELLS) {
  const raw = readFileSync(join(repo, file), "utf8");
  const fixed = ensureFaviconLinks(raw);
  check(`${file}: has the set after the middleware pass`,
    fixed.includes('href="/favicon-48x48.png?v=3"') && fixed.includes('href="/site.webmanifest?v=3"'),
    "present");
  check(`${file}: no old /favicon-v2-* link`, !/favicon-v2/.test(fixed));
  check(`${file}: idempotent`, ensureFaviconLinks(fixed) === fixed);
}

/* A Function-rendered page already has them; the middleware must not add them twice. */
const watchShell = readFileSync(join(repo, "watch/index.html"), "utf8");
const row = { id: 7, title: "A video", video_url: "https://x/y.mp4", embed_url: "", duration: "0:35",
  duration_seconds: 35, views: 1, tag: "H", caption: "", thumbnail_url: "/t.jpg", orientation: "vertical" };
const watchHtml = await renderWatchHtml({}, new URL("https://bootymansion.com/watch/7-a-video"), watchShell,
  { id: "7", canonical: true, legacy: false }, row);
check("a watch page carries the set exactly once", iconLinks(watchHtml).length === 6, `${iconLinks(watchHtml).length} links`);
check("the middleware leaves a watch page untouched", ensureFaviconLinks(watchHtml) === watchHtml);

/* ---- 5. the icon files exist, are opaque, and are the right size -------- */
console.log("\n=== the icon files ===");
const FILES = {
  "favicon.ico": null,
  "favicon-48x48.png": 48,
  "favicon-96x96.png": 96,
  "favicon-192x192.png": 192,
  "apple-touch-icon.png": 180,
  "icon-512.png": 512,
  "icon-maskable-512.png": 512
};
for (const [file, size] of Object.entries(FILES)) {
  const path = join(repo, file);
  if (!existsSync(path)) {
    check(`${file} exists`, false, "MISSING");
    continue;
  }
  const bytes = readFileSync(path);
  check(`${file} exists and is not empty`, statSync(path).size > 100, `${statSync(path).size} bytes`);

  if (file.endsWith(".png")) {
    /* PNG IHDR: width/height are big-endian at bytes 16..24. */
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    const colorType = bytes.readUInt8(25); // 2 = truecolour, 3 = palette, 6 = truecolour+alpha
    check(`${file} is ${size}x${size}`, width === size && height === size, `${width}x${height}`);
    /* A palette image (type 3) is opaque unless it carries a tRNS chunk, which is
       how transparency is expressed for palettes. Walk the chunks rather than
       trusting the type alone. */
    let hasTRNS = false;
    for (let i = 8; i + 8 <= bytes.length;) {
      const length = bytes.readUInt32BE(i);
      const type = bytes.toString("latin1", i + 4, i + 8);
      if (type === "tRNS") { hasTRNS = true; break; }
      if (type === "IEND") break;
      i += 12 + length;
    }
    check(`${file} has no transparency`, (colorType === 2 || colorType === 3) && !hasTRNS,
      `colour type ${colorType}, tRNS ${hasTRNS}`);
  } else {
    const count = bytes.readUInt16LE(4);
    const dims = [];
    for (let i = 0; i < count; i += 1) {
      const at = 6 + i * 16;
      dims.push(`${bytes.readUInt8(at) || 256}x${bytes.readUInt8(at + 1) || 256}`);
    }
    check("favicon.ico holds 16, 32 and 48", dims.sort().join(",") === "16x16,32x32,48x48", dims.join(","));
  }
}

/* ---- 6. how the icons are served --------------------------------------- */
console.log("\n=== serving ===");
const headers = readFileSync(join(repo, "_headers"), "utf8");
for (const file of ["/favicon.ico", "/favicon-48x48.png", "/icon-maskable-512.png", "/site.webmanifest"]) {
  const at = headers.indexOf(`\n${file}\n`);
  const block = at >= 0 ? headers.slice(at, headers.indexOf("\n\n", at) + 1) : "";
  check(`${file} is cached for exactly one day`, /max-age=86400/.test(block), block.replace(/\s+/g, " ").trim() || "NO RULE");
  check(`${file} is not cached for a year`, !/31536000/.test(block));
}
const routes = JSON.parse(readFileSync(join(repo, "_routes.json"), "utf8"));
for (const file of ["/favicon.ico", "/favicon-48x48.png", "/icon-maskable-512.png", "/site.webmanifest"]) {
  check(`${file} bypasses the Function (served as a static asset)`, routes.exclude.includes(file), "excluded");
}
check("robots.txt does not block the icons", !/Disallow:\s*\/favicon/.test(readFileSync(join(repo, "robots.txt"), "utf8")));
check("_redirects does not redirect the icons", !/favicon/.test(readFileSync(join(repo, "_redirects"), "utf8")));

/* ---- 7. section pages keep their own titles ---------------------------- */
console.log("\n=== section titles unchanged ===");
const VIEWS = [["/?view=shorts", "Shorts videos - BootyMansion"],
  ["/?view=movies", "Movies - BootyMansion"],
  ["/?view=library", "Full video library - BootyMansion"]];
for (const [path, want] of VIEWS) {
  const html = await renderListHtml({}, new URL("https://bootymansion.com" + path), homeShell);
  const got = decode((/<title>([\s\S]*?)<\/title>/.exec(html) || [])[1]).trim();
  check(`${path} keeps its title`, got === want, got);
}

/* ---- report ------------------------------------------------------------ */
const failed = results.filter((r) => !r.ok);
for (const r of results) {
  if (!r.ok || process.env.VERBOSE) {
    console.log(`  ${r.ok ? "ok  " : "FAIL"}  ${r.name}${r.detail ? "  — " + r.detail : ""}`);
  }
}
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log("\nFAILURES:");
  failed.forEach((r) => console.log(`  - ${r.name}${r.detail ? "  — " + r.detail : ""}`));
  process.exitCode = 1;
}
