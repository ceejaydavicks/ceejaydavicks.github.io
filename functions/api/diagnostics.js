/* GET /api/diagnostics — what the site's D1 reads actually cost. ADMIN ONLY.
   ----------------------------------------------------------------------------
   D1 bills `meta.rows_read`: every row a statement walks, not the rows it
   returns. A single `SELECT COUNT(*)` on an 8 MB table is not one row — it is
   every row in it. This endpoint is the measuring instrument for that.

   ?run=1    (default) replays each public route server-side against the REAL
             module code, with the D1 binding metered, and reports per route:
             rows read, query count, wall time, and the top queries by rows.
             This is what produces the "top 10 by total rows read" table.
   ?daily=1  the accumulated per-day ledger from `read_usage` (populated by
             sampler requests, see ?sample=1), plus the 5M-limit projection.
   ?sample=1 turns sampling ON: from then on, normal public traffic records
             its own rows read into `read_usage`. OFF with ?sample=0.
   ?explain=1 runs EXPLAIN QUERY PLAN for every query the project issues and
             flags the ones that are not index-backed.

   Nothing here is reachable without an admin session, nothing is cached, and
   no response contains a secret, a token or an IP.

   READ THIS FIRST: the measurements run the real code, so they cost rows. A
   full ?run=1 is a few thousand rows; the daily limit is 5,000,000.
   ========================================================================== */

import { isAdminRequest } from "../_lib/auth.js";
import { fail } from "../_lib/http.js";
import { beginMetrics, meteredEnv } from "../_lib/d1-metrics.js";
import {
  D1_DAILY_LIMIT_ROWS,
  dailyRowsRead,
  dailyTraffic,
  recordUsage,
  rememberRouteCosts,
  samplingState,
  setSampling,
  snapshotRouteCosts
} from "../_lib/read-usage.js";
import { readCatalogueSnapshot, forgetSnapshot } from "../_lib/catalogue-cache.js";
import { sitemapResponse } from "../_lib/sitemap.js";
import { ensureSchema } from "../_lib/db.js";
import { renderListHtml, renderWatchHtml } from "../_lib/seo-page.js";
import { watchTarget } from "../_lib/seo.js";
/* A stand-in for watch/index.html. The renderer only needs the hooks it fills
   in; reading the real file is impossible in a Worker (no node:fs) and
   unnecessary, because the D1 cost does not depend on the markup. */
const WATCH_SHELL =
  '<html><head></head><body><h1 id="watch-title"></h1><p id="watch-caption"></p>' +
  '<div id="watch-meta"></div><div id="watch-player"></div>' +
  '<div class="related-grid" id="related-grid"></div></body></html>';

/* The routes replayed by ?run=1. Each entry is the smallest thing that goes
   through the same code path a real request takes. */
function routesToMeasure() {
  return [
    {
      name: "GET / (server-rendered home)",
      run: async (env) => {
        const html = "<html><head></head><body><div id=\"video-grid\"></div><div class=\"chips\" id=\"chips\"></div></body></html>";
        await renderListHtml(env, new URL("https://bootymansion.com/"), html);
      }
    },
    {
      name: "GET /?category=MILF",
      run: async (env) => {
        const html = "<html><head></head><body><div id=\"video-grid\"></div><div class=\"chips\" id=\"chips\"></div></body></html>";
        await renderListHtml(env, new URL("https://bootymansion.com/?category=MILF"), html);
      }
    },
    {
      name: "GET /watch/<id> (server-rendered)",
      run: async (env) => {
        const ctx = await catalogueContext(env);
        const id = ctx.firstId || 1;
        const target = watchTarget(`/watch/${id}`, new URLSearchParams());
        const html = WATCH_SHELL;
        const row = ctx.rowFor(id);
        await renderWatchHtml(env, new URL(`https://bootymansion.com/watch/${id}`), html, target, row);
      }
    },
    {
      name: "GET /api/videos?limit=24",
      run: async (env) => {
        await readCatalogueSnapshot(env, { withSettings: false });
      }
    },
    {
      name: "GET /api/version",
      run: async (env) => {
        await readVersion(env);
      }
    },
    {
      name: "GET /sitemap.xml",
      run: async (env) => {
        await sitemapResponse(new Request("https://bootymansion.com/sitemap.xml"), env, { kind: "index" });
      }
    },
    {
      name: "GET /sitemap-videos-1.xml",
      run: async (env) => {
        await sitemapResponse(new Request("https://bootymansion.com/sitemap-videos-1.xml"), env, { kind: "videos", page: 1 });
      }
    },
    {
      name: "GET /sitemap-video-details-1.xml",
      run: async (env) => {
        await sitemapResponse(new Request("https://bootymansion.com/sitemap-video-details-1.xml"), env, { kind: "details", page: 1 });
      }
    }
  ];
}

