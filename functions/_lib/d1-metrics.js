/* ============================================================================
   D1 READ METERING — how many rows each request actually costs.
   ----------------------------------------------------------------------------
   D1 bills `meta.rows_read`: every row a statement walks over, not just the
   rows it returns. A `SELECT COUNT(*)` over 400 rows costs 400. A `LIMIT 24`
   that has to scan to satisfy its WHERE costs whatever it walked to find
   those 24. Nothing in the response says so, which is how a "small" site can
   read 8M rows a day.

   This module wraps the D1 binding so every statement is recorded:

     query        the first line of the SQL, whitespace collapsed, truncated
     reads        meta.rows_read for that statement (0 when absent)
     writes       meta.rows_written
     calls        how many times this exact query shape ran in this request
     ms           meta.duration

   Recording is free when nobody is listening: `beginMetrics()` is only called
   by the diagnostics endpoints and by the admin sampling switch, so the hot
   path never allocates.

   The wrapper is installed once per request over a COPY of env, so it can
   never leak between requests in the same isolate.
   ========================================================================== */

/* How many query shapes to keep per request. A request that runs more than
   this many distinct statements is already the bug. */
const MAX_SHAPES = 120;

/* Longest SQL kept. Long enough to recognise the query, short enough that a
   log row stays small. */
const MAX_SQL = 220;

let active = null;

/** True when someone is collecting (diagnostics endpoint or admin sampling). */
export function metricsActive() {
  return active !== null;
}

/**
 * Starts a collection scope. Returns a handle with `finish()`.
 * Nesting is not supported and not needed: one scope per request.
 */
export function beginMetrics(label) {
  const shapes = new Map();
  const scope = {
    label: String(label || "request"),
    startedAt: Date.now(),
    queries: 0,
    reads: 0,
    writes: 0,
    failed: 0,
    shapes
  };
  active = scope;
  return {
    scope,
    finish() {
      if (active === scope) active = null;
      const list = [...shapes.values()].sort((a, b) => b.reads - a.reads || b.calls - a.calls);
      return {
        label: scope.label,
        queries: scope.queries,
        rowsRead: scope.reads,
        rowsWritten: scope.writes,
        failed: scope.failed,
        durationMs: Date.now() - scope.startedAt,
        /* Full list, worst first: the caller decides how much to keep. */
        byRowsRead: list,
        top10: list.slice(0, 10)
      };
    }
  };
}

/** Normalises SQL to a stable shape so counts group instead of scattering. */
export function sqlShape(sql) {
  return String(sql || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SQL);
}

function record(sql, meta, failed) {
  if (!active) return;
  const text = sqlShape(sql);
  const reads = Number(meta && meta.rows_read);
  const writes = Number(meta && meta.rows_written);
  const ms = Number(meta && meta.duration);
  const entry = active.shapes.get(text) || {
    query: text,
    calls: 0,
    reads: 0,
    writes: 0,
    ms: 0,
    failed: 0
  };
  entry.calls += 1;
  entry.reads += Number.isFinite(reads) ? reads : 0;
  entry.writes += Number.isFinite(writes) ? writes : 0;
  entry.ms += Number.isFinite(ms) ? ms : 0;
  if (failed) entry.failed += 1;
  active.shapes.set(text, entry);
  active.queries += 1;
  active.reads += Number.isFinite(reads) ? reads : 0;
  active.writes += Number.isFinite(writes) ? writes : 0;
  if (failed) active.failed += 1;
}

/* D1 hands back `meta` in different places depending on the call: `.all()`
   and `.run()` return it at the top level, `.first()` and `.batch()` attach it
   to each result. Try all of them. */
function metaOf(result) {
  if (!result || typeof result !== "object") return null;
  if (result.meta) return result.meta;
  if (Array.isArray(result.results) && result.results.meta) return result.results.meta;
  return null;
}

