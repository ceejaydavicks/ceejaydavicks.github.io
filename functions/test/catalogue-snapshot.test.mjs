// ---------------------------------------------------------------------------
// Regression test for the "80% of my videos are missing" bug.
//
//   node functions/test/catalogue-snapshot.test.mjs
//
// No dependencies, no network, no credentials. It drives the REAL
// functions/api/videos.js handler and the REAL functions/_lib/catalogue-cache.js
// against a mock D1 and a mock caches.default, then asserts on the JSON the
// browser would actually receive.
//
// THE BUG
// -------
// The site asks for the whole catalogue in ONE request
// (`/api/videos?limit=500&offset=0&shape=nodates2`). Every page render, however,
// warms the edge with a 24-row read under the SAME cache key
// (`.../__catalogue/<version>`, no row-count component), and the cache HIT path
// accepted any body with at least one row. So the 500-row read was answered
// with 24 rows and `hasMore: false`, and assets/catalogue.js — which only pages
// when `hasMore` is true — stopped there. 400 videos became 24.
//
// There was a second, independent way to get the same result: when the partial
// read could not find a stored `video_total` in settings, it published
// `total = rows.length` (the page size, 24) instead of counting.
//
// Both are fixed in _lib/catalogue-cache.js. This file is what would have
// caught them.
// ---------------------------------------------------------------------------
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

/* ---- fixtures ----------------------------------------------------------- */

const CATALOGUE_SIZE = 400;
const SHAPE = "shape=nodates2";

function makeRows(n) {
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const id = 1000 - i;
    rows.push({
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
      // Descending, so ORDER BY created_at DESC, id DESC is stable and the
      // first row is the newest.
      created_at: new Date(Date.UTC(2026, 0, 1) - i * 60000).toISOString()
    });
  }
  return rows;
}

const ALL_ROWS = makeRows(CATALOGUE_SIZE);

/** A D1 stub that answers exactly the statements these modules issue. */
function makeDB(settings, options = {}) {
  const settingsMap = new Map(Object.entries(settings || {}));
  const stats = { count: 0, rowReads: 0, statements: [] };
  if (options.failRows) stats.failRows = true;

  function run(sql, params) {
    const s = String(sql).replace(/\s+/g, " ").trim();
    stats.statements.push(s);

    if (/FROM settings WHERE key = \?/.test(s)) {
      const key = String(params[0]);
      return settingsMap.has(key) ? { value: settingsMap.get(key) } : null;
    }
    if (/SELECT key, value FROM settings/.test(s)) {
      return [...settingsMap.entries()].map(([key, value]) => ({ key, value }));
    }
    if (/SELECT DISTINCT tag FROM videos/.test(s)) {
      return [{ tag: "Homemade" }];
    }
    if (/COUNT\(\*\) AS total/i.test(s)) {
      stats.count += 1;
      return { total: ALL_ROWS.length };
    }
    if (/FROM videos/.test(s) && /LIMIT \? OFFSET \?/.test(s)) {
      if (stats.failRows) throw new Error("D1_ERROR: network unavailable");
      const [limit, offset] = params.map(Number);
      const page = ALL_ROWS.slice(offset, offset + limit);
      stats.rowReads += page.length;
      return page;
    }
    return null;
  }

  const makeStmt = (sql, params = []) => ({
    bind: (...bound) => makeStmt(sql, bound),
    all: async () => {
      const out = run(sql, params);
      return Array.isArray(out) ? { results: out } : { results: out ? [out] : [] };
    },
    first: async () => {
      const out = run(sql, params);
      return Array.isArray(out) ? out[0] ?? null : out;
    },
    run: async () => ({ success: true })
  });

  return {
    _stats: stats,
    prepare: (sql) => makeStmt(sql),
    batch: async () => [],
    exec: async () => ({})
  };
}

/** A caches.default stub: stores bodies, serves them back, honours nothing. */
function makeEdge() {
  const store = new Map();
  return {
    _store: store,
    async match(req) {
      const key = typeof req === "string" ? req : req.url;
      if (!store.has(key)) return undefined;
      return new Response(store.get(key), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    },
    async put(req, res) {
      store.set(typeof req === "string" ? req : req.url, await res.text());
    },
    async delete(req) {
      store.delete(typeof req === "string" ? req : req.url);
    }
  };
}

/* ---- harness ------------------------------------------------------------ */

let edge = makeEdge();
globalThis.caches = { default: edge };

const CACHE_MODULE = join(ROOT, "functions", "_lib", "catalogue-cache.js");
const VIDEOS_MODULE = join(ROOT, "functions", "api", "videos.js");

/** A fresh isolate: the per-isolate memo is dropped, the shared edge survives.
    This is exactly what Cloudflare gives you — a new isolate starts with an
    empty memo and the same data-centre cache in front of it. */
async function freshIsolate() {
  const { forgetSnapshot, forgetCachedVersion } = await import(CACHE_MODULE);
  forgetSnapshot?.();
  forgetCachedVersion?.();
}

/* The handler is imported ONCE for the whole file. A `?query` busts the ESM
   cache for the handler module itself, but NOT for catalogue-cache.js that it
   imports — so the per-isolate memo would survive and the edge would never be
   exercised. "A new isolate" is therefore modelled by clearing the memo. */
const { onRequestGet } = await import(VIDEOS_MODULE);

async function fetchFeed(env, query) {
  const request = new Request(`https://bootymansion.com/api/videos${query}`);
  const response = await onRequestGet({ request, env, params: {}, waitUntil() {} });
  const body = await response.json();
  return { status: response.status, body, headers: response.headers };
}

const baseSettings = (extra = {}) => ({
  catalogue_version: "88",
  category_list: JSON.stringify(["Homemade"]),
  siteName: "BootyMansion",
  ...extra
});

const results = [];
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => results.push({ name, ok: true }))
    .catch((error) => results.push({ name, ok: false, error }));
}

