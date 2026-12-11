/* ============================================================================
   THE DAILY ROWS-READ LEDGER
   ----------------------------------------------------------------------------
   D1's free plan allows 5,000,000 rows read per day. The dashboard shows the
   number, but only after it has been spent. This keeps a running total the
   admin can see on the diagnostics page, with a warning at 60%.

   Two sources, deliberately separate:

   - SAMPLING (off by default). Switching it on makes the middleware record
     every public request's real rows_read into `read_usage`, keyed by day and
     route. It costs one small write per SAMPLED request and nothing when off,
     so it is safe to turn on for a day to see where the traffic goes.

   - DIAGNOSTICS. A ?run=1 measurement always records its own total, so the
     after-numbers in the report come from the same ledger.

   The table is tiny by construction: at most one row per (day, route), so a
   full day is a few dozen rows and reading it costs a few dozen rows.
   ========================================================================== */

import { ensureSchema } from "./db.js";

/* The free-plan allowance, and where the warning starts. */
export const D1_DAILY_LIMIT_ROWS = 5_000_000;
export const WARNING_FRACTION = 0.6;

/** Sampling is a per-isolate switch, mirrored into the edge cache so it
    survives an isolate restart for a few minutes. Off unless explicitly on. */
let samplingOn = false;
const SAMPLING_KEY = "https://bootymansion.com/__diag/sampling";

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Current state, from the isolate (the cheap path). */
export function samplingState() {
  return { enabled: samplingOn, since: samplingOn ? today() : null };
}

/**
 * Turns sampling on or off. Also stored in the edge cache so a worker restart
 * does not silently switch it back off, and so other isolates see it.
 */
export function setSampling(env, enabled) {
  samplingOn = Boolean(enabled);
  try {
    const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
    if (cache) {
      cache.put(
        new Request(SAMPLING_KEY),
        new Response(enabled ? "1" : "0", {
          status: 200,
          headers: { "content-type": "text/plain", "cache-control": "public, max-age=86400" }
        })
      );
    }
  } catch (error) {
    /* Best effort. */
  }
  return samplingState(env);
}

/** Reads the persisted switch (used by the middleware on a cold isolate). */
export async function samplingEnabled() {
  if (samplingOn) return true;
  try {
    const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
    if (!cache) return false;
    const hit = await cache.match(new Request(SAMPLING_KEY));
    return Boolean(hit) && (await hit.text()) === "1";
  } catch (error) {
    return false;
  }
}

/**
 * Adds one request's cost to today's ledger.
 *
 * `INSERT ... ON CONFLICT DO UPDATE` is one statement and one row, so the
 * ledger itself can never become a read that matters.
 */
export async function recordUsage(env, route, { queries = 0, rowsRead = 0, hits = 1 } = {}) {
  if (!env || !env.DB) return false;
  try {
    await ensureSchema(env);
    await env.DB
      .prepare(
        "INSERT INTO read_usage (day, route, queries, rows_read, hits, last_at) " +
          "VALUES (?, ?, ?, ?, ?, datetime('now')) " +
          "ON CONFLICT(day, route) DO UPDATE SET " +
          "queries = queries + excluded.queries, " +
          "rows_read = rows_read + excluded.rows_read, " +
          "hits = hits + excluded.hits, " +
          "last_at = datetime('now')"
      )
      .bind(today(), String(route).slice(0, 80), Math.max(0, Math.round(queries)), Math.max(0, Math.round(rowsRead)), Math.max(0, Math.round(hits)))
      .run();
    return true;
  } catch (error) {
    /* A ledger that cannot be written must never fail a request. */
    return false;
  }
}

/* ---- who is asking -------------------------------------------------------
   The traffic mix is what tells you whether a read bill is visitors or
   crawlers. Classification is a cheap regex on the User-Agent; the count is
   accumulated IN MEMORY and flushed as one UPSERT per family per minute, so
   measuring the mix cannot itself become the read bill. */

export const TRAFFIC_FAMILIES = ["googlebot", "bingbot", "other-bot", "browser", "none"];

export function classifyUserAgent(ua) {
  const value = String(ua || "");
  if (!value) return "none";
  if (/googlebot|google-inspectiontool|storebot-google|googleother/i.test(value)) return "googlebot";
  if (/bingbot|bingpreview|adidxbot/i.test(value)) return "bingbot";
  if (/bot|crawler|spider|slurp|facebookexternalhit|embedly|quora link preview|whatsapp|telegrambot|discordbot|semrush|ahrefs|mj12|dotbot|petalbot|yandex|baidu|sogou|headless|python-requests|curl|wget|go-http-client|okhttp|axios|monitor|uptime|pingdom/i.test(value)) {
    return "other-bot";
  }
  return "browser";
}