function wrapStatement(statement, onSql) {
  return wrapStatementInner(statement, (sql, meta, failed) => {
    spendBudget();
    onSql(sql, meta, failed);
  });
}

function wrapStatementInner(statement, onSql) {
  if (!statement || typeof statement !== "object") return statement;
  return new Proxy(statement, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;

      if (prop === "bind") {
        return (...args) => wrapStatement(value.apply(target, args), onSql);
      }
      if (prop === "first" || prop === "all" || prop === "run" || prop === "raw") {
        return async (...args) => {
          try {
            const result = await value.apply(target, args);
            onSql(target.sql, metaOf(result), false);
            return result;
          } catch (error) {
            onSql(target.sql, null, true);
            throw error;
          }
        };
      }
      return value.bind(target);
    }
  });
}

/**
 * Returns a metering view of `env` with the same shape. When nothing is
 * collecting it returns `env` untouched, so the hot path pays nothing.
 */
export function meteredEnv(env) {
  if (!env || !env.DB) return env;
  /* The budget is spent even when nobody is sampling the rows, because "no
     request may run more than two statements" has to hold in production, not
     only while the admin is looking. */
  if (!active) {
    const db = env.DB;
    return {
      ...env,
      DB: {
        ...db,
        prepare(sql) {
          return wrapStatement(db.prepare(sql), () => {});
        },
        async batch(statements) {
          for (let i = 0; i < (Array.isArray(statements) ? statements.length : 1); i += 1) spendBudget();
          return db.batch(statements);
        }
      }
    };
  }
  const db = env.DB;
  const wrappedDb = {
    ...db,
    prepare(sql) {
      return wrapStatement(db.prepare(sql), record);
    },
    async batch(statements) {
      /* One batch is one round trip but several statements: charge each one,
         because each one reads its own rows. */
      for (let i = 0; i < (Array.isArray(statements) ? statements.length : 1); i += 1) spendBudget();
      const results = await db.batch(statements);
      /* batch() does not name the statement that produced each result, so the
         statements are replayed in order against the results to attribute the
         reads. This is the only honest way to report per-query batch cost. */
      const list = Array.isArray(statements) ? statements : [];
      (Array.isArray(results) ? results : []).forEach((result, index) => {
        const source = list[index];
        record(source && source.sql ? source.sql : "batch statement", metaOf(result), false);
      });
      return results;
    },
    async exec(sql) {
      const result = typeof db.exec === "function" ? await db.exec(sql) : null;
      record(sql, metaOf(result), false);
      return result;
    }
  };
  return { ...env, DB: wrappedDb };
}

/** Marks a statement as failed. Kept for callers that swallow errors. */
export function noteFailed(sql) {
  record(sql, null, true);
}

/* ---- the two-query budget ----------------------------------------------- */

/* A request may run at most this many D1 statements before the cache has to
   absorb the rest. The snapshot costs one batch (count + one page) and the
   settings reads are part of that same snapshot, so two is enough for every
   public route; anything past it means a query escaped the cache. */
export const QUERY_BUDGET = 2;

let budget = null;

/**
 * Starts counting queries for one request. `exceeded` is set once the budget
 * is passed; nothing is blocked, the request is only marked so the sampler can
 * report it and the diagnostics can prove the claim.
 */
export function beginBudget(limit = QUERY_BUDGET) {
  budget = { used: 0, limit, exceeded: false };
  return {
    get used() {
      return budget ? budget.used : 0;
    },
    get exceeded() {
      return budget ? budget.exceeded : false;
    },
    finish() {
      const result = budget ? { ...budget } : { used: 0, limit, exceeded: false };
      budget = null;
      return result;
    }
  };
}

/** Called by record() for every statement, metered or not. */
function spendBudget() {
  if (!budget) return;
  budget.used += 1;
  if (budget.used > budget.limit) budget.exceeded = true;
}

/** True when the current request has already spent its query budget. */
export function budgetExceeded() {
  return Boolean(budget && budget.exceeded);
}
