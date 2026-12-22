import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/* These tests drive the REAL shipped code: the pure core of
   assets/smart-link.js is extracted between its two markers and run against
   fake DOM/storage objects. The module boots against `window` on import, so
   the file itself is never imported (the same rule as assets/watch.js). */

const source = readFileSync(new URL("../../assets/smart-link.js", import.meta.url), "utf8");
const start = source.indexOf("/* ---- 8<---- smart-link-core-start");
const end = source.indexOf("/* ---- 8<---- smart-link-core-end");
assert.ok(start >= 0 && end > start, "smart-link.js core markers must exist");

const core = new Function(
  `${source.slice(start, end)}
  return { TRIGGER_SELECTOR, STORAGE_KEY, isBot, newState, readConfig, isCardTap, withinThrottle, holdsFirstPop, makeClickHandler };`
)();

/* A fake event target: closest() matches the trigger selectors only for
   elements that stand for a card or a play button. */
function target(match) {
  return {
    closest(selector) {
      return match && selector === core.TRIGGER_SELECTOR ? {} : null;
    }
  };
}

function harness({ config, minutes = 0, url = "https://bootymansion.com/terms.html", storage = new Map() } = {}) {
  const calls = { open: [], focus: 0, removed: 0, released: 0 };
  const state = core.newState();
  state.config = config === undefined ? { url, minutes } : config;
  let now = 1000000;
  const handler = core.makeClickHandler({
    state,
    now: () => now,
    lastShown: () => Number(storage.get("last")) || 0,
    markShown: (value) => storage.set("last", String(value)),
    gateUp: () => Boolean(harness.gateUp),
    open: (...args) => calls.open.push(args),
    focus: () => { calls.focus += 1; },
    remove: () => { calls.removed += 1; },
    releaseOthers: () => { calls.released += 1; }
  });
  return {
    calls,
    state,
    handler,
    storage,
    tap(match = true, button = 0) {
      handler({ button, target: target(match) });
    },
    setNow(value) { now = value; }
  };
}
harness.gateUp = false;

test("the first tap on a video card opens the link in a new tab and keeps the page", () => {
  const h = harness();
  h.tap();
  assert.deepEqual(h.calls.open, [["https://bootymansion.com/terms.html", "_blank", "noopener,noreferrer"]]);
  assert.equal(h.calls.focus, 1);
  assert.equal(h.state.fired, true);
  /* minutes 0: once per page, and the listener is removed after firing. */
  assert.equal(h.calls.removed, 1);
});

test("a second tap on the same page does nothing", () => {
  const h = harness();
  h.tap();
  h.tap();
  h.tap();
  assert.equal(h.calls.open.length, 1);
});

test("taps on the top bar, menu, chips, search, share, Telegram or Live chat never trigger", () => {
  const h = harness();
  for (let i = 0; i < 6; i += 1) h.tap(false);
  assert.equal(h.calls.open.length, 0);
  assert.equal(h.state.fired, false);
});

test("right-clicks and middle-clicks never trigger", () => {
  const h = harness();
  h.tap(true, 2);
  h.tap(true, 1);
  assert.equal(h.calls.open.length, 0);
});

test("nothing fires while the age gate is up", () => {
  harness.gateUp = true;
  const h = harness();
  h.tap();
  assert.equal(h.calls.open.length, 0);
  harness.gateUp = false;
});

test("an empty or disabled setting never opens anything", () => {
  const h = harness({ config: null });
  h.tap();
  assert.equal(h.calls.open.length, 0);
  /* readConfig is the gate both here and on the site: nothing invalid ever
     reaches the handler's state. */
  assert.equal(core.readConfig({}), null);
  assert.equal(core.readConfig({ smartLink: { enabled: false, url: "https://bootymansion.com/x", minutes: 0 } }), null);
  assert.equal(core.readConfig({ smartLink: { enabled: true, url: "http://bootymansion.com/x", minutes: 0 } }), null);
  assert.equal(core.readConfig({ smartLink: { enabled: true, url: "javascript:alert(1)", minutes: 0 } }), null);
  assert.equal(core.readConfig({ smartLink: { enabled: true, url: "", minutes: 0 } }), null);
  assert.deepEqual(
    core.readConfig({ smartLink: { enabled: true, url: "https://bootymansion.com/x", minutes: 12 } }),
    { url: "https://bootymansion.com/x", minutes: 12 }
  );
});

