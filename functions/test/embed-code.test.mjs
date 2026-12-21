import test from "node:test";
import assert from "node:assert/strict";
import {
  EMBED_INLINE_SCRIPT,
  EMBED_NOT_HTTPS,
  EMBED_REJECTED,
  EMBED_WIDGET_ATTRS,
  EMBED_WIDGET_PIECES,
  cleanEmbedType,
  embedCodeFor,
  embedDataFor,
  embedDataOf,
  embedPreview,
  parseEmbedCode,
  providerEmbedUrl
} from "../_lib/embed-code.js";

test("empty input means no embed at all", () => {
  const parsed = parseEmbedCode("");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "");
});

test("t.me post links become a Telegram post, with or without https, www or /s/", () => {
  for (const raw of [
    "https://t.me/thenudeschannel/8252",
    "https://www.t.me/thenudeschannel/8252",
    "http://t.me/thenudeschannel/8252",
    "https://t.me/s/thenudeschannel/8252?embed=1",
    "t.me/thenudeschannel/8252"
  ]) {
    const parsed = parseEmbedCode(raw);
    assert.equal(parsed.ok, true, raw);
    assert.equal(parsed.type, "telegram", raw);
    assert.equal(parsed.post, "thenudeschannel/8252", raw);
    assert.equal(parsed.url, "", raw);
  }
});

test("a Telegram widget code stores the post reference, never the markup", () => {
  const parsed = parseEmbedCode(
    '<script async src="https://telegram.org/js/telegram-widget.js?24" data-telegram-post="thenudeschannel/8252" data-width="100%"></script>'
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "telegram");
  assert.equal(parsed.post, "thenudeschannel/8252");
  assert.equal(parsed.url, "");
});

test("a Telegram widget with inline script code is refused like any inline script", () => {
  const parsed = parseEmbedCode(
    '<script src="https://telegram.org/js/telegram-widget.js" data-telegram-post="thenudeschannel/8252">alert(1)</script>'
  );
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, EMBED_INLINE_SCRIPT);
});

test("inline script code is refused with the inline-script message", () => {
  const parsed = parseEmbedCode("<script>alert(document.cookie)</script>");
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, EMBED_INLINE_SCRIPT);
});

test("a script widget keeps only src, data-* and the container id", () => {
  const parsed = parseEmbedCode(
    '<div id="my-widget"><script async src="https://widget.example.org/embed.js" data-code="abc" data-theme="dark"></script></div>'
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "script");
  assert.equal(parsed.url, "https://widget.example.org/embed.js");
  assert.deepEqual(parsed.widget, {
    attrs: { "data-code": "abc", "data-theme": "dark" },
    container: "my-widget"
  });
});

test("a script widget without a container is fine", () => {
  const parsed = parseEmbedCode(
    '<script src="https://widget.example.org/embed.js" data-code="abc"></script>'
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "script");
  assert.equal(parsed.widget.container, "");
});

test("a widget script cannot carry onclick, style, srcset or friends", () => {
  const parsed = parseEmbedCode(
    '<script src="https://widget.example.org/embed.js" onclick="steal()" data-code="abc"></script>'
  );
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, EMBED_WIDGET_ATTRS);
});

test("more than 24 data attributes is refused", () => {
  const attrs = Array.from({ length: 25 }, (_, i) => `data-a${i}="x"`).join(" ");
  const parsed = parseEmbedCode(`<script src="https://widget.example.org/embed.js" ${attrs}></script>`);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, EMBED_WIDGET_PIECES);
});

test("a widget container id must look like an id", () => {
  const parsed = parseEmbedCode(
    '<div id="bad id!"><script src="https://widget.example.org/embed.js"></script></div>'
  );
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, EMBED_WIDGET_PIECES);
});

test("a widget script must load over https with a dotted host", () => {
  for (const [src, error] of [
    ["http://widget.example.org/embed.js", EMBED_NOT_HTTPS],
    ["javascript:alert(1)", EMBED_NOT_HTTPS],
    ["data:text/javascript,alert(1)", EMBED_NOT_HTTPS],
    ["/local/embed.js", EMBED_NOT_HTTPS]
  ]) {
    const parsed = parseEmbedCode(`<script src="${src}"></script>`);
    assert.equal(parsed.ok, false, src);
    assert.equal(parsed.error, error, src);
  }
});