/* Small helpers so the route table above stays readable. */
async function catalogueContext(env) {
  try {
    const snapshot = await readCatalogueSnapshot(env, { withSettings: false });
    const rows = snapshot.rows || [];
    const firstId = rows.length ? rows[0].id : 1;
    return {
      firstId,
      rowFor: (id) => rows.find((row) => String(row.id) === String(id)) || null
    };
  } catch (error) {
    return { firstId: 1, rowFor: () => null };
  }
}

async function readVersion(env) {
  const { readCatalogueVersion } = await import("../_lib/db.js");
  return readCatalogueVersion(env);
}

export async function onRequestGet({ request, env }) {
  if (!(await isAdminRequest({ request, env }))) return fail("Unauthorized", 401);

  const url = new URL(request.url);
  const sample = url.searchParams.get("sample");
  const wantDaily = url.searchParams.get("daily") === "1";
  const wantExplain = url.searchParams.get("explain") === "1";

  /* Toggle the sampler first: it is the only setting this endpoint changes. */
  let sampling = samplingState(env);
  if (sample === "1" || sample === "0") {
    sampling = setSampling(env, sample === "1");
  }

  /* The ledger is cheap (a handful of rows) and is the only thing that can
     answer "how many rows did today actually cost". */
  let daily = null;
  if (wantDaily) {
    try {
      daily = await dailyRowsRead(env);
    } catch (error) {
      daily = { error: String((error && error.message) || error) };
    }
  }

  /* The traffic mix: what fraction of requests are crawlers. A read bill
     without this is a number you cannot act on. */
  let traffic = null;
  try {
    traffic = await dailyTraffic(env);
  } catch (error) {
    traffic = { error: String((error && error.message) || error) };
  }

  let measurements = null;
  let explain = null;
  if (url.searchParams.get("run") !== "0") {
    try {
      measurements = await measure(env);
    } catch (error) {
      measurements = { error: String((error && error.message) || error) };
    }
  }

  if (wantExplain) {
    try {
      explain = await explainQueries(env);
    } catch (error) {
      explain = { error: String((error && error.message) || error) };
    }
  }

  return Response.json(
    {
      generatedAt: new Date().toISOString(),
      sampling,
      limit: {
        rowsPerDay: D1_DAILY_LIMIT_ROWS,
        warningAt: Math.round(D1_DAILY_LIMIT_ROWS * 0.6)
      },
      /* Per-route cost of the real code, measured just now. */
      measurements,
      /* Accumulated per-day ledger, when sampling was on. */
      daily,
      /* Who is asking: browser vs Googlebot vs other crawlers. */
      traffic,
      /* Which statements are index-backed. */
      explain,
      howToRead: {
        rowsRead:
          "Every row a statement walks, not the rows it returns. COUNT(*) on a full table costs every row.",
        coldVsWarm:
          "The first request in a 30-second window reads D1; every other request in that window is answered from the edge cache and costs 0."
      }
    },
    { headers: { "cache-control": "no-store", "x-robots-tag": "noindex" } }
  );
}

/* ---- the measurement ---------------------------------------------------- */

/**
 * Replays each route with the D1 binding metered, twice: once with a cold
 * cache (what D1 actually has to do) and once warm (what a normal visitor
 * costs). Both numbers matter, and the difference is the point of the whole
 * exercise.
 */
