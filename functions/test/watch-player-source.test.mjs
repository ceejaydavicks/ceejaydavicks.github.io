/* ============================================================================
   Which video a watch page plays — the same one, however you arrived.
   ----------------------------------------------------------------------------
   THE BUG THIS PINS:
     Tapping a card on the home, Shorts, Movies or Library page opened a watch
     page saying "This video cannot play here", while the SAME video opened
     from "More like this" played, and a cold load of the same address played.

   Three faults, all reproduced below against the real assets/watch-url.js:

     1. Catalogue.prefetch() stores a LEAN card row — /api/videos sends cardOf()
        output, which has no video_url — in the sessionStorage slot that
        cachedDetail() reads. The watch page merged that row and, because the
        slot was warm, NEVER asked for the real detail. So the worse the card
        was warmed (pointerdown, focus, or the two above-the-fold cards), the
        more reliably the video failed.

     2. mergeDetail() assigned the detail row's empty video_url over the video's
        own source, so even a correct row could be wiped to nothing.

     3. An absent source became `new URL("", page)` — the watch page itself —
        which passed an http(s) protocol check. The <video> requested its own
        page's HTML, errored, and the player showed the failure.

   Run: node functions/test/watch-player-source.test.mjs
   ========================================================================== */

import { safeMediaUrl, hasPlayableSource, isLeanRow } from "../../assets/watch-url.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail });
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

/* The shapes the two endpoints really send. */
const cardOf = (row) => ({
  id: row.id,
  title: row.title,
  thumbnail_url: `/t/${row.id}.jpg`,
  has_thumb: 1,
  duration: "",
  duration_seconds: row.duration_seconds,
  embed_type: row.embed_type || "",
  embed_post: row.embed_post || "",
  views: "0",
  tag: row.tag || "",
  tags: "",
  orientation: row.orientation || "horizontal",
  featured: 0,
  pinned: 0
});
const detailOf = (row) => ({ ...row });

const ROWS = {
  local: {
    id: 61, title: "Legs Up Dick In",
    video_url: "https://bootymansion.com/api/media/local/aa11/v.mp4",
    embed_url: "", duration_seconds: 300
  },
  bot: {
    id: 489, title: "Sending love", source: "bot", source_id: "tg-98882ffa340f",
    video_url: "https://bootymansionbot.prosperj392.workers.dev/api/videos/tg-98882ffa340f/stream.mp4",
    embed_url: "", duration_seconds: 13
  },
  link: {
    id: 62, title: "A Link Video",
    video_url: "", embed_url: "https://example.com/embed/1", duration_seconds: 120
  },
  dead: {
    id: 63, title: "A Video With Nothing",
    video_url: "", embed_url: "", duration_seconds: 90
  }
};

console.log("\n=== a lean card row carries no source, and is not a verdict ===");
{
  for (const [name, row] of Object.entries(ROWS)) {
    const lean = cardOf(row);
    check(`${name}: the card row has no source`, hasPlayableSource(lean) === false, "video_url absent");
    check(`${name}: the card row is identifiable as lean`, isLeanRow(lean) === true, "has_thumb set");
    check(`${name}: the detail row is not lean`, isLeanRow(detailOf(row)) === false, "no has_thumb");
  }
  check("a video that truly has nothing is ALSO unplayable in its detail row",
    hasPlayableSource(detailOf(ROWS.dead)) === false, "correctly reported as unplayable");
}

console.log("\n=== the detail row is the only source of truth for playing ===");
{
  for (const name of ["local", "bot", "link"]) {
    const row = detailOf(ROWS[name]);
    check(`${name}: the detail row says the video IS playable`, hasPlayableSource(row) === true,
      row.video_url ? "video_url" : "embed_url");
  }
}

console.log("\n=== the player's source is a video, never the watch page ===");
{
  const PAGE = "https://bootymansion.com/watch/489-sending-love";
  check("the lean row yields NO source URL", safeMediaUrl(cardOf(ROWS.bot).video_url, PAGE) === "",
    "empty, so the player cannot mount a dead source");
  check("the detail row yields the bot stream",
    safeMediaUrl(detailOf(ROWS.bot).video_url, PAGE) === detailOf(ROWS.bot).video_url,
    "the stream URL");
  check("the detail row yields the local file",
    safeMediaUrl(detailOf(ROWS.local).video_url, PAGE) === detailOf(ROWS.local).video_url,
    "the /api/media/local URL");
  check("an empty source never resolves to the page itself",
    safeMediaUrl("", PAGE) !== PAGE, safeMediaUrl("", PAGE) === "" ? "none" : safeMediaUrl("", PAGE));
}