test("extra junk around a widget is refused, not guessed at", () => {
  const parsed = parseEmbedCode(
    '<p>hi</p><div id="w"><script src="https://widget.example.org/embed.js"></script></div><img src=x>'
  );
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, EMBED_WIDGET_PIECES);
});

test("iframe code keeps the https src and its integer size", () => {
  const parsed = parseEmbedCode(
    '<iframe src="https://player.example.com/embed/abc" width="1280" height="720" frameborder="0"></iframe>'
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "iframe");
  assert.equal(parsed.url, "https://player.example.com/embed/abc");
  assert.deepEqual(parsed.frame, { width: 1280, height: 720 });
});

test("iframe without size stores no size (the player keeps its default)", () => {
  const parsed = parseEmbedCode('<iframe src="https://player.example.com/embed/abc"></iframe>');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.frame, null);
});

test("non-https iframe sources are refused with the https message", () => {
  for (const src of [
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "http://player.example.com/embed/abc",
    "vbscript:msgbox(1)"
  ]) {
    const parsed = parseEmbedCode(`<iframe src="${src}"></iframe>`);
    assert.equal(parsed.ok, false, src);
    assert.equal(parsed.error, EMBED_NOT_HTTPS, src);
  }
});

test("provider page links become the provider's official embed URL", () => {
  const cases = [
    ["https://www.youtube.com/watch?v=0FkCtnD2uD8", "https://www.youtube.com/embed/0FkCtnD2uD8"],
    ["https://www.youtube.com/shorts/0FkCtnD2uD8", "https://www.youtube.com/embed/0FkCtnD2uD8"],
    ["https://m.youtube.com/watch?v=0FkCtnD2uD8", "https://www.youtube.com/embed/0FkCtnD2uD8"],
    ["https://youtu.be/0FkCtnD2uD8", "https://www.youtube.com/embed/0FkCtnD2uD8"],
    ["https://www.youtube-nocookie.com/embed/0FkCtnD2uD8", "https://www.youtube.com/embed/0FkCtnD2uD8"],
    ["https://vimeo.com/824804225", "https://player.vimeo.com/video/824804225"],
    ["https://player.vimeo.com/video/824804225", "https://player.vimeo.com/video/824804225"],
    ["https://dai.ly/x8m4wqr", "https://www.dailymotion.com/embed/video/x8m4wqr"],
    ["https://www.dailymotion.com/video/x8m4wqr", "https://www.dailymotion.com/embed/video/x8m4wqr"],
    ["https://streamable.com/e/4w8p", "https://streamable.com/e/4w8p"],
    ["https://x.com/SampleSite/status/1234567890123456789", "https://platform.twitter.com/embed/Tweet.html?id=1234567890123456789"],
    ["https://www.eporner.com/video-abc123/sample", "https://www.eporner.com/embed/abc123/"],
    ["https://www.iceporn.com/video/12345/sample", "https://www.iceporn.com/embed/12345"],
    ["https://videopress.com/v/AbCd1234", "https://videopress.com/embed/AbCd1234"],
    ["https://www.xvideos.com/video12345/name", "https://www.xvideos.com/embedframe/12345"]
  ];
  for (const [input, expected] of cases) {
    assert.equal(providerEmbedUrl(input), expected, input);
    const parsed = parseEmbedCode(input);
    assert.equal(parsed.ok, true, input);
    assert.equal(parsed.type, "iframe", input);
    assert.equal(parsed.url, expected, input);
  }
});

test("the provider conversion is idempotent — an embed URL parses to itself", () => {
  for (const embed of [
    "https://www.youtube.com/embed/0FkCtnD2uD8",
    "https://player.vimeo.com/video/824804225",
    "https://www.dailymotion.com/embed/video/x8m4wqr",
    "https://streamable.com/e/4w8p",
    "https://platform.twitter.com/embed/Tweet.html?id=1234567890123456789"
  ]) {
    assert.equal(providerEmbedUrl(embed), embed, embed);
    assert.equal(parseEmbedCode(embed).url, embed, embed);
  }
});

