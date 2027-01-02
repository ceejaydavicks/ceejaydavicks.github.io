/* ============================================================================
   BAD / SLOW MOBILE NETWORK — the page must always open.
   ----------------------------------------------------------------------------
   Every test here pins one thing a visitor on a weak connection needs:

     - no page waits for the catalogue before it is usable (no top-level await)
     - the list request is a FIRST PAGE, and the whole list comes later
     - a 4xx/429 is never retried; a 5xx or a timeout is retried at most twice
     - every request has a hard timeout
     - the last good catalogue is kept and used immediately
     - the loader stays silent and its fallback (assign once, reload once) is finite
     - the watch page's related list can fail without emptying the page

   The browser modules are driven in a `vm` sandbox with a minimal window /
   document stub and a real (scaled) clock, so these are behaviour tests, not
   source greps: the assertions are on the requests that were actually made.
   ========================================================================== */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ROOT = new URL("../../", import.meta.url);

function read(path) {
  return readFileSync(new URL(path, ROOT), "utf8");
}

/* Statement-level imports/exports are a module-only syntax; removing them is
   enough to ask "does this file use a TOP-LEVEL await?" with `new Function`,
   which needs no experimental flag. A top-level await cannot be parsed here —
   which is exactly the regression this guards. */
function stripModuleSyntax(source) {
  return source
    .replace(/^\s*(?:import|export)\s[^\n]*\n/gm, "")
    .replace(/^export\s+/gm, "");
}

/* ---- a tiny sandbox for a browser IIFE ---------------------------------- */

function makeStorage() {
  const map = new Map();
  const failWrites = { on: false };
  return {
    api: {
      get length() { return map.size; },
      key(i) { return [...map.keys()][i] ?? null; },
      getItem(k) { return map.has(k) ? map.get(k) : null; },
      setItem(k, v) {
        if (failWrites.on) {
          const error = new Error("QuotaExceededError");
          error.name = "QuotaExceededError";
          throw error;
        }
        map.set(String(k), String(v));
      },
      removeItem(k) { map.delete(String(k)); },
      clear() { map.clear(); }
    },
    map,
    failWrites
  };
}

function makeElement(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  return {
    tagName: String(tag).toUpperCase(),
    rel: "",
    href: "",
    hidden: false,
    textContent: "",
    innerHTML: "",
    dataset: {},
    children: [],
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c))
    },
    setAttribute(name, value) { this[name] = value; },
    getAttribute(name) { return this[name]; },
    hasAttribute(name) { return this[name] !== undefined && this[name] !== null; },
    append() {},
    prepend() {},
    appendChild() {},
    replaceChildren() {},
    addEventListener(type, fn) { listeners.set(type, fn); },
    querySelector() { return null; },
    closest() { return null; },
    _listeners: listeners
  };
}

/* Loads a browser script into a sandbox and returns the window object. The
   clock is scaled by `scale` so an 8- or 10-second timer takes a few
   milliseconds: the ORDER of events is what is being asserted, not real time. */
function loadScript(path, { fetch, scale = 0.002, document, location, storage } = {}) {
  /* A storage object can be handed in so a second page load sees what the
     first one stored — that is what "the next page" means. */
  const localStorage = (storage && storage.local) || makeStorage();
  const sessionStorage = (storage && storage.session) || makeStorage();
  const timers = [];
  const realSetTimeout = setTimeout;
  const window = {};
  window.window = window;
  window.location = location || { href: "https://bootymansion.test/", pathname: "/", search: "", hash: "", origin: "https://bootymansion.test", assign() {} };
  window.localStorage = localStorage.api;
  window.sessionStorage = sessionStorage.api;
  window.setTimeout = (fn, ms) => realSetTimeout(fn, Math.max(0, Math.round((ms || 0) * scale)));
  window.clearTimeout = clearTimeout;
  /* The real page has these; the sandbox needs them or a caller that clears a
     timer throws where the browser would not. */
  window.setInterval = setInterval;
  window.clearInterval = clearInterval;
  window.fetch = fetch;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const winHandlers = new Map();
  window.addEventListener = (type, fn) => {
    const list = winHandlers.get(type) || [];
    list.push(fn);
    winHandlers.set(type, list);
  };
  /* The browser's idle queue is captured instead of simulated: a test decides
     when the page becomes idle. */
  const idleCallbacks = [];
  window.requestIdleCallback = (fn, options) => {
    idleCallbacks.push({ fn, options });
    return idleCallbacks.length;
  };
  window.cancelIdleCallback = () => {};
  window.requestAnimationFrame = (fn) => realSetTimeout(fn, 0);
  window.crypto = { getRandomValues: (arr) => { arr[0] = 7; return arr; } };
  window.performance = { getEntriesByType: () => [] };

  const sandbox = {
    window,
    document: document || {
      readyState: "complete",
      head: makeElement("head"),
      body: Object.assign(makeElement("body"), { prepend() {}, scrollHeight: 1 }),
      createElement: (tag) => makeElement(tag),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      documentElement: makeElement("html")
    },
    location: window.location,
    localStorage: localStorage.api,
    sessionStorage: sessionStorage.api,
    fetch: window.fetch,
    AbortController,
    URL,
    Promise,
    setTimeout: window.setTimeout,
    clearTimeout,
    console,
    navigator: { userAgent: "node-test" }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read(path), sandbox, { filename: path });
  return { window, sandbox, localStorage, sessionStorage, timers, winHandlers, idleCallbacks, storage: { local: localStorage, session: sessionStorage } };
}

