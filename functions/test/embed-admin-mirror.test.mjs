import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { embedCodeFor, parseEmbedCode as parseServer } from "../_lib/embed-code.js";

/* The admin panel parses a paste live, in the form, with a COPY of the server
   parser kept inside admin/index.html. This test extracts that copy and pins
   it to the server's behaviour, so the two can never drift. */
const html = readFileSync(new URL("../../admin/index.html", import.meta.url), "utf8");
const script = html.slice(html.indexOf('<script type="module">') + '<script type="module">'.length, html.lastIndexOf("</script>"));
const start = script.indexOf("const EMBED_REJECTED =");
const end = script.indexOf("const embedDetect =");
assert.ok(start > 0 && end > start, "admin parser markers must exist");

const mirror = new Function(
  `${script.slice(start, end)}\nreturn { parseEmbedCode, embedCodeForRow, embedHostOf };`
)();

const fixtures = [
  "",
  "https://t.me/thenudeschannel/8252",
  "https://t.me/s/thenudeschannel/8252?embed=1",
  "t.me/thenudeschannel/8252",
  '<script async src="https://telegram.org/js/telegram-widget.js?24" data-telegram-post="thenudeschannel/8252" data-width="100%"></script>',
  "<script>alert(1)</script>",
  '<script src="https://telegram.org/js/telegram-widget.js" data-telegram-post="thenudeschannel/8252">x</script>',
  '<div id="my-widget"><script async src="https://widget.example.org/embed.js" data-code="abc" data-theme="dark"></script></div>',
  '<script src="https://widget.example.org/embed.js" data-code="abc"></script>',
  '<script src="https://widget.example.org/embed.js" onclick="steal()"></script>',
  '<script src="http://widget.example.org/embed.js"></script>',
  '<script src="javascript:alert(1)"></script>',
  '<div id="bad id!"><script src="https://widget.example.org/embed.js"></script></div>',
  '<iframe src="https://player.example.com/embed/abc" width="1280" height="720" frameborder="0"></iframe>',
  '<iframe src="https://player.example.com/embed/abc?a=1&amp;b=2" width="640" height="360"></iframe>',
  '<iframe src="https://player.example.com/embed/abc"></iframe>',
  '<iframe src="javascript:alert(1)"></iframe>',
  '<iframe src="http://player.example.com/embed/abc"></iframe>',
  "https://www.youtube.com/watch?v=0FkCtnD2uD8",
  "https://youtu.be/0FkCtnD2uD8",
  "https://vimeo.com/824804225",
  "https://dai.ly/x8m4wqr",
  "https://www.dailymotion.com/video/x8m4wqr",
  "https://streamable.com/e/4w8p",
  "https://x.com/SampleSite/status/1234567890123456789",
  "https://player.example.com/embed/abc",
  "not a link",
  "<b>hi</b>",
  "<iframe src=x>"
];

const normalize = (parsed) =>
  JSON.stringify({
    ok: parsed.ok,
    error: parsed.error || "",
    type: parsed.type || "",
    post: parsed.post || "",
    url: parsed.url || "",
    frame: parsed.frame || null,
    widget: parsed.widget || null
  });

test("the panel's parser mirror answers exactly like the server's", () => {
  for (const fixture of fixtures) {
    assert.equal(normalize(mirror.parseEmbedCode(fixture)), normalize(parseServer(fixture)), `input: ${fixture}`);
  }
});

test("the snippet the edit box shows round-trips to the same stored values", () => {
  const rows = [
    { embed_type: "telegram", embed_post: "thenudeschannel/8252", embed_url: "", embed_data: "" },
    { embed_type: "iframe", embed_post: "", embed_url: "https://player.example.com/embed/abc", embed_data: '{"width":1280,"height":720}' },
    {
      embed_type: "script",
      embed_post: "",
      embed_url: "https://widget.example.org/embed.js",
      embed_data: '{"attrs":{"data-code":"abc"},"container":"my-widget"}'
    }
  ];
  for (const row of rows) {
    const shown = mirror.embedCodeForRow(row);
    assert.equal(shown, embedCodeFor(row), `row: ${JSON.stringify(row)}`);
    const again = mirror.parseEmbedCode(shown);
    assert.equal(again.ok, true);
    assert.equal(again.type, row.embed_type);
  }
});

test("the Detected line names only the host", () => {
  assert.equal(mirror.embedHostOf("https://player.example.com/embed/abc"), "player.example.com");
  assert.equal(mirror.embedHostOf("https://www.widget.example.org/e.js"), "widget.example.org");
  assert.equal(mirror.embedHostOf("garbage"), "");
});
