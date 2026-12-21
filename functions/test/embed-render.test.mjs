import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PROVIDER_IFRAME_SANDBOX,
  WIDGET_IFRAME_SANDBOX,
  embedDataOf,
  embedRatio,
  widgetSpecOf,
  widgetSrcdoc
} from "../../assets/watch-url.js";

const watchJs = readFileSync(new URL("../../assets/watch.js", import.meta.url), "utf8");
const watchUrlJs = readFileSync(new URL("../../assets/watch-url.js", import.meta.url), "utf8");

test("the widget sandbox runs scripts but is never same-origin with the site", () => {
  const flags = WIDGET_IFRAME_SANDBOX.split(/\s+/).filter(Boolean);
  assert.ok(flags.includes("allow-scripts"));
  assert.ok(!flags.includes("allow-same-origin"), "widget must not be same-origin with the site");
  assert.ok(!flags.includes("allow-top-navigation"));
  assert.ok(!flags.includes("allow-top-navigation-by-user-activation"));
});

test("the provider sandbox allows playback but never top navigation", () => {
  const flags = PROVIDER_IFRAME_SANDBOX.split(/\s+/).filter(Boolean);
  assert.ok(flags.includes("allow-scripts"));
  assert.ok(flags.includes("allow-same-origin"));
  assert.ok(flags.includes("allow-presentation"));
  assert.ok(flags.includes("allow-popups"));
  assert.ok(flags.includes("allow-forms"));
  assert.ok(!flags.includes("allow-top-navigation"));
  assert.ok(!flags.includes("allow-top-navigation-by-user-activation"));
});

test("embedRatio follows the saved size, then orientation, then 16:9", () => {
  assert.equal(embedRatio({ embed_data: '{"width":1280,"height":720}' }), "1280 / 720");
  assert.equal(embedRatio({ embed_data: '{"width":720,"height":1280}', orientation: "vertical" }), "720 / 1280");
  assert.equal(embedRatio({ orientation: "vertical" }), "9 / 16");
  assert.equal(embedRatio({}), "16 / 9");
  assert.equal(embedRatio({ embed_data: "not json" }), "16 / 9");
  /* Junk keys in embed_data never steer the ratio. */
  assert.equal(embedRatio({ embed_data: '{"evil":"<img src=x>", "width":"16" }' }), "16 / 9");
});

test("embedDataOf parses embed_data and trusts nothing", () => {
  assert.deepEqual(embedDataOf({ embed_data: '{"width":1280,"height":720}' }), { width: 1280, height: 720 });
  assert.equal(embedDataOf({ embed_data: "not json" }), null);
  assert.equal(embedDataOf({ embed_data: '"a string"' }), null);
  assert.equal(embedDataOf({ embed_data: "[1,2]" }), null);
  assert.equal(embedDataOf({ embed_data: "" }), null);
  assert.equal(embedDataOf({}), null);
});

test("widgetSpecOf accepts only a plain https loader, data-* attrs and a safe container", () => {
  const spec = widgetSpecOf({
    embed_type: "script",
    embed_url: "https://widget.example.org/embed.js",
    embed_data: '{"attrs":{"data-code":"abc","data-theme":"dark"},"container":"my-widget"}'
  });
  assert.deepEqual(spec, {
    src: "https://widget.example.org/embed.js",
    attrs: { "data-code": "abc", "data-theme": "dark" },
    container: "my-widget"
  });

  assert.equal(widgetSpecOf({}), null);
  assert.equal(widgetSpecOf({ embed_type: "telegram", embed_url: "https://widget.example.org/e.js" }), null);
  assert.equal(widgetSpecOf({ embed_type: "script", embed_url: "http://widget.example.org/e.js" }), null);
  assert.equal(widgetSpecOf({ embed_type: "script", embed_url: "javascript:alert(1)" }), null);
  assert.equal(widgetSpecOf({ embed_type: "script", embed_url: "ftp://widget.example.org/e.js" }), null);

  /* Even a row poisoned in the database cannot smuggle pieces through: the
     render layer drops anything that is not a data-* attribute or a safe
     container id — the parser refuses such input long before this. */
  const poisoned = widgetSpecOf({
    embed_type: "script",
    embed_url: "https://widget.example.org/e.js",
    embed_data: '{"attrs":{"onclick":"steal()","data-ok":"1"},"container":"<img src=x>"}'
  });
  assert.deepEqual(poisoned, {
    src: "https://widget.example.org/e.js",
    attrs: { "data-ok": "1" },
    container: ""
  });
});

test("widgetSrcdoc rebuilds the tag from stored pieces and escapes everything", () => {
  const srcdoc = widgetSrcdoc({
    src: "https://widget.example.org/embed.js",
    attrs: { "data-code": 'a"b<c>' },
    container: "my-widget"
  });
  assert.match(srcdoc, /src="https:\/\/widget\.example\.org\/embed\.js"/);
  assert.match(srcdoc, /<div id="my-widget"/);
  assert.match(srcdoc, /data-code="a&quot;b&lt;c&gt;"/);
  assert.equal(srcdoc.includes('a"b<c>'), false);
  /* A closing script sequence smuggled into a value can never end the tag. */
  const smuggled = widgetSrcdoc({
    src: "https://widget.example.org/embed.js",
    attrs: { "data-code": "x</script><script>alert(1)" },
    container: ""
  });
  assert.equal(smuggled.includes("</script><script>"), false);
  assert.equal(widgetSrcdoc(null), "");
  assert.equal(widgetSrcdoc({ src: "" }), "");
});

test("watch.js keeps its local builder copies byte-identical to watch-url.js", () => {
  const start = "const PROVIDER_IFRAME_SANDBOX";
  const canonical = watchUrlJs
    .slice(watchUrlJs.indexOf("export " + start))
    .replace(/^export /gm, "");
  const local = watchJs.slice(watchJs.indexOf(start), watchJs.indexOf("function mountEmbedFrame"));
  const normalize = (text) =>
    text
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();
  assert.equal(normalize(local), normalize(canonical));
});

test("watch.js mounts embeds through the builders — no raw HTML, no allow-same-origin on widgets", () => {
  assert.match(watchJs, /widgetSpecOf\(video\)/);
  assert.match(watchJs, /widgetSrcdoc\(spec\)/);
  assert.match(watchJs, /setAttribute\("sandbox", WIDGET_IFRAME_SANDBOX\)/);
  assert.match(watchJs, /setAttribute\("sandbox", PROVIDER_IFRAME_SANDBOX\)/);
  assert.match(watchJs, /iframe\.loading = "lazy"/);
  assert.match(watchJs, /referrerPolicy = "no-referrer-when-downgrade"/);
  /* The framed-embeds block never touches innerHTML — everything is built
     with DOM nodes and the escaped srcdoc. */
  const block = watchJs.slice(
    watchJs.indexOf("/* ---- framed embeds"),
    watchJs.indexOf("function renderPlayer")
  );
  assert.ok(block.length > 500);
  assert.equal(block.includes("innerHTML"), false);
});