/* day|family -> hits, flushed once a minute. */
const trafficCounts = new Map();
let trafficFlushedAt = 0;
const TRAFFIC_FLUSH_MS = 60 * 1000;

/** Counts one request. No I/O: this is called on every guarded request. */
export function noteTraffic(ua) {
  const family = classifyUserAgent(ua);
  const key = `${today()}|${family}`;
  trafficCounts.set(key, (trafficCounts.get(key) || 0) + 1);
  return family;
}

/**
 * Writes the accumulated counts, at most once a minute and only when there is
 * something to write. Called from the middleware's finish path.
 */
export async function flushTraffic(env) {
  if (!trafficCounts.size) return false;
  if (Date.now() - trafficFlushedAt < TRAFFIC_FLUSH_MS) return false;
  trafficFlushedAt = Date.now();
  const pending = [...trafficCounts.entries()];
  trafficCounts.clear();
  if (!env || !env.DB) return false;
  try {
    /* NO ensureSchema HERE. The traffic table is created by the schema
       bootstrap; calling the bootstrap from the counting path would put 31
       statements on every route that flushes. If the table is missing the
       batch fails and is swallowed, which is the correct trade: measurement
       never costs the thing it is measuring. */
    const seed = env.DB.prepare(
      "INSERT INTO traffic_usage (day, family, hits, last_at) VALUES (?, ?, ?, datetime('now')) " +
        "ON CONFLICT(day, family) DO UPDATE SET hits = hits + excluded.hits, last_at = datetime('now')"
    );
    const statements = [];
    for (const [key, hits] of pending) {
      const [day, family] = key.split("|");
      statements.push(seed.bind(day, family, hits));
    }
    /* One batch: adding the traffic mix to the ledger costs ONE D1 call a
       minute per isolate, not one per request. */
    await env.DB.batch(statements);
    return true;
  } catch (error) {
    /* A ledger that cannot be written must never fail a request. */
    return false;
  }
}

/** Today's request counts by family, plus the share of each. */
export async function dailyTraffic(env) {
  const day = today();
  const { results } = await env.DB
    .prepare("SELECT family, hits FROM traffic_usage WHERE day = ? ORDER BY hits DESC")
    .bind(day)
    .all();
  const rows = (results || []).map((row) => ({
    family: String(row.family || ""),
    hits: Number(row.hits) || 0
  }));
  const total = rows.reduce((sum, r) => sum + r.hits, 0);
  return {
    day,
    total,
    families: rows.map((r) => ({
      ...r,
      percent: total ? Math.round((r.hits / total) * 1000) / 10 : 0
    }))
  };
}

/**
 * Today's total, the split by route, and the projection.
 *
 * The estimate is simply today's accumulated total so far. A "projection" is
 * only meaningful once the day is under way, so it is included with the
 * fraction of the day that has elapsed.
 */
export async function dailyRowsRead(env) {
  await ensureSchema(env);
  const day = today();
  const { results } = await env.DB
    .prepare("SELECT route, queries, rows_read, hits, last_at FROM read_usage WHERE day = ? ORDER BY rows_read DESC")
    .bind(day)
    .all();

  const routes = (results || []).map((row) => ({
    route: String(row.route || ""),
    queries: Number(row.queries) || 0,
    rowsRead: Number(row.rows_read) || 0,
    hits: Number(row.hits) || 0,
    lastAt: row.last_at || ""
  }));

  const total = routes.reduce((sum, row) => sum + row.rowsRead, 0);
  const hits = routes.reduce((sum, row) => sum + row.hits, 0);
  const now = new Date();
  const elapsed = (now.getUTCHours() * 60 + now.getUTCMinutes()) / 1440;
  const projected = elapsed > 0.02 ? Math.round(total / elapsed) : null;
  const fraction = total / D1_DAILY_LIMIT_ROWS;

  return {
    day,
    enabled: samplingOn,
    total: {
      rowsRead: total,
      queries: routes.reduce((sum, row) => sum + row.queries, 0),
      hits
    },
    perHit: hits ? Math.round((total / hits) * 10) / 10 : 0,
    budget: {
      limit: D1_DAILY_LIMIT_ROWS,
      used: total,
      fraction: Math.round(fraction * 1000) / 1000,
      percent: Math.round(fraction * 1000) / 10,
      warningAt: Math.round(D1_DAILY_LIMIT_ROWS * WARNING_FRACTION),
      warning: fraction >= WARNING_FRACTION,
      projectedAtMidnight: projected
    },
    routes
  };
}

/**
 * The last measured cost of each route (kept in the isolate so the diagnostics
 * page can show "before/after" without re-running the measurement).
 */
let routeCosts = null;

export function snapshotRouteCosts() {
  return routeCosts;
}

export function rememberRouteCosts(costs) {
  routeCosts = costs;
}