test("with minutes above 0, a new pop-up waits for the timer — across page loads", () => {
  const storage = new Map();
  const first = harness({ minutes: 5, storage });
  first.tap();
  assert.equal(first.calls.open.length, 1);
  /* Fired with minutes above 0: the listener stays (per spec). */
  assert.equal(first.calls.removed, 0);

  /* A NEW page load 2 minutes later: throttled — no pop, nothing burnt. */
  const second = harness({ minutes: 5, storage });
  second.setNow(1000000 + 2 * 60000);
  second.tap();
  assert.equal(second.calls.open.length, 0);
  assert.equal(second.state.fired, false);

  /* 6 minutes after the first pop, the tap fires. */
  second.setNow(1000000 + 6 * 60000);
  second.tap();
  assert.equal(second.calls.open.length, 1);
});

test("minutes 0 gives each page load its own single chance", () => {
  const storage = new Map();
  const first = harness({ minutes: 0, storage });
  first.tap();
  const second = harness({ minutes: 0, storage });
  second.tap();
  assert.equal(second.calls.open.length, 1);
});

test("the smart link holds the first pop and hands the popunder back only after it fires", () => {
  const h = harness();
  /* Armed and due: ads.js must NOT load the popunder yet. */
  assert.equal(core.holdsFirstPop(h.state, 0, 1000000), true);
  h.tap();
  /* The pop used: the popunder is released exactly then — its script can only
     load after this click, so it can never compete for this gesture. */
  assert.equal(h.calls.open.length, 1);
  assert.equal(h.calls.released, 1);
  assert.equal(core.holdsFirstPop(h.state, 1000000, 1000000), false);
  /* A second tap releases nothing again. */
  h.tap();
  assert.equal(h.calls.released, 1);
});

test("a throttled tap waives its pop to the popunder but keeps the page's later chance", () => {
  const storage = new Map();
  storage.set("last", String(1000000));
  const h = harness({ minutes: 5, storage });
  h.setNow(1000000 + 60000);
  h.tap();
  /* No pop now — and the hold is released so the popunder can work. */
  assert.equal(h.calls.open.length, 0);
  assert.equal(h.calls.released, 1);
  assert.equal(core.holdsFirstPop(h.state, 1000000, 1000000 + 60000), false);
  assert.equal(h.state.fired, false);
  /* Once the window has passed, the page can still pop. */
  h.setNow(1000000 + 6 * 60000);
  h.tap();
  assert.equal(h.calls.open.length, 1);
});

test("during the minutes cooldown nothing is held — the popunder is normal from page load", () => {
  /* This is the bug the live site showed: with minutes set, pages loaded
     during the cooldown must NOT hold the popunder (the link cannot pop
     anyway), or the popunder never does its normal job. */
  const state = core.newState();
  state.config = { url: "https://bootymansion.com/x", minutes: 1 };
  const last = 1000000;
  /* 30 seconds after the last pop: inside the 1-minute cooldown. */
  assert.equal(core.holdsFirstPop(state, last, last + 30000), false);
  /* A fresh visit with no pop yet: held. */
  assert.equal(core.holdsFirstPop(state, 0, 1000000), true);
  /* Cooldown passed: the link is due again and takes priority back. */
  assert.equal(core.holdsFirstPop(state, last, last + 61000), true);
});

test("when no smart link is active nothing holds the popunder", () => {
  const off = core.newState();
  assert.equal(core.holdsFirstPop(off, 0, 0), false);
  const configured = core.newState();
  configured.config = { url: "https://bootymansion.com/x", minutes: 0 };
  assert.equal(core.holdsFirstPop(configured, 0, 0), true);
  configured.fired = true;
  assert.equal(core.holdsFirstPop(configured, 0, 0), false);
});

