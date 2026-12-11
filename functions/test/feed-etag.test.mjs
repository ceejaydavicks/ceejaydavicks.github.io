// ---------------------------------------------------------------------------
// Regression test for "the fix was deployed but my browser still shows 24".
//
//   node functions/test/feed-etag.test.mjs
//
// THE SCENARIO, exactly as it happened on the live site:
//
//   1. A bug made /api/videos return 24 of 424 videos. The browser cached that
//      body (Cache-Control: public, no-cache — it may keep it, but must ask).
//   2. The bug was fixed and deployed. The body became all 424.
//   3. The visitor reloaded. Their browser sent If-None-Match with the ETag it
//      had stored from step 1.
//   4. The ETag was `W/"feed-${version}-${limit}-${offset}-${stale}"` — a
//      function of the REQUEST and a content version that only changes when a
//      video is added or edited, not of the BODY. Nothing about the fix changed
//      version 88, so the ETag was byte-identical to the one from step 1.
//   5. The server answered 304 Not Modified and the browser kept 24 videos.
//
// The fix was live and invisible to every returning visitor, permanently.
// ---------------------------------------------------------------------------
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

const FULL = 424;
const BROKEN = 24;

/* ---- mocks -------------------------------------------------------------- */

function makeRows(n) {
  return Array.from({ length: n }, (_, i) => {
    const id = 2000 - i;
    return {
      id,
      title: `Video ${id}`,
      video_url: `https://cdn.example/${id}.mp4`,
      embed_url: "",
      embed_post: "",
      thumbnail_url: "",
      has_thumb: 0,
      duration: "1:00",
      duration_seconds: 60,
      views: 0,
      tag: "Homemade",
      tags: "Homemade",
      caption: "",
      orientation: "vertical",
      featured: 0,
      pinned: 0,
      share_image_url: "",
      created_at: new Date(Date.UTC(2026, 0, 1) - i * 60000).toISOString()
    };
  });
}

/* `visible` is how many rows D1 exposes. The test flips it from BROKEN to FULL
   to model the deploy landing between two page loads. */
const state = { visible: BROKEN, version: "88" };

function makeDB() {
  const settings = new Map([
    ["catalogue_version", state.version],
    ["category_list", JSON.stringify(["Homemade"])],
    ["siteName", "BootyMansion"]
  ]);
  const run = (sql, params) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    if (/FROM settings WHERE key = \?/.test(s)) {
      return settings.has(params[0]) ? { value: settings.get(params[0]) } : null;
    }
    if (/SELECT key, value FROM settings/.test(s)) {
      return [...settings.entries()].map(([key, value]) => ({ key, value }));
    }
    if (/SELECT DISTINCT tag/.test(s)) return [{ tag: "Homemade" }];
    if (/COUNT\(\*\)/i.test(s)) return { total: FULL };
    if (/LIMIT \? OFFSET \?/.test(s)) {
      const [l, o] = params.map(Number);
      return makeRows(FULL).slice(o, o + l).slice(0, state.visible);
    }
    return null;
  };
  const stmt = (sql, params = []) => ({
    bind: (...b) => stmt(sql, b),
    all: async () => { const o = run(sql, params); return { results: Array.isArray(o) ? o : o ? [o] : [] }; },
    first: async () => { const o = run(sql, params); return Array.isArray(o) ? o[0] ?? null : o; },
    run: async () => ({ success: true })
  });
  return { prepare: (s) => stmt(s), batch: async () => [] };
}

/* An edge cache that never hits, so each call reaches the handler logic. */
globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {},
    async delete() {}
  }
};

/* A D1 that reports only `visible` rows for a full-catalogue read. */
function envWith(visible) {
  state.visible = visible;
  return { DB: makeDB() };
}

const { onRequestGet } = await import(join(ROOT, "functions", "api", "videos.js"));
const { readCatalogueSnapshot, forgetSnapshot } = await import(
  join(ROOT, "functions", "_lib", "catalogue-cache.js")
);

async function get(env, query, ifNoneMatch) {
  const headers = {};
  if (ifNoneMatch) headers["if-none-match"] = ifNoneMatch;
  const request = new Request(`https://bootymansion.com/api/videos${query}`, { headers });
  const response = await onRequestGet({ request, env, params: {}, waitUntil() {} });
  return {
    status: response.status,
    etag: response.headers.get("etag"),
    cacheControl: response.headers.get("cache-control"),
    body: response.status === 304 ? null : await response.json()
  };
}