/* ---- tests -------------------------------------------------------------- */

/* THE decisive one: a page render must not be able to break the site load.
   This is reproduced by asking for 24 rows first (what renderListHtml and the
   first /api/videos call do), then for 500 (what the browser does). */
await check("a 24-row page render cannot cap the whole-catalogue read", async () => {
  edge = makeEdge();
  globalThis.caches = { default: edge };
  const settings = baseSettings({ video_total: String(CATALOGUE_SIZE) });

  let env = { DB: makeDB(settings) };
  await freshIsolate();
  const page = await fetchFeed(env, `?limit=24&offset=0&${SHAPE}`);
  assert.equal(page.status, 200);
  assert.equal(page.body.videos.length, 24, "the page render should get its 24 rows");

  // New isolate: the edge is what carries the poison, not the memo.
  env = { DB: makeDB(settings) };
  await freshIsolate();
  const full = await fetchFeed(env, `?limit=500&offset=0&${SHAPE}`);

  assert.equal(full.body.limit, 500);
  assert.equal(full.body.total, CATALOGUE_SIZE, "total must be the catalogue size, not the page size");
  assert.equal(full.body.videos.length, CATALOGUE_SIZE, "the whole catalogue must come back");
  assert.equal(full.body.hasMore, false);
});

/* The same, but through the shape the SITE actually requests, with the version
   the browser appends — this is the exact URL from the bug report. */
await check("the site's exact request returns the whole catalogue", async () => {
  edge = makeEdge();
  globalThis.caches = { default: edge };
  const settings = baseSettings({ video_total: String(CATALOGUE_SIZE) });
  const env = { DB: makeDB(settings) };
  await freshIsolate();

  const res = await fetchFeed(env, `?limit=500&offset=0&${SHAPE}&v=88`);
  assert.equal(res.body.total, CATALOGUE_SIZE);
  assert.equal(res.body.videos.length, CATALOGUE_SIZE);
});

/* The second independent cause: with no stored video_total, a 24-row read used
   to publish total=24 and hasMore=false. */
await check("a missing stored total does not report the page size", async () => {
  edge = makeEdge();
  globalThis.caches = { default: edge };
  const settings = baseSettings(); // no video_total, exactly like production
  let env = { DB: makeDB(settings) };
  await freshIsolate();

  const page = await fetchFeed(env, `?limit=24&offset=0&${SHAPE}`);
  assert.equal(page.body.videos.length, 24);
  assert.equal(page.body.total, CATALOGUE_SIZE, "total must be counted, not guessed from the page");
  assert.equal(page.body.hasMore, true, "there are more videos, so the client must be told to page");

  env = { DB: makeDB(settings) };
  await freshIsolate();
  const full = await fetchFeed(env, `?limit=500&offset=0&${SHAPE}`);
  assert.equal(full.body.total, CATALOGUE_SIZE);
  assert.equal(full.body.videos.length, CATALOGUE_SIZE);
});

/* A catalogue smaller than the requested page: everything comes back, and the
   short body is a complete answer rather than a poisoned one. */
await check("a short catalogue is answered completely, not treated as poisoned", async () => {
  edge = makeEdge();
  globalThis.caches = { default: edge };
  const settings = baseSettings({ video_total: String(CATALOGUE_SIZE) });
  const env = { DB: makeDB(settings) };
  await freshIsolate();

  const first = await fetchFeed(env, `?limit=500&offset=0&${SHAPE}`);
  assert.equal(first.body.videos.length, CATALOGUE_SIZE);

  // A caller that asks for 1500 rows (the ceiling) gets the catalogue it has,
  // and a second isolate is still answered from the edge rather than re-reading.
  const env2 = { DB: makeDB(settings) };
  await freshIsolate();
  const huge = await fetchFeed(env2, `?limit=500&offset=0&${SHAPE}`);
  assert.equal(huge.body.videos.length, CATALOGUE_SIZE);
  assert.equal(huge.body.total, CATALOGUE_SIZE);
  assert.equal(env2.DB._stats.rowReads, 0, "a warm full snapshot must cost zero row reads");
});

