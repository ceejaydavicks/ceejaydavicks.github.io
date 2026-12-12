/* ============================================================================
   The watch address: /watch/<id>-<slug>
   ----------------------------------------------------------------------------
   This exists because of a bug that cost a video its page entirely and was
   invisible for weeks: the id was normalised with `.replace(/[^0-9]/g, "")`,
   so the Telegram bot's `tg-98882ffa340f` became `98882340` — a well-formed
   address for a DIFFERENT video. Nothing threw, nothing 404'd: the bot's video
   simply had no reachable page, its "More like this" cards pointed at other
   videos, and its sitemap entry described somebody else's video.

   So the checks below are about identity, not formatting: an id must come out
   of the parser exactly as it went in, and the two id forms must never collide.

   Run: node functions/test/watch-url.test.mjs
   ========================================================================== */

import { watchTarget, watchPath, watchIdOf } from "../_lib/seo.js";
import { watchPathFor, watchIdOf as clientWatchIdOf } from "../../assets/watch-url.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail });
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

const BOT_ID = "tg-98882ffa340f";
const NUM_ID = "489";
const params = (q) => new URLSearchParams(q || "");

console.log("\n=== the id survives the round trip ===");
{
  for (const id of [NUM_ID, "1", "20", BOT_ID, "tg-abcdef123456", "tg-0123456789ab"]) {
    const path = watchPath(id, "Sending love 😘");
    const back = watchTarget(path.split("?")[0], params(""));
    check(`${JSON.stringify(id)} round-trips`, back && back.id === id, `${path} → ${back && back.id}`);
  }
}

console.log("\n=== a bot id is no longer silently truncated ===");
{
  /* The exact regression, stated as a number so it can never come back. */
  check("tg-98882ffa340f is not reduced to digits", watchPath(BOT_ID, "") !== "/watch/98882340",
    watchPath(BOT_ID, ""));
  check("the digits-only form is a different id", watchIdOf(BOT_ID) !== watchIdOf("98882340"),
    `${watchIdOf(BOT_ID)} vs ${watchIdOf("98882340")}`);
  check("watchPath keeps the tg- prefix", watchPath(BOT_ID, "Sending love").startsWith("/watch/tg-"),
    watchPath(BOT_ID, "Sending love"));
  check("no digits-only variant of a bot path is produced",
    !/^\/watch\/\d+$/.test(watchPath(BOT_ID, "")), watchPath(BOT_ID, ""));
}

console.log("\n=== both accepted address shapes ===");
{
  const cases = [
    ["/watch/489-sending-love", "489", "sending-love"],
    ["/watch/489", "489", ""],
    ["/watch/489/", "489", ""],
    ["/watch/tg-98882ffa340f-sending-love", BOT_ID, "sending-love"],
    ["/watch/tg-98882ffa340f", BOT_ID, ""],
    ["/watch/tg-98882ffa340f/", BOT_ID, ""],
    ["/watch/TG-98882FFA340F-sending-love", BOT_ID, "sending-love"]
  ];
  for (const [path, id, slug] of cases) {
    const t = watchTarget(path, params(""));
    check(`${path} → ${id}`, t && t.id === id && t.slug === slug, `${t && t.id} / ${t && t.slug}`);
  }
}

console.log("\n=== the old ?v= address still works, for both forms ===");
{
  for (const id of [NUM_ID, BOT_ID]) {
    const t = watchTarget("/watch/", params(`v=${id}`));
    check(`/watch/?v=${id}`, t && t.id === id && t.legacy === true, t && t.id);
  }
}

console.log("\n=== junk is rejected, not guessed at ===");
{
  for (const path of ["/watch/", "/watch", "/watch/garbage", "/watch/tg-", "/watch/tg-xyz",
    "/watch/tg-98882ffa340", "/watch/123456789012345678901234", "/about"]) {
    const t = watchTarget(path, params(""));
    check(`${path} has no video`, t === null, t ? JSON.stringify(t) : "null");
  }
  check("watchPath(null) is the home page", watchPath(null, "x") === "/", watchPath(null, "x"));
  check("watchPath('') is the home page", watchPath("", "x") === "/", watchPath("", "x"));
  check("watchIdOf('98882340') is a valid site id", watchIdOf("98882340") === "98882340");
}