const FEED = "?limit=500&offset=0&shape=nodates2&v=88";
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error });
  }
}

/* ---- the regression ----------------------------------------------------- */

/* 1. The core guarantee: the validator follows the body. */
await check("the ETag changes when the body changes", async () => {
  forgetSnapshot();
  const broken = await get(envWith(BROKEN), FEED);
  assert.equal(broken.status, 200);
  assert.equal(broken.body.videos.length, BROKEN);
  assert.ok(broken.etag, "a 200 must carry an ETag");

  forgetSnapshot();
  state.version = "88"; // the version deliberately does NOT change: that was the bug
  const fixed = await get(envWith(FULL), FEED);
  assert.equal(fixed.status, 200);
  assert.ok(fixed.body.videos.length > BROKEN, "the deployed fix returns more videos");

  assert.notEqual(
    fixed.etag,
    broken.etag,
    "the ETag must differ when the served body differs, even at the same content version"
  );
});

/* 2. So a returning browser cannot be pinned to the broken copy. */
await check("a returning browser holding the broken copy is not sent 304", async () => {
  forgetSnapshot();
  const broken = await get(envWith(BROKEN), FEED);
  const stored = broken.etag; // what the browser saved in step 1

  forgetSnapshot();
  const reload = await get(envWith(FULL), FEED, stored);

  assert.notEqual(
    reload.status,
    304,
    "answering 304 here is what kept 24 videos in the browser after the fix shipped"
  );
  assert.equal(reload.status, 200);
  assert.equal(reload.body.videos.length, FULL, "the reload must deliver the fixed list");
});

/* 3. Revalidation still works, and is still cheap: unchanged content is a 304. */
await check("an unchanged response is still answered 304", async () => {
  forgetSnapshot();
  const first = await get(envWith(FULL), FEED);
  assert.equal(first.status, 200);

  forgetSnapshot();
  const again = await get(envWith(FULL), FEED, first.etag);
  assert.equal(again.status, 304, "a real revalidation must still short-circuit");
  assert.equal(again.body, null);
});

/* 4. The weak comparison accepts both forms and a list — browsers vary. */
await check("If-None-Match matching is weak and list-aware", async () => {
  forgetSnapshot();
  const first = await get(envWith(FULL), FEED);
  const strong = first.etag.replace(/^W\//, "");

  forgetSnapshot();
  const strongForm = await get(envWith(FULL), FEED, strong);
  assert.equal(strongForm.status, 304, "a strong-form validator must still match");

  forgetSnapshot();
  const listed = await get(envWith(FULL), FEED, `"nonsense", ${first.etag}`);
  assert.equal(listed.status, 304, "a comma-separated list must still match");

  forgetSnapshot();
  const wildcard = await get(envWith(FULL), FEED, "*");
  assert.equal(wildcard.status, 304, "the wildcard must match");
});

/* 5. A different page must never validate against another page's ETag. */
await check("page 0 and page 24 have different validators", async () => {
  forgetSnapshot();
  const p0 = await get(envWith(FULL), "?limit=24&offset=0&shape=nodates2&v=88");
  forgetSnapshot();
  const p24 = await get(envWith(FULL), "?limit=24&offset=24&shape=nodates2&v=88");

  assert.notEqual(p0.etag, p24.etag);
  assert.equal(p0.body.videos.length, 24);
  assert.equal(p24.body.videos.length, 24);
  assert.notEqual(String(p0.body.videos[0].id), String(p24.body.videos[0].id));

  forgetSnapshot();
  const cross = await get(envWith(FULL), "?limit=24&offset=0&shape=nodates2&v=88", p24.etag);
  assert.equal(cross.status, 200, "page 0 must not accept page 24's validator");
});

/* 6. Cache policy is unchanged: revalidate in the browser, share briefly at the
   edge. This must not have become `immutable` or dropped its s-maxage. */
await check("cache policy is unchanged", async () => {
  forgetSnapshot();
  const res = await get(envWith(FULL), FEED);
  assert.match(res.cacheControl, /public/);
  assert.match(res.cacheControl, /no-cache/);
  assert.match(res.cacheControl, /s-maxage=\d+/);
  assert.doesNotMatch(res.cacheControl, /immutable/);
});

/* ---- report ------------------------------------------------------------- */

let failed = 0;
for (const r of results) {
  if (r.ok) console.log(`  ok    ${r.name}`);
  else {
    failed += 1;
    console.log(`  FAIL  ${r.name}`);
    console.log(`        ${r.error && r.error.message}`);
  }
}
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