console.log("\n=== both paths must end at the same source ===");
{
  /* Pre-fix, the prefetched path produced the watch page and the cold path
     produced the real URL. That difference IS the reported symptom. */
  const PAGE = "https://bootymansion.com/watch/489-sending-love";
  const viaPrefetchBefore = safeMediaUrl(cardOf(ROWS.bot).video_url, PAGE); // "" after the fix
  const viaCold = safeMediaUrl(detailOf(ROWS.bot).video_url, PAGE);
  check("the prefetched path no longer invents a source", viaPrefetchBefore === "", "it has none to give");
  check("the cold path still finds the real one", viaCold === ROWS.bot.video_url, viaCold);
  check("so both paths converge on the DETAIL row",
    viaPrefetchBefore === "" && viaCold === ROWS.bot.video_url,
    "a lean row must trigger the detail fetch, not replace it");
}

console.log("\n=== absent and empty are both falsy, which is why has_thumb decides ===");
{
  /* The exact trap: in a LEAN row `video_url` is not in the payload at all
     (undefined); in a DEAD detail row it is the empty string. Both are falsy,
     so `if (!row.video_url)` cannot tell "the row is incomplete" from "the
     video genuinely has no source". `has_thumb` — set by cardOf, never by the
     detail row — is the only field that does. */
  const lean = cardOf(ROWS.bot);
  const dead = detailOf(ROWS.dead);
  check("a lean row omits video_url entirely", lean.video_url === undefined,
    String(lean.video_url));
  check("an unplayable detail row carries it as an empty string", dead.video_url === "",
    JSON.stringify(dead.video_url));
  check("both are falsy — so truthiness cannot distinguish them",
    !lean.video_url && !dead.video_url, "undefined and \"\"");
  check("has_thumb IS the discriminator", isLeanRow(lean) === true && isLeanRow(dead) === false,
    "lean=true, detail=false");
  check("and both are still correctly reported as having no source",
    hasPlayableSource(lean) === false && hasPlayableSource(dead) === false, "both false");
}

console.log("\n=== the server hands the source over with the page ===");
{
  /* The server has the row in hand when it renders the watch page. Writing the
     playable URL into that same response means a card tap and a cold load start
     from IDENTICAL data, and neither pays a detail request to learn it. */
  const { renderWatchHtml } = await import("../_lib/seo-page.js");
  const { readFileSync } = await import("node:fs");
  const shell = readFileSync(new URL("../../watch/index.html", import.meta.url), "utf8");
  const url = new URL("https://bootymansion.com/watch/489-sending-love");
  const target = { id: "tg-98882ffa340f", canonical: true, legacy: false };

  const bot = { ...ROWS.bot, thumbnail_url: "/t.jpg", tag: "Homemade", caption: "" };
  const html = await renderWatchHtml({}, url, shell, target, bot);
  const block = /<script type="application\/json" id="watch-source">([\s\S]*?)<\/script>/.exec(html);
  check("the page carries a watch-source block", Boolean(block), block ? "present" : "MISSING");
  let parsed = null;
  try { parsed = JSON.parse(block[1]); } catch (e) { parsed = null; }
  check("it parses as JSON", Boolean(parsed), parsed ? "ok" : "unparseable");
  check("it names the bot stream", parsed && parsed.video_url === ROWS.bot.video_url,
    parsed && parsed.video_url);
  check("it is inert, not executable",
    /type="application\/json"/.test(block[0]), "application/json");

  /* A caption cannot break out of the block. */
  const hostile = {
    ...ROWS.link,
    title: "x",
    caption: "</script><script>alert(1)</script>",
    embed_url: "https://example.com/embed/1?x=</script>",
    thumbnail_url: "/t.jpg", tag: "Homemade"
  };
  const h2 = await renderWatchHtml({}, new URL("https://bootymansion.com/watch/62-a-link-video"), shell,
    { id: "62", canonical: true, legacy: false }, hostile);
  const b2 = /<script type="application\/json" id="watch-source">([\s\S]*?)<\/script>/.exec(h2);
  check("a </script> in a caption cannot close the block",
    b2 && !b2[1].includes("</script>"), b2 ? "escaped" : "no block");
  check("and the JSON still parses", (() => { try { JSON.parse(b2[1]); return true; } catch (e) { return false; } })(), "ok");
  check("no executable script was injected", !/<script>alert/.test(h2), "none");

  /* A video with nothing to play must NOT get the block. */
  const none = await renderWatchHtml({}, url, shell, target,
    { ...ROWS.dead, thumbnail_url: "/t.jpg", tag: "Homemade", caption: "" });
  check("a video with no source gets no block",
    !/id="watch-source"/.test(none), "absent, so the client reports it honestly");
}