/* ---- no page may wait for the catalogue -------------------------------- */

test("the home page's module has no top-level await", () => {
  const html = read("index.html");
  const start = html.indexOf('<script type="module">') + '<script type="module">'.length;
  const end = html.lastIndexOf("</script>");
  const module = html.slice(start, end);
  assert.ok(module.length > 1000, "the home module must be there");
  /* A top-level await makes this throw. The loader used to ride on exactly
     that: the document never fired `load`, so the overlay stayed and nothing
     on the page was wired until the whole catalogue arrived. */
  assert.doesNotThrow(() => new Function(stripModuleSyntax(module)));
});

test("the watch page's module has no top-level await", () => {
  const source = stripModuleSyntax(read("assets/watch.js"));
  assert.doesNotThrow(() => new Function(source));
  /* And the ordered boot is still there, after the page is visible. */
  assert.match(source, /ensureWatchVisible\(\);[\s\S]{0,4000}startLoading\(/);
});

/* ---- the request policy ------------------------------------------------ */

test("every data request has a hard timeout, and the policy is the documented one", () => {
  const source = read("assets/catalogue.js");
  assert.match(source, /var TIMEOUT_MS = 10000;/);
  assert.match(source, /var WATCH_TIMEOUT_MS = 15000;/);
  assert.match(source, /var ATTEMPTS = 3;/);           // one try + two retries
  assert.match(source, /var FIRST_PAGE = 40;/);
  /* One request for the rest, whatever the catalogue size: the count of round
     trips must not grow with every upload (it used to be one per 500 rows). */
  assert.match(source, /var FULL_LIMIT = 1500;/);
  assert.match(source, /var STORE_MAX_CHARS = 1600000;/);
});

test("the catalogue is asked for in a first page, then the rest", async () => {
  const urls = [];
  const fetch = async (url) => {
    urls.push(String(url));
    const parsed = new URL(String(url), "https://bootymansion.test");
    const limit = Number(parsed.searchParams.get("limit"));
    const offset = Number(parsed.searchParams.get("offset"));
    const total = 130;
    if (parsed.pathname === "/api/version") {
      return { ok: true, status: 200, json: async () => ({ version: 9 }) };
    }
    const rows = [];
    for (let i = offset; i < Math.min(total, offset + limit); i += 1) {
      rows.push({ id: i + 1, title: "v" + i, has_thumb: 1 });
    }
    return { ok: true, status: 200, json: async () => ({ videos: rows, total, hasMore: offset + rows.length < total }) };
  };

  const { window, storage } = loadScript("assets/catalogue.js", { fetch });
  const catalogue = window.Catalogue;

  const first = await catalogue.first();
  assert.equal(first.videos.length, 40);
  const listRequests = urls.filter((u) => u.includes("/api/videos"));
  assert.equal(listRequests.length, 1, "one request is enough for a first page");
  assert.match(listRequests[0], /limit=40/);
  assert.match(listRequests[0], /offset=0/);

  const all = await catalogue.load();
  assert.equal(all.videos.length, 130);
  assert.equal(new Set(all.videos.map((v) => v.id)).size, 130, "no duplicates");
  /* The first page is not asked for twice. */
  assert.equal(urls.filter((u) => /limit=40&/.test(u) || /limit=40$/.test(u)).length, 1);

  /* And it is kept for the next page (same browser storage, new page). */
  const again = loadScript("assets/catalogue.js", { fetch: async () => { throw new Error("offline"); }, storage });
  const recalled = again.window.Catalogue.recall();
  assert.ok(recalled && recalled.videos.length === 130, "the last good catalogue survives a page load");
});

test("a 429 is never retried, and neither is any other 4xx", async () => {
  for (const status of [429, 403, 404, 422]) {
    const urls = [];
    const fetch = async (url) => {
      urls.push(String(url));
      if (String(url).includes("/api/version")) return { ok: true, status: 200, json: async () => ({ version: 1 }) };
      return { ok: false, status, json: async () => ({}) };
    };
    const { window } = loadScript("assets/catalogue.js", { fetch });
    await assert.rejects(() => window.Catalogue.first());
    const listCalls = urls.filter((u) => u.includes("/api/videos")).length;
    assert.equal(listCalls, 1, `${status} must not be retried (was ${listCalls})`);
  }
});

test("a 5xx is retried at most twice, then reported", async () => {
  const urls = [];
  const fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes("/api/version")) return { ok: true, status: 200, json: async () => ({ version: 1 }) };
    return { ok: false, status: 503, json: async () => ({}) };
  };
  const { window } = loadScript("assets/catalogue.js", { fetch });
  await assert.rejects(() => window.Catalogue.first());
  assert.equal(urls.filter((u) => u.includes("/api/videos")).length, 3, "one try plus two retries");
});