/* Paging still works: offset 24 must return the NEXT page, not page 1. */
await check("offset paging returns the right rows", async () => {
  edge = makeEdge();
  globalThis.caches = { default: edge };
  const settings = baseSettings({ video_total: String(CATALOGUE_SIZE) });
  const env = { DB: makeDB(settings) };
  await freshIsolate();

  const first = await fetchFeed(env, `?limit=24&offset=0&${SHAPE}`);
  const second = await fetchFeed(env, `?limit=24&offset=24&${SHAPE}`);

  assert.equal(second.body.offset, 24);
  assert.equal(second.body.videos.length, 24);
  assert.equal(second.body.total, CATALOGUE_SIZE);
  assert.equal(second.body.hasMore, true);

  const firstIds = new Set(first.body.videos.map((v) => String(v.id)));
  const overlap = second.body.videos.filter((v) => firstIds.has(String(v.id)));
  assert.equal(overlap.length, 0, "page 2 must not repeat page 1's rows");
  assert.equal(String(second.body.videos[0].id), String(ALL_ROWS[24].id));
});

/* The last page reports hasMore:false so the client can stop. */
await check("the final page reports hasMore:false", async () => {
  edge = makeEdge();
  globalThis.caches = { default: edge };
  const settings = baseSettings({ video_total: String(CATALOGUE_SIZE) });
  const env = { DB: makeDB(settings) };
  await freshIsolate();

  const last = await fetchFeed(env, `?limit=100&offset=300&${SHAPE}`);
  assert.equal(last.body.videos.length, 100);
  assert.equal(last.body.total, CATALOGUE_SIZE);
  assert.equal(last.body.hasMore, false);
  assert.equal(String(last.body.videos[0].id), String(ALL_ROWS[300].id));
});

/* A whole-catalogue read must be reusable by page renders: the fix must not
   turn every page view into a D1 read. */
await check("a warm full snapshot serves later page renders with zero D1 reads", async () => {
  edge = makeEdge();
  globalThis.caches = { default: edge };
  const settings = baseSettings({ video_total: String(CATALOGUE_SIZE) });

  const fullEnv = { DB: makeDB(settings) };
  await freshIsolate();
  await fetchFeed(fullEnv, `?limit=500&offset=0&${SHAPE}`);
  assert.ok(fullEnv.DB._stats.rowReads > 0, "the first read has to hit D1");

  const pageEnv = { DB: makeDB(settings) };
  await freshIsolate();
  const page = await fetchFeed(pageEnv, `?limit=24&offset=0&${SHAPE}`);
  assert.equal(page.body.videos.length, 24);
  assert.equal(pageEnv.DB._stats.rowReads, 0, "a warm edge must answer a page render for free");
});

/* The cached COUNT is reused, so a page render does not COUNT the table. */
await check("the catalogue size is counted at most once per version", async () => {
  edge = makeEdge();
  globalThis.caches = { default: edge };
  const settings = baseSettings(); // no stored total
  const env = { DB: makeDB(settings) };
  await freshIsolate();

  /* Offset 24 is used so the shared whole-catalogue read cannot answer this
     request: it has to read and therefore has to know the total. */
  const first = await fetchFeed(env, `?limit=24&offset=24&${SHAPE}`);
  assert.equal(first.body.videos.length, 24);
  assert.equal(env.DB._stats.count, 1, "the first read counts once");
  assert.equal(first.body.total, CATALOGUE_SIZE);

  for (const offset of [48, 72]) {
    const nextEnv = { DB: makeDB(settings) };
    await freshIsolate();
    const res = await fetchFeed(nextEnv, `?limit=24&offset=${offset}&${SHAPE}`);
    assert.equal(res.body.total, CATALOGUE_SIZE);
    assert.equal(nextEnv.DB._stats.count, 0, "later pages reuse the cached count");
  }
});

/* Cost guarantee: the shared stale key may only hold a body that answers any
   caller. A page-sized read must never be parked there. */
await check("a page-sized read never occupies the shared stale key", async () => {
  edge = makeEdge();
  globalThis.caches = { default: edge };
  const settings = baseSettings({ video_total: String(CATALOGUE_SIZE) });
  const env = { DB: makeDB(settings) };
  await freshIsolate();

  await fetchFeed(env, `?limit=24&offset=0&${SHAPE}`);

  const staleBody = edge._store.get("https://bootymansion.com/__catalogue/stale");
  assert.equal(staleBody, undefined, "a partial read must not write the stale fallback");

  await fetchFeed(env, `?limit=500&offset=0&${SHAPE}`);
  const fullStale = edge._store.get("https://bootymansion.com/__catalogue/stale");
  assert.ok(fullStale, "a whole-catalogue read may seed the stale fallback");
  assert.equal(JSON.parse(fullStale).rows.length, CATALOGUE_SIZE);
});

/* ---- report ------------------------------------------------------------- */

let failed = 0;
for (const result of results) {
  if (result.ok) {
    console.log(`  ok    ${result.name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${result.name}`);
    console.log(`        ${result.error && result.error.message}`);
  }
}
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