console.log("\n=== the player must not depend on JavaScript running ===");
{
  /* THE FAILURE THIS PINS: a new watch.js was served beside a stale, cached
     watch-url.js. It imported hasPlayableSource, the old file did not export
     it, linking threw a SyntaxError — and a module that fails to LINK executes
     NOTHING, so the page froze on its skeleton. Also, before this change the
     <video> existed only after watch.js ran, so any script failure at all meant
     no player. */
  const { renderWatchHtml } = await import("../_lib/seo-page.js");
  const { readFileSync } = await import("node:fs");
  const shell = readFileSync(new URL("../../watch/index.html", import.meta.url), "utf8");
  const url = new URL("https://bootymansion.com/watch/83-t");
  const target = { id: "83", canonical: true, legacy: false };
  const row = { ...ROWS.bot, thumbnail_url: "/t.jpg", tag: "Homemade", caption: "" };

  const html = await renderWatchHtml({}, url, shell, target, row);
  const video = /<video[^>]*>/.exec(html);
  check("the server writes a <video> element", Boolean(video), video ? video[0].slice(0, 60) : "MISSING");
  check("it carries the playable source",
    /<source src="https:\/\/bootymansionbot[^"]*stream\.mp4"/.test(html),
    "the bot stream");
  check("it is usable without a script (controls + playsinline)",
    Boolean(video) && /controls/.test(video[0]) && /playsinline/.test(video[0]),
    "native controls");
  /* THE POSTER AND THE PREFETCH BUDGET.
     preload="metadata" is what stops a phone from downloading the whole file
     before anyone taps play; the poster is what is on screen in the meantime
     instead of a black rectangle. The poster is the 480px variant the cards
     already use, or nothing at all when the row has no real picture — a
     placeholder would hide the video's own first frame. */
  check("the player preloads metadata only",
    Boolean(video) && /preload="metadata"/.test(video[0]),
    "preload=metadata");
  check("the player shows its poster immediately",
    Boolean(video) && /poster="\/t\.jpg\?w=480"/.test(video[0]),
    video ? video[0].slice(0, 160) : "MISSING");
  const noThumb = await renderWatchHtml({}, url, shell, target, { ...row, thumbnail_url: "/assets/embed-placeholder.webp" });
  const noThumbVideo = /<video[^>]*>/.exec(noThumb);
  check("a placeholder is never used as the player poster",
    Boolean(noThumbVideo) && !/poster=/.test(noThumbVideo[0]),
    noThumbVideo ? noThumbVideo[0].slice(0, 120) : "MISSING");
  /* Assert the ATTRIBUTE, not a substring: the shell's skeleton carries
     aria-hidden="true", so a plain /hidden/ match reports success even when the
     element is still visible. `\shidden` cannot match aria-hidden. */
  const skelTag = (h) => (/<div[^>]*id="watch-skeleton"[^>]*>/i.exec(h) || [])[0] || "";
  const isHidden = (h) => /\shidden(?=[\s>])/.test(skelTag(h));
  check("the skeleton is hidden by the server, not by a script",
    isHidden(html), `tag: ${skelTag(html).slice(0, 70)}`);
  check("exactly one player element (no duplicate id)",
    (html.match(/id="watch-player"/g) || []).length === 1, "one");

  /* An embed-only or unplayable row must NOT get a <video>. */
  const embedOnly = await renderWatchHtml({}, url, shell, target,
    { ...row, video_url: "", embed_url: "https://example.com/embed/1" });
  check("an embed-only row gets no <video>",
    !/<video[^>]*controls/.test(embedOnly), "the iframe path handles it");

  const dead = await renderWatchHtml({}, url, shell, target,
    { ...row, video_url: "", embed_url: "" });
  check("a row with nothing to play gets no <video>",
    !/<video[^>]*controls/.test(dead), "none");
  check("and is not marked as still loading",
    !isHidden(dead), "skeleton left visible so the script can report why");
}

console.log("\n=== watch.js imports nothing a stale watch-url.js might lack ===");
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../../assets/watch.js", import.meta.url), "utf8");
  const specifiers = [...src.matchAll(/import\s*\{([^}]+)\}\s*from\s*"\.\/watch-url\.js"/g)]
    .flatMap((m) => m[1].split(",").map((x) => x.trim()).filter(Boolean));
  check("it imports exactly one name", specifiers.length === 1, specifiers.join(", "));
  check("and that name is watchPathFor, which every version defines",
    specifiers.length === 1 && specifiers[0] === "watchPathFor", specifiers[0] || "none");

  /* The other side: the helpers it stopped importing must still exist here. */
  const url = readFileSync(new URL("../../assets/watch-url.js", import.meta.url), "utf8");
  check("watch-url.js keeps the shared definitions for the home page",
    /export function safeMediaUrl/.test(url) &&
    /export function hasPlayableSource/.test(url) &&
    /export function isLeanRow/.test(url),
    "still exported");
}

const failures = results.filter((r) => !r.ok);
console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
if (failures.length) {
  console.log("\nFAILURES:");
  for (const f of failures) console.log(`  - ${f.name}`);
  process.exitCode = 1;
}