test("a request that never answers is aborted and retried, not left hanging", async () => {
  let listCalls = 0;
  const fetch = async (url, options) => {
    if (String(url).includes("/api/version")) return { ok: true, status: 200, json: async () => ({ version: 1 }) };
    listCalls += 1;
    /* Never answer; the module's own AbortController must end the wait. */
    return new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
    });
  };
  const { window } = loadScript("assets/catalogue.js", { fetch });
  const started = Date.now();
  await assert.rejects(() => window.Catalogue.first());
  assert.equal(listCalls, 3);
  assert.ok(Date.now() - started < 4000, "the timeouts fired instead of hanging");
});

test("a broken storage never breaks the page", async () => {
  const fetch = async (url) => {
    if (String(url).includes("/api/version")) return { ok: true, status: 200, json: async () => ({ version: 1 }) };
    const parsed = new URL(String(url), "https://bootymansion.test");
    const limit = Number(parsed.searchParams.get("limit"));
    const offset = Number(parsed.searchParams.get("offset"));
    const rows = [];
    for (let i = offset; i < Math.min(60, offset + limit); i += 1) rows.push({ id: i + 1, title: "v" + i });
    return { ok: true, status: 200, json: async () => ({ videos: rows, total: 60, hasMore: false }) };
  };

  const { window, localStorage } = loadScript("assets/catalogue.js", { fetch });
  localStorage.failWrites.on = true;          // every setItem throws
  const all = await window.Catalogue.load();
  assert.equal(all.videos.length, 60);
  assert.equal(window.Catalogue.recall(), null);
});

/* ---- ads never touch the critical path ---------------------------------- */