test("a plain https link that is not a provider is used as the iframe src", () => {
  const parsed = parseEmbedCode("https://player.example.com/embed/abc");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "iframe");
  assert.equal(parsed.url, "https://player.example.com/embed/abc");
});

test("junk is refused with the general message", () => {
  for (const raw of ["<b>hi</b>", "not a link", "ftp://x.example/a", "<iframe src=x>", ""]) {
    if (!raw) continue;
    const parsed = parseEmbedCode(raw);
    assert.equal(parsed.ok, false, raw);
    assert.equal(typeof parsed.error, "string", raw);
    assert.notEqual(parsed.error, "", raw);
  }
});

test("nothing malformed is ever stored — every ok parse is an inert value", () => {
  const samples = [
    "https://t.me/thenudeschannel/8252",
    '<script async src="https://telegram.org/js/telegram-widget.js?24" data-telegram-post="thenudeschannel/8252"></script>',
    '<div id="w"><script src="https://widget.example.org/embed.js" data-a="1"></script></div>',
    '<iframe src="https://player.example.com/embed/abc" width="1280" height="720"></iframe>',
    "https://www.youtube.com/watch?v=0FkCtnD2uD8"
  ];
  for (const raw of samples) {
    const parsed = parseEmbedCode(raw);
    assert.equal(parsed.ok, true, raw);
    const data = embedDataFor(parsed);
    assert.equal(data.includes("<"), false, data);
    assert.equal(data.includes(">"), false, data);
    /* What validate.js would store, then what the panel would show for it,
       then what the parser reads back — the same inert values all the way. */
    const row = {
      embed_type: parsed.type,
      embed_post: parsed.post,
      embed_url: parsed.url,
      embed_data: data
    };
    const rebuilt = embedCodeFor(row);
    const again = parseEmbedCode(rebuilt);
    assert.equal(again.ok, true, rebuilt);
    assert.equal(again.type, parsed.type, rebuilt);
    assert.equal(again.post, parsed.post, rebuilt);
    assert.equal(again.url, parsed.url, rebuilt);
  }
});

test("embedDataFor keeps integer sizes and drops junk keys", () => {
  assert.equal(embedDataFor({ ok: true, type: "iframe", frame: { width: 1280, height: 720, evil: "<x>" } }), '{"width":1280,"height":720}');
  assert.equal(embedDataFor({ ok: true, type: "telegram", post: "a/1" }), "");
  assert.equal(
    embedDataFor({ ok: true, type: "script", widget: { attrs: { "data-b": "2", "data-a": "1", bad: "x" }, container: "w" } }),
    '{"attrs":{"data-a":"1","data-b":"2"},"container":"w"}'
  );
});

test("embedCodeFor rebuilds the snippet the edit box shows from stored rows", () => {
  assert.equal(embedCodeFor({ embed_type: "telegram", embed_post: "thenudeschannel/8252" }), "https://t.me/thenudeschannel/8252");
  assert.equal(embedCodeFor({ embed_type: "iframe", embed_url: "https://www.youtube.com/embed/0FkCtnD2uD8" }), "https://www.youtube.com/embed/0FkCtnD2uD8");
  assert.equal(
    embedCodeFor({
      embed_type: "script",
      embed_url: "https://widget.example.org/embed.js",
      embed_data: '{"attrs":{"data-a":"1"},"container":"w"}'
    }),
    '<div id="w">\n  <script src="https://widget.example.org/embed.js" data-a="1"><\/script>\n</div>'
  );
});

test("embedPreview names what was detected", () => {
  assert.match(embedPreview({ embed_type: "telegram", embed_post: "thenudeschannel/8252" }), /thenudeschannel\/8252/);
  assert.match(embedPreview({ embed_type: "iframe", embed_url: "https://player.example.com/embed/abc" }), /player\.example\.com/);
  assert.match(embedPreview({ embed_type: "script", embed_url: "https://widget.example.org/embed.js" }), /widget\.example\.org/);
});

test("cleanEmbedType knows the three kinds and nothing else", () => {
  assert.equal(cleanEmbedType("telegram"), "telegram");
  assert.equal(cleanEmbedType("iframe"), "iframe");
  assert.equal(cleanEmbedType("script"), "script");
  assert.equal(cleanEmbedType("evil"), "");
});