console.log("\n=== the browser builds the same address as the server ===");
{
  /* If these two ever disagree, every card on the site is a broken link. */
  const rows = [
    [NUM_ID, "Sending love 😘", ""],
    [BOT_ID, "Sending love 😘", ""],
    [BOT_ID, "", ""],
    [BOT_ID, "Sending love 😘", "sending-love"],
    ["a489", "Sending love 😘", ""],
    ["", "x", ""],
    [null, "x", ""],
    ["garbage", "x", ""]
  ];
  for (const [id, title, slug] of rows) {
    const server = watchPath(id, title);
    const client = watchPathFor(id, title, slug);
    check(`id=${JSON.stringify(id)} slug=${JSON.stringify(slug)}`,
      server === client, `server ${server} / client ${client}`);
  }
  check("the client id rule matches the server's", clientWatchIdOf(BOT_ID) === watchIdOf(BOT_ID),
    `${clientWatchIdOf(BOT_ID)} / ${watchIdOf(BOT_ID)}`);
  check("the client rule rejects the same junk", clientWatchIdOf("garbage") === "" &&
    clientWatchIdOf("tg-xyz") === "");
}

console.log("\n=== every card in a related list links to its OWN video ===");
{
  /* The reported symptom was "tapping a card stays on the same video". One way
     that happens is two different ids producing the same address. */
  const ids = [NUM_ID, "488", "490", BOT_ID, "tg-9333b9aac25d", "tg-afeef363a543"];
  const paths = ids.map((id) => watchPath(id, "Same Title For Every Row"));
  check("distinct ids give distinct addresses", new Set(paths).size === ids.length,
    `${new Set(paths).size}/${ids.length}`);
  check("no card's address resolves to another card's id",
    ids.every((id, i) => {
      const back = watchTarget(paths[i], params(""));
      return back && back.id === id;
    }));
}

console.log("\n=== the playable source is reachable for BOTH id forms ===");
{
  /* The bug this guards: snapshotVideo() looked every id up as `WHERE id = ?`.
     `videos.id` is INTEGER PRIMARY KEY AUTOINCREMENT, and SQLite's numeric
     affinity turns the TEXT 'tg-98882ffa340f' into 0, so a bot video's page
     found no row - and the client, seeing no row, rendered a player with no
     source. The browser then never asked for the stream at all.
     A bot id must be resolved by (source, source_id), which is what the mirror
     writes and what videos_source_idx covers. */
  const ROW = { id: 489, source: "bot", source_id: BOT_ID, title: "Sending love" };
  const calls = [];
  const env = {
    DB: {
      prepare(sql) {
        const self = {
          _a: [],
          bind(...a) { self._a = a; return self; },
          async first() {
            const q = sql.replace(/\s+/g, " ");
            calls.push(q);
            if (/WHERE source = \? AND source_id = \?/i.test(q)) {
              return ROW.source === self._a[0] && ROW.source_id === self._a[1] ? ROW : null;
            }
            if (/WHERE id = \?/i.test(q)) {
              return String(ROW.id) === String(self._a[0]) ? ROW : null;
            }
            return null;
          },
          async all() { return { results: [ROW] }; },
          async run() { return { success: true, meta: {} }; }
        };
        return self;
      },
      async batch(list) { const out = []; for (const s of list) out.push(await s.all()); return out; },
      async exec() { return { count: 0 }; }
    }
  };
  const { snapshotVideo } = await import("../_lib/catalogue-cache.js");

  calls.length = 0;
  const botRow = await snapshotVideo(env, BOT_ID);
  check("a bot id resolves to its row", Boolean(botRow) && botRow.id === 489, botRow ? `id ${botRow.id}` : "null");
  check("it resolves by (source, source_id), not by id",
    calls.some((q) => /WHERE source = \? AND source_id = \?/i.test(q)),
    `${calls.length} statement(s)`);

  calls.length = 0;
  const numRow = await snapshotVideo(env, "489");
  check("a numeric id still resolves by primary key", Boolean(numRow) && numRow.id === 489,
    numRow ? `id ${numRow.id}` : "null");

  calls.length = 0;
  const missing = await snapshotVideo(env, "tg-000000000000");
  check("an unknown bot id is null, not an error", missing === null, String(missing));
}

const failures = results.filter((r) => !r.ok);
console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
if (failures.length) {
  console.log("\nFAILURES:");
  for (const f of failures) console.log(`  - ${f.name}`);
  process.exitCode = 1;
}