async function measure(env) {
  const rows = [];
  for (const route of routesToMeasure()) {
    const cold = await timed(env, route, true);
    const warm = await timed(env, route, false);
    rows.push({
      route: route.name,
      cold: { rowsRead: cold.rowsRead, queries: cold.queries, ms: cold.ms },
      warm: { rowsRead: warm.rowsRead, queries: warm.queries, ms: warm.ms },
      topQueries: cold.byRowsRead.slice(0, 5),
      errors: [...(cold.errors || []), ...(warm.errors || [])]
    });
  }

  /* The whole site's top 10, aggregated across every measured route. */
  const aggregate = new Map();
  for (const row of rows) {
    for (const query of row.topQueries) {
      const entry = aggregate.get(query.query) || { query: query.query, calls: 0, rowsRead: 0 };
      entry.calls += query.calls;
      entry.rowsRead += query.reads;
      aggregate.set(query.query, entry);
    }
  }
  const top10 = [...aggregate.values()].sort((a, b) => b.rowsRead - a.rowsRead).slice(0, 10);

  /* Keep this run's per-route numbers in the isolate, so a later request for
     the diagnostics page shows the last measurement instead of nothing. */
  rememberRouteCosts(
    rows.map((row) => ({
      route: row.route,
      cold: row.cold,
      warm: row.warm
    }))
  );

  /* Keep the numbers for the daily ledger even without the sampler. */
  try {
    await recordUsage(env, "diagnostics:run", {
      queries: rows.reduce((sum, row) => sum + row.cold.queries, 0),
      rowsRead: rows.reduce((sum, row) => sum + row.cold.rowsRead, 0),
      hits: 1
    });
  } catch (error) {
    /* The ledger is best effort. */
  }

  return { routes: rows, top10, costs: snapshotRouteCosts() };
}

async function timed(env, route, cold) {
  /* Cold: the isolate memo is dropped so the edge cache and D1 are reached the
     way the first request of a window reaches them. Warm: the memo is kept,
     which is exactly what a burst of visitors shares. */
  if (cold) forgetSnapshot();

  const handle = beginMetrics(route.name);
  const metered = meteredEnv(env);
  let error = null;
  const started = Date.now();
  try {
    await route.run(metered);
  } catch (caught) {
    error = String((caught && caught.message) || caught);
  }
  const result = handle.finish();
  return {
    rowsRead: result.rowsRead,
    queries: result.queries,
    ms: Date.now() - started,
    byRowsRead: result.byRowsRead,
    errors: error ? [error] : []
  };
}

/* ---- EXPLAIN QUERY PLAN ------------------------------------------------- */

/* Every statement the project issues, written out once so the plan report and
   the code cannot drift apart silently. */
const PROJECT_QUERIES = [
  { label: "snapshot count", sql: "SELECT COUNT(*) AS total FROM videos WHERE video_url <> '' OR embed_url <> '' OR embed_post <> ''", args: [] },
  {
    label: "snapshot page",
    sql: "SELECT id,title,creator,thumbnail_url,video_url,embed_url,embed_type,embed_post,duration,duration_seconds,\"views\",tag,tags,caption,orientation,featured,pinned,share_image_url FROM videos WHERE video_url <> '' OR embed_url <> '' OR embed_post <> '' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
    args: [100, 0]
  },
  { label: "video by id", sql: "SELECT * FROM videos WHERE id = ?", args: [1] },
  { label: "settings (public)", sql: "SELECT key, value FROM settings", args: [] },
  { label: "settings (one key)", sql: "SELECT value FROM settings WHERE key = ?", args: ["catalogue_version"] },
  { label: "descriptions", sql: "SELECT key, value FROM settings WHERE key = ? OR key LIKE ?", args: ["site_description", "category_desc:%"] },
  { label: "mirror: known ids", sql: "SELECT source_id FROM videos WHERE source = ?", args: ["bot"] },
  { label: "mirror: deleted ids", sql: "SELECT source_id FROM deleted_sources WHERE source = ?", args: ["bot"] },
  { label: "admin: all videos", sql: "SELECT * FROM videos ORDER BY featured DESC, pinned DESC, created_at DESC, id DESC", args: [] },
  { label: "login attempt by ip", sql: "SELECT count, first_at, blocked_until FROM login_attempts WHERE ip = ?", args: ["1.1.1.1"] },
  { label: "usage ledger", sql: "SELECT route, queries, rows_read FROM read_usage WHERE day = ?", args: ["2026-01-01"] }
];

async function explainQueries(env) {
  const out = [];
  for (const query of PROJECT_QUERIES) {
    try {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).bind(...query.args).all();
      const detail = (results || []).map((row) => String(row.detail || "")).join(" | ");
      out.push({
        label: query.label,
        plan: detail,
        /* A plan without "USING INDEX"/"USING COVERING INDEX" on a table with
           more than a handful of rows is a full table scan. */
        fullScan: /SCAN (?!.*INDEX)/.test(detail) || /TEMP B-TREE/.test(detail)
      });
    } catch (error) {
      out.push({ label: query.label, error: String((error && error.message) || error) });
    }
  }
  return out;
}
