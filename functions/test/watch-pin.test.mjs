/* THE WATCH PAGE'S PINNED PLAYER — the same at every width.
   ----------------------------------------------------------------------------
   The phone layout pinned the player and the desktop layout did not, because the
   `position:sticky` rule lived inside `@media (max-width:767px)`. These tests
   pin the fix down so it cannot drift back:

     1. the wrapper is sticky in the BASE rule, not in a media query;
     2. it has top:0, a z-index above the cards and an opaque background;
     3. the phone block does not re-declare (and so cannot override) it;
     4. from 768px up the player is capped at ~45% of the viewport height;
     5. the phone's own height is untouched;
     6. nothing in the ancestors creates a scroll container or a transform,
        which is what silently breaks `position:sticky`;
     7. no JavaScript is involved in pinning.
   ========================================================================== */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ROOT = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), "utf8");

const watchCss = () => read("assets/watch.css");
const siteCss = () => read("assets/site.css");

function ruleFor(css, selector) {
  /* The minified sheet: one rule per selector, no nesting. */
  const pattern = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\{([^}]*)\\}");
  const match = pattern.exec(css);
  return match ? match[1] : "";
}

test("the player wrapper is pinned by the base rule, for every width", () => {
  const css = watchCss();
  const base = ruleFor(css, ".watch__player-wrap");
  assert.ok(base, "there must be a .watch__player-wrap rule");
  assert.match(base, /position:sticky/, "sticky, not relative");
  assert.match(base, /top:0/, "flush with the top of the viewport");
  assert.match(base, /z-index:30/, "above the related cards");
  assert.match(base, /background:var\(--bg\)/, "an opaque background: cards must not show through");

  /* The rule must not live inside a media query. Everything before the first
     @media is unconditional; anything after it is not, so a sticky declared
     after `@media(min-width` would only apply up there. */
  const firstMedia = css.indexOf("@media");
  const baseRuleAt = css.indexOf(".watch__player-wrap{position:sticky");
  assert.ok(baseRuleAt > -1, "the sticky rule exists");
  assert.ok(firstMedia === -1 || baseRuleAt < firstMedia, "the sticky rule is outside every media query");
});

test("the phone block does not re-declare the pin (one source of truth)", () => {
  const css = watchCss();
  const phone = /@media\(max-width:767px\)\{([\s\S]*?)\}\s*(?:@media|$)/.exec(css);
  assert.ok(phone, "the phone block exists");
  assert.doesNotMatch(phone[1], /\.watch__player-wrap\{/, "no second sticky rule to drift out of sync");
  /* The phone's own player height is left exactly as it was. */
  assert.match(phone[1], /\.watch__player\{max-height:62vh;\}/, "phone height unchanged");
});

test("from 768px up the pinned player never covers more than about 45% of the screen", () => {
  const css = watchCss();
  const wide = /@media\(min-width:768px\)\{([\s\S]*?)\}\s*(?:@media|$)/.exec(css);
  assert.ok(wide, "the wide block exists");
  assert.match(wide[1], /\.watch__player\{max-height:min\(45vh,720px\);\}/,
    "capped at 45vh (and centred by the base rule's margin-inline:auto)");
  /* The video keeps its own shape inside the frame, with the blurred backdrop
     filling whatever is left over — that is what object-fit does. */
  const frame = ruleFor(siteCss(), ".video-frame>video");
  assert.match(frame, /object-fit:contain/, "the video is contained, never stretched");
  assert.match(ruleFor(siteCss(), ".video-frame__blur"), /object-fit:cover/, "the backdrop fills the sides");
});

test("no ancestor of the player creates a scroll container or a transform", () => {
  const css = siteCss();
  /* `position:sticky` silently stops working inside any ancestor with
     overflow:hidden/auto/scroll, a transform, a filter, a containment or a
     height-clipped flex/grid track. The watch page's chain is
     body > main#main.shell.watch > .watch__player-wrap. */
  for (const selector of ["html", "body", "#main", ".shell", ".watch"]) {
    const rule = ruleFor(css, selector);
    assert.doesNotMatch(rule, /overflow\s*:\s*(hidden|auto|scroll|clip)/, `${selector} must not clip`);
    assert.doesNotMatch(rule, /(^|;)\s*(transform|filter|perspective|contain)\s*:/, `${selector} must not transform`);
  }
  /* The one overflow:hidden on the gate is lock-state only, and it is gone the
     moment the visitor is in. */
  const gate = /html\.age-locked body\{([^}]*)\}/.exec(css);
  assert.ok(gate && /overflow:hidden/.test(gate[1]), "the age gate still locks the page while it is up");
  assert.ok(!/html\.age-locked body\{[^}]*\}/.test(ruleFor(css, "body")), "and only while it is up");
});

test("pinning uses no JavaScript", () => {
  const watch = read("assets/watch.js");
  assert.doesNotMatch(watch, /position\s*=\s*["']?(sticky|fixed)/i, "no JS positioning");
  assert.doesNotMatch(watch, /is-pinned|playerWrap|player-wrap/, "no JS class or element toggling for the pin");
  /* The only scroll listener on the page is the related list's loader. */
  const scrolls = watch.match(/addEventListener\("scroll"/g) || [];
  assert.equal(scrolls.length, 1, "one scroll listener, for 'More like this'");
});