test("a blocked pop-up (null return) or a throwing window.open is ignored silently", () => {
  const state = core.newState();
  state.config = { url: "https://bootymansion.com/terms.html", minutes: 0 };
  const handler = core.makeClickHandler({
    state,
    now: () => 1,
    lastShown: () => 0,
    markShown: () => {},
    gateUp: () => false,
    open: () => { throw new Error("blocked"); },
    focus: () => { throw new Error("no"); },
    remove: () => {}
  });
  handler({ button: 0, target: target(true) });
  /* No exception escaped, the flag is set, and the page keeps working. */
  assert.equal(state.fired, true);
});

test("crawler user agents are recognised", () => {
  assert.equal(core.isBot("Mozilla/5.0 (compatible; Googlebot/2.1)"), true);
  assert.equal(core.isBot("Mozilla/5.0 (compatible; bingbot/2.0)"), true);
  assert.equal(core.isBot("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36"), false);
});

test("storage errors never break the handler", () => {
  const state = core.newState();
  state.config = { url: "https://bootymansion.com/terms.html", minutes: 5 };
  const handler = core.makeClickHandler({
    state,
    now: () => 5,
    lastShown: () => { throw new Error("denied"); },
    markShown: () => { throw new Error("denied"); },
    gateUp: () => false,
    open: () => null,
    focus: () => {},
    remove: () => {}
  });
  handler({ button: 0, target: target(true) });
  assert.equal(state.fired, true);
});

/* ---- integration wiring -------------------------------------------------- */

test("the site hands the settings over and loads the module on both shells", () => {
  const adsJs = readFileSync(new URL("../../assets/ads.js", import.meta.url), "utf8");
  assert.match(adsJs, /SmartDirectLink\.apply\(settings\)/);
  /* Ordering matters: the hand-off must arm the hold BEFORE setAds mounts the
     popunder, or the popunder would load first and race the first pop. */
  assert.ok(
    adsJs.indexOf("SmartDirectLink.apply(settings)") < adsJs.indexOf("setAds(settings.ads)"),
    "the SmartDirectLink hand-off must run before setAds in apply"
  );
  /* The popunder respects the hold and is released after the first pop. */
  assert.match(adsJs, /holdsFirstPop/);
  assert.match(adsJs, /releasePopunder/);
  const indexHtml = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const watchHtml = readFileSync(new URL("../../watch/index.html", import.meta.url), "utf8");
  assert.match(indexHtml, /src="\/assets\/smart-link\.js"/);
  assert.match(watchHtml, /src="\/assets\/smart-link\.js"/);
  const assetVersion = readFileSync(new URL("../../functions/_lib/asset-version.js", import.meta.url), "utf8");
  assert.match(assetVersion, /"\/assets\/smart-link\.js"/);
});

test("the module renders nothing and never touches the tap's own action", () => {
  /* Invisible by construction: no element is ever created — no banner, no
     button, no overlay, no transparent layer. */
  assert.equal(/createElement|insertAdjacentHTML|innerHTML|appendChild|document\.body\./.test(source), false);
  /* The tap must do exactly what it always did: the handler never cancels or
     stops the event. */
  assert.equal(/preventDefault|stopPropagation|stopImmediatePropagation/.test(source), false);
  /* No timers, no polling, no fetch of its own. */
  assert.equal(/setTimeout|setInterval|requestAnimationFrame|fetch\(/.test(source), false);
});

test("no ad-network link or domain is hardcoded in the shipped module", () => {
  /* No full domain (of mine or any network) is ever a link target here — the
     only domain-shaped string allowed is none at all. The first-party
     storage-key namespace ("bootymansion.…", same as every other key this code
     uses) is not a link. */
  assert.equal(/bootymansion\.com|adsterra|example\.com|popads|trafficjunky|exoclick/i.test(source), false);
  /* Only the protocol check mentions https — never an address. */
  assert.equal(/https:\/\/[^/"']*\./i.test(source), false);
});
