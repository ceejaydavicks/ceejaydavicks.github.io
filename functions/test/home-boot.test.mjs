/* THE HOME PAGE'S OWN SCRIPT MUST EVALUATE.
   ----------------------------------------------------------------------------
   This exists because of a bug that no amount of source-grepping would have
   caught: `catalogueTotal` was declared 1,100 lines below the `rebuildOrders()`
   call that runs at module evaluation. That is a temporal-dead-zone
   ReferenceError on the FIRST statement the page executes — so the entire page
   script died silently and the home page was left as the server wrote it: no
   grid, no chips, no wiring, and the Movies view showed whatever the markup
   happened to contain.

   The test runs the real module from index.html against a permissive DOM stand-
   in. Its job is not to model a browser; it is to prove the source reaches the
   end of evaluation without throwing. Anything that would have thrown a
   ReferenceError, a SyntaxError or a TypeError at boot fails here.
   ========================================================================== */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ROOT = new URL("../../", import.meta.url);

function homeModuleSource() {
  const html = readFileSync(new URL("index.html", ROOT), "utf8");
  const start = html.indexOf('<script type="module">');
  assert.ok(start > -1, "the home page's module must exist");
  const from = start + '<script type="module">'.length;
  const to = html.indexOf("</script>", from);
  const source = html.slice(from, to);
  assert.ok(source.length > 5000, "the module is the page's real script");
  /* One import (`watchPathFor` from /assets/watch-url.js) is the only module
     syntax in the block. It is removed here and supplied by the sandbox, which
     is what lets a plain script context run the rest of the page verbatim. */
  return source.replace(/^\s*import\s[^;]+;\s*$/m, "");
}

/* A DOM that answers everything without ever being "done". Every property read
   returns the same proxy, every call returns it, and it is iterable and
   coercible so `String(...)`, `for (... of ...)` and `JSON.parse` paths inside
   try/catch blocks behave. It deliberately has NO layout and NO storage: the
   page must survive that, exactly as it must survive a browser that has both. */
function universalStub(extra = {}) {
  const target = function stub() {};
  const proxy = new Proxy(target, {
    get(_, key) {
      if (key === Symbol.toPrimitive) return () => "";
      if (key === Symbol.iterator) return function* () {};
      if (key === "then") return undefined;
      if (key === "length") return 0;
      if (key in extra) return extra[key];
      return proxy;
    },
    set() { return true; },
    has() { return true; },
    apply() { return proxy; },
    construct() { return proxy; }
  });
  return proxy;
}

test("the home page's script evaluates without throwing", () => {
  const source = homeModuleSource();
  /* No top-level await, so this runs synchronously as a classic script. */
  const document = universalStub({
    readyState: "loading",
    addEventListener() {},
    /* Never null: the page dereferences what it finds, and a null here would
       only test the stub instead of the page. */
    querySelector: () => universalStub(),
    querySelectorAll: () => [],
    getElementById: () => universalStub(),
    createElement: () => universalStub(),
    documentElement: universalStub()
  });
  const sandbox = {
    document,
    window: null,
    location: { href: "https://bootymansion.test/", pathname: "/", search: "", hash: "", origin: "https://bootymansion.test" },
    navigator: { userAgent: "node-test" },
    localStorage: universalStub(),
    sessionStorage: universalStub(),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    AbortController,
    URLSearchParams,
    URL,
    Promise,
    Map,
    Set,
    JSON,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Error,
    RegExp,
    isNaN,
    parseInt,
    parseFloat,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    addEventListener() {},
    removeEventListener() {},
    performance: { now: () => 0 },
    watchPathFor: (id, title) => "/watch/" + String(id) + "-" + String(title || "").toLowerCase(),
    history: { state: null, replaceState() {}, pushState() {} }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  assert.doesNotThrow(
    () => vm.runInNewContext(source, sandbox, { filename: "index.html#module" }),
    "a ReferenceError here means the page boots dead"
  );
});

test("the module declares its state before the top-level calls that read it", () => {
  /* The narrower, human-readable version of the same rule: `catalogueTotal` is
     read by rebuildOrders(), and rebuildOrders() is called while the module is
     still being evaluated. */
  const source = homeModuleSource();
  const declare = source.indexOf("let catalogueTotal");
  const firstRead = source.indexOf("homeFeedSize(Math.max(mixedFeed.length, catalogueTotal))");
  assert.ok(declare > -1, "catalogueTotal must be declared");
  assert.ok(firstRead > -1, "homeFeedSize still uses the catalogue total");
  assert.ok(declare < firstRead, "catalogueTotal must be declared before it is read");
  assert.ok(declare < source.indexOf("    rebuildOrders();"), "and before rebuildOrders() runs");
});