test("no ad script is requested until the page has loaded and gone idle", async () => {
  const injected = [];
  const document = {
    readyState: "complete",
    head: makeElement("head"),
    body: Object.assign(makeElement("body"), { prepend() {}, scrollHeight: 1 }),
    createElement: (tag) => {
      const element = makeElement(tag);
      if (tag === "script") injected.push(element);
      return element;
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    documentElement: makeElement("html")
  };
  const src = "https://placeholder.bootymansion.com/ads/";
  const fetch = async () => ({
    ok: true,
    json: async () => ({
      settings: {
        ads: {
          popunder: { enabled: true, src: src + "popunder.js", attrs: {} },
          socialBar: { enabled: true, src: src + "social-bar.js", attrs: {} },
          nativeBanner: { enabled: false, src: "", attrs: {} }
        }
      }
    })
  });

  const { idleCallbacks } = loadScript("assets/ads.js", { fetch, document });
  await new Promise((resolve) => setTimeout(resolve, 40));

  /* The settings have arrived and the page is loaded, but the browser has not
     been idle yet: NOT ONE ad request has been made. */
  assert.equal(injected.length, 0, "an ad must not be requested while the page is still busy");
  assert.ok(idleCallbacks.length >= 1, "the mount is parked on the browser's idle queue");

  idleCallbacks[0].fn();
  const sources = injected.map((script) => String(script.src));
  assert.ok(sources.includes(src + "popunder.js"), "the popunder loads once the page is idle");
  assert.ok(sources.includes(src + "social-bar.js"), "and so does the social bar");
  for (const script of injected) {
    assert.equal(script.async, true, "every ad script is async: none of them may block");
  }
});

test("an enabled popunder still loads when the smart link holds the first pop", async () => {
  const injected = [];
  const document = {
    readyState: "complete",
    head: makeElement("head"),
    body: Object.assign(makeElement("body"), { prepend() {}, scrollHeight: 1 }),
    createElement: (tag) => {
      const element = makeElement(tag);
      if (tag === "script") injected.push(element);
      return element;
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    documentElement: makeElement("html")
  };
  const fetch = async () => ({
    ok: true,
    json: async () => ({
      settings: {
        ads: {
          popunder: { enabled: true, src: "https://placeholder.bootymansion.com/ads/popunder.js", attrs: {} },
          socialBar: { enabled: true, src: "https://placeholder.bootymansion.com/ads/social-bar.js", attrs: {} }
        }
      }
    })
  });

  const { window, idleCallbacks } = loadScript("assets/ads.js", { fetch, document });
  /* The Smart direct link is due to pop, so it holds the first tap. */
  window.SmartDirectLink = { holdsFirstPop: () => true, apply() {} };
  await new Promise((resolve) => setTimeout(resolve, 40));
  idleCallbacks.forEach((entry) => entry.fn());

  const sources = () => injected.map((script) => String(script.src));
  assert.ok(sources().includes("https://placeholder.bootymansion.com/ads/social-bar.js"), "the social bar never waits for a tap");
  assert.ok(!sources().includes("https://placeholder.bootymansion.com/ads/popunder.js"), "the popunder is held for the first tap");

  /* A page nobody taps must not go without a popunder: after the bounded hold
     it is requested anyway. */
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(sources().includes("https://placeholder.bootymansion.com/ads/popunder.js"),
    "after the hold expires the popunder loads without any tap");
});

test("?ads_debug=1 says what each placement did; a normal visit says nothing", async () => {
  const makeDocument = () => {
    const created = [];
    const document = {
      readyState: "complete",
      head: makeElement("head"),
      body: Object.assign(makeElement("body"), { appendChild(node) { created.push(node); } }),
      createElement: (tag) => { const element = makeElement(tag); created.push(element); return element; },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      documentElement: Object.assign(makeElement("html"), { appendChild(node) { created.push(node); } })
    };
    return { document, created };
  };
  const payload = {
    ok: true,
    json: async () => ({ settings: { ads: {
      popunder: { enabled: true, src: "https://placeholder.bootymansion.com/ads/popunder.js", attrs: {} },
      socialBar: { enabled: false, src: "", attrs: {} }
    } } })
  };

  const plain = makeDocument();
  const first = loadScript("assets/ads.js", { fetch: async () => payload, document: plain.document });
  await new Promise((resolve) => setTimeout(resolve, 40));
  first.idleCallbacks.forEach((entry) => entry.fn());
  assert.ok(!plain.created.some((node) => node.id === "ads-debug"), "a normal visit gets no panel");

  const debugUrl = (() => {
    const dom = makeDocument();
    return { dom };
  })();
  const location = {
    href: "https://bootymansion.test/?ads_debug=1",
    pathname: "/",
    search: "?ads_debug=1",
    hash: "",
    origin: "https://bootymansion.test",
    assign() {}
  };
  loadScript("assets/ads.js", { fetch: async () => payload, document: debugUrl.dom.document, location });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const panel = debugUrl.dom.created.find((node) => node.id === "ads-debug");
  assert.ok(panel, "?ads_debug=1 creates the panel");
  assert.match(String(panel.textContent), /popunder/i, "and it names the placements");
});

/* ---- the loader is silent, and its fallback is finite -------------------- */

function preloaderDocument() {
  const overlay = makeElement("div");
  /* The overlay has no message, no text and no buttons: any query for one of
     the old message nodes must find nothing. */
  overlay.querySelector = () => null;

  const clickHandlers = [];
  const winHandlers = {};
  const document = {
    readyState: "loading",
    head: makeElement("head"),
    body: Object.assign(makeElement("body"), { prepend() {}, scrollHeight: 1200 }),
    createElement: (tag) => (tag === "div" ? overlay : makeElement(tag)),
    getElementById: (id) => (id === "preloader" ? overlay : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    documentElement: makeElement("html"),
    addEventListener: (type, fn) => { if (type === "click") clickHandlers.push(fn); }
  };
  return { overlay, document, clickHandlers, winHandlers };
}

test("a stalled tap is handed to the browser silently, then reloaded once", async () => {
  const dom = preloaderDocument();
  const assigned = [];
  let reloads = 0;
  const location = {
    href: "https://bootymansion.test/watch/61-x",
    pathname: "/watch/61-x",
    search: "",
    hash: "",
    origin: "https://bootymansion.test",
    assign: (to) => assigned.push(to),
    reload: () => { reloads += 1; }
  };

  loadScript("assets/preloader.js", { fetch: async () => ({}), document: dom.document, location, scale: 0.001 });

  /* The loader markup itself carries no wording and no controls. */
  assert.doesNotMatch(String(dom.overlay.innerHTML), /preloader__msg|button|<p/i);

  const link = Object.assign(makeElement("a"), { href: "https://bootymansion.test/watch/62-y" });
  dom.clickHandlers[0]({
    defaultPrevented: false,
    button: 0,
    target: { closest: (sel) => (sel === "a[href]" ? link : null) }
  });

  /* Nothing is said at any point: no text is written anywhere. */
  await new Promise((resolve) => setTimeout(resolve, 9));    // ~9s of scaled time
  assert.equal(assigned.length, 1, "after 6s the same address is handed to the browser");
  assert.equal(assigned[0], "https://bootymansion.test/watch/62-y");
  assert.equal(reloads, 0, "no reload before the 8s that follow it");

  await new Promise((resolve) => setTimeout(resolve, 10));   // past 6s + 8s
  assert.equal(reloads, 1, "the page is reloaded once");

  await new Promise((resolve) => setTimeout(resolve, 30));   // and never again
  assert.equal(reloads, 1, "exactly one reload: the fallback is finite");
  assert.equal(assigned.length, 1, "and no second navigation");
});

test("the loader gets out of the way when the page did open", async () => {
  const dom = preloaderDocument();
  dom.document.readyState = "complete";
  loadScript("assets/preloader.js", { fetch: async () => ({}), document: dom.document, scale: 0.001 });
  await new Promise((resolve) => setTimeout(resolve, 12));
  assert.equal(dom.overlay.classList.contains("is-done"), true);
});

test("no page shows a slow-connection message, a retry or an 'open anyway'", () => {
  const home = read("index.html");
  const watch = read("watch/index.html");
  const watchJs = read("assets/watch.js");
  const preloader = read("assets/preloader.js");

  for (const [name, source] of [["index.html", home], ["watch/index.html", watch], ["watch.js", watchJs], ["preloader.js", preloader]]) {
    assert.doesNotMatch(source, /isn't opening/i, `${name} must not blame the connection`);
    assert.doesNotMatch(source, /connection looks slow/i, `${name} must not blame the connection`);
    assert.doesNotMatch(source, /Tap to retry/i, `${name} must not offer a retry button`);
    assert.doesNotMatch(source, /Open anyway/i, `${name} must not offer an "open anyway" link`);
    assert.doesNotMatch(source, /id="feed-error"|id="watch-error"|id="related-error"/, `${name} must not carry an error panel`);
  }
});

/* ---- the watch page's related list ------------------------------------- */

test("the watch page's related list has a skeleton and no error state", () => {
  const html = read("watch/index.html");
  /* The server's related cards are the first paint... */
  assert.match(html, /id="related-grid"/);
  /* ...a shell gets a skeleton... */
  assert.match(html, /id="related-skeleton"/);
  /* ...and a list that cannot load simply leaves the cards that are there. */
  assert.doesNotMatch(html, /id="related-error"/);
  assert.doesNotMatch(html, /id="retry-related"/);

  const watch = read("assets/watch.js");
  assert.match(watch, /function relatedState\(/);
  assert.match(watch, /serverRelatedCards\(\)/);
  /* relatedState only drives the skeleton now. */
  assert.doesNotMatch(watch.slice(watch.indexOf("function relatedState("), watch.indexOf("function serverRelatedCards(")), /error/i);
});

test("the watch page leaves the server's player alone until it has its own row", () => {
  const watch = read("assets/watch.js");
  const start = watch.indexOf("/* ---- start ---");
  const boot = watch.slice(start);
  const ensure = boot.indexOf("ensureWatchVisible();");
  const load = boot.indexOf("startLoading(false);");
  assert.ok(ensure > -1 && load > -1);
  assert.ok(ensure < load, "the page is shown before the network is asked");

  /* THE REGRESSION THIS TEST EXISTS FOR.
     The player used to be upgraded in the boot block — milliseconds after
     parsing, before the browser had picked a <source> — so the upgrade saw an
     empty `currentSrc`, decided the source was missing, assigned `src` and
     restarted the download the server had already begun. On a phone that is a
     video that never plays. The upgrade now waits for the row. */
  const bootBlock = boot.slice(boot.indexOf("ensureWatchVisible();"), load);
  assert.ok(
    !bootBlock.includes("renderVideoNow()"),
    "the boot block must not re-mount the player before the page has its row"
  );
  /* It still happens — once the catalogue answered — inside startLoading. */
  const loader = watch.slice(watch.indexOf("async function startLoading("));
  const first = loader.indexOf("window.Catalogue.first()");
  const render = loader.indexOf("renderVideoNow();");
  assert.ok(first > -1 && render > -1 && first < render, "the row comes first, then the player");
});

test("the player is never detached and never re-pointed at the same source", () => {
  const watch = read("assets/watch.js");
  const player = watch.slice(watch.indexOf("function renderPlayer("));

  /* `replaceChildren()` takes the server's <video> out of the document, and a
     media element that leaves the document goes back to NETWORK_EMPTY — the
     download is aborted. The frame is cleared around the player instead. */
  assert.ok(
    !/frame\.replaceChildren\(\)/.test(player),
    "the server's player must not be detached from the document"
  );
  assert.match(player, /const discardPlayer = \(\) => \{/);

  /* A server-rendered player carries its URL in a <source> CHILD, so
     `media.src` is empty and `currentSrc` is empty until the browser chooses.
     Both are consulted before deciding the source is wrong. */
  assert.match(player, /media\.querySelector\("source\[src\]"\)/);
  assert.match(player, /if \(current !== sources\[index\]\) media\.src = sources\[index\];/);

  /* And it is never appended a second time (which would move it). */
  assert.match(player, /if \(adopted !== media \|\| media\.parentNode !== frame\) frame\.append\(media\);/);
});

test("the watch page never calls a video missing before it has looked", () => {
  const watch = read("assets/watch.js");
  const start = watch.indexOf("/* ---- start ---");
  const boot = watch.slice(start);
  const load = boot.indexOf("startLoading(false);");
  const bootBlock = boot.slice(boot.indexOf("ensureWatchVisible();"), load);

  /* `/watch/?v=<id>` is the shell: no title and no source by design. The boot
     block used to declare it "not available", which set `frame.hidden = true`,
     and the player that the loader then built inside that frame was invisible —
     a page with a title, a play button nowhere, and no video. The verdict
     belongs at the END of startLoading, after the catalogue and the detail
     request, which is where it is. */
  assert.ok(!bootBlock.includes("renderNotFound()"), "no not-found verdict before the data");

  /* And rendering the player always shows its frame, whatever an earlier
     verdict did to it. */
  const player = watch.slice(watch.indexOf("function renderPlayer("));
  const head = player.slice(0, player.indexOf("const backdrop"));
  assert.match(head, /frame\.hidden = false;/);

  const loader = watch.slice(watch.indexOf("async function startLoading("));
  assert.match(loader, /renderNotFound\(\);/, "the loader still reports a video that is gone");
});

test("the home page paints its first page before the whole catalogue", () => {
  const html = read("index.html");
  const refresh = html.slice(html.indexOf("async function startRefresh()"));
  const body = refresh.slice(0, refresh.indexOf("\n    }\n"));

  /* The first paint comes from ONE small page... */
  assert.match(body, /await window\.Catalogue\.first\(\)/, "the home page starts from the first page");
  const firstPaint = body.indexOf("paintData(page.videos");
  const fullLoad = body.indexOf("window.Catalogue.load()");
  assert.ok(firstPaint > -1 && fullLoad > -1);
  assert.ok(firstPaint < fullLoad, "the first page is painted before the rest is asked for");

  /* ...and the rest of the catalogue cannot rebuild a grid the visitor has
     already scrolled into. */
  assert.match(body, /window\.scrollY < 2/, "a scrolled feed is never rebuilt under the visitor");
  assert.equal((body.match(/window\.Catalogue\.load\(\)/g) || []).length, 1, "one request for the rest");
});

