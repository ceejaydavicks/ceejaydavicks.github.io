import test from "node:test";
import assert from "node:assert/strict";
import { validateVideoInput } from "../_lib/validate.js";
import { parseEmbedCode } from "../_lib/embed-code.js";

/* The five embeds of the admin acceptance test, pushed through the REAL save
   validation, so "stored as parsed data" is checked at the exact function that
   writes the columns. */

test("a YouTube page link saves as the official embed URL, no markup", () => {
  const out = validateVideoInput({
    title: "Test YouTube",
    embed_code: "https://www.youtube.com/watch?v=0FkCtnD2uD8",
    duration: "10 min"
  });
  assert.ok(out.values, out.error);
  assert.equal(out.values.embed_type, "iframe");
  assert.equal(out.values.embed_url, "https://www.youtube.com/embed/0FkCtnD2uD8");
  assert.equal(out.values.embed_post, "");
  assert.equal(out.values.embed_data, "");
  assert.equal(out.values.video_url, "");
});

test("a Vimeo page link saves as the official embed URL, no markup", () => {
  const out = validateVideoInput({
    title: "Test Vimeo",
    embed_code: "https://vimeo.com/824804225",
    duration: "10 min"
  });
  assert.ok(out.values, out.error);
  assert.equal(out.values.embed_type, "iframe");
  assert.equal(out.values.embed_url, "https://player.vimeo.com/video/824804225");
});

test("generic iframe code saves only the https src and integer size", () => {
  const out = validateVideoInput({
    title: "Test iframe",
    embed_code:
      '<iframe src="https://player.example.com/embed/abc?x=1&amp;y=2" width="1280" height="720" scrolling="no" allowfullscreen></iframe>',
    duration: "10 min"
  });
  assert.ok(out.values, out.error);
  assert.equal(out.values.embed_type, "iframe");
  assert.equal(out.values.embed_url, "https://player.example.com/embed/abc?x=1&y=2");
  assert.equal(out.values.embed_data, '{"width":1280,"height":720}');
  /* The markup itself is gone from every stored column. */
  for (const value of Object.values(out.values)) {
    assert.equal(String(value).includes("<iframe"), false);
    assert.equal(String(value).includes("allowfullscreen"), false);
  }
});

test("a Telegram widget code saves the post reference, never the tag", () => {
  const out = validateVideoInput({
    title: "Test Telegram",
    embed_code:
      '<script async src="https://telegram.org/js/telegram-widget.js?24" data-telegram-post="thenudeschannel/8252" data-width="100%"></script>',
    duration: "10 min"
  });
  assert.ok(out.values, out.error);
  assert.equal(out.values.embed_type, "telegram");
  assert.equal(out.values.embed_post, "thenudeschannel/8252");
  assert.equal(out.values.embed_url, "");
  assert.equal(JSON.stringify(out.values).includes("<script"), false);
});

test("a script widget saves only loader, data-* and container", () => {
  const out = validateVideoInput({
    title: "Test widget",
    embed_code:
      '<div id="my-widget"><script async src="https://widget.example.org/embed.js" data-code="abc" data-theme="dark"></script></div>',
    duration: "10 min"
  });
  assert.ok(out.values, out.error);
  assert.equal(out.values.embed_type, "script");
  assert.equal(out.values.embed_url, "https://widget.example.org/embed.js");
  const data = JSON.parse(out.values.embed_data);
  assert.deepEqual(data, { attrs: { "data-code": "abc", "data-theme": "dark" }, container: "my-widget" });
  assert.equal(JSON.stringify(out.values).includes("<script"), false);
});

test("the same Telegram post pasted as a link and as a widget code stores one source", () => {
  const link = validateVideoInput({
    title: "T",
    embed_code: "https://t.me/thenudeschannel/8252",
    duration: "10 min"
  });
  const widget = validateVideoInput({
    title: "T",
    embed_code:
      '<script async src="https://telegram.org/js/telegram-widget.js?24" data-telegram-post="thenudeschannel/8252"></script>',
    duration: "10 min"
  });
  assert.deepEqual(
    { type: link.values.embed_type, post: link.values.embed_post, url: link.values.embed_url },
    { type: widget.values.embed_type, post: widget.values.embed_post, url: widget.values.embed_url }
  );
});

test("a video URL and an embed together are refused", () => {
  const out = validateVideoInput({
    title: "Both",
    video_url: "https://cdn.example.com/a.mp4",
    embed_code: "https://www.youtube.com/watch?v=0FkCtnD2uD8",
    duration: "10 min"
  });
  assert.ok(out.error);
});

test("dangerous embeds are refused with a clear reason, nothing stored", () => {
  for (const embed_code of [
    "<script>alert(1)</script>",
    '<script src="https://widget.example.org/e.js">alert(1)</script>',
    '<iframe src="javascript:alert(1)"></iframe>',
    '<iframe src="http://player.example.com/embed/abc"></iframe>',
    '<div id="w"><script src="http://widget.example.org/e.js"></script></div>',
    '<div id="w"><script src="https://widget.example.org/e.js" onmouseover="steal()"></script></div>',
    "<b>hello</b>"
  ]) {
    const out = validateVideoInput({ title: "Bad", embed_code, duration: "10 min" });
    assert.ok(out.error, embed_code);
    assert.notEqual(out.error, "", embed_code);
  }
});

test("a plain pasted .mp4 link saves with no embed columns touched", () => {
  const out = validateVideoInput({
    title: "Test mp4",
    video_url: "https://cdn.videy.co/v1/stream/abc123.mp4",
    duration: "1 min"
  });
  assert.ok(out.values, out.error);
  assert.equal(out.values.video_url, "https://cdn.videy.co/v1/stream/abc123.mp4");
  assert.equal(out.values.embed_type, "");
  assert.equal(out.values.embed_url, "");
  assert.equal(out.values.embed_post, "");
});

test("re-saving a row never resurrects raw markup — embed_code is re-parsed to the same values", () => {
  const first = validateVideoInput({
    title: "Widget",
    embed_code:
      '<div id="my-widget"><script async src="https://widget.example.org/embed.js" data-code="abc"></script></div>',
    duration: "10 min"
  });
  /* What the edit box shows on reopen (embedCodeFor) is fed straight back. */
  const shown = `<div id="my-widget">\n  <script src="https://widget.example.org/embed.js" data-code="abc"><\/script>\n</div>`;
  const second = validateVideoInput({ title: "Widget", embed_code: shown, duration: "10 min" });
  assert.equal(second.values.embed_type, first.values.embed_type);
  assert.equal(second.values.embed_url, first.values.embed_url);
  assert.equal(second.values.embed_data, first.values.embed_data);
  assert.equal(parseEmbedCode(shown).ok, true);
});
