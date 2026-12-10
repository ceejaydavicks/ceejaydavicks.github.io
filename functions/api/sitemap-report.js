/* GET /api/sitemap-report — what the sitemaps contain, and what they left out.
   ----------------------------------------------------------------------------
   Counts, the exact URLs to submit in Search Console, and one line per video the
   sitemaps skipped with the reason. This exists so "is every video in there?"
   is answerable without downloading and counting five XML files.

   Admin only, never cached: the report lists titles of rows that are NOT
   published (a skip may name an unpublished video), so it must not be public.

   The sitemaps themselves are public and need no login — they are what a
   crawler reads. Only this summary is fenced. */
import { isAdminRequest } from "../_lib/auth.js";
import { fail } from "../_lib/http.js";
import { sitemapReport } from "../_lib/sitemap.js";

export async function onRequestGet({ request, env }) {
  if (!(await isAdminRequest({ request, env }))) return fail("Unauthorized", 401);

  let report;
  try {
    report = await sitemapReport(env);
  } catch (error) {
    return fail(`The sitemap report could not be built: ${error && error.message ? error.message : "unknown error"}`, 500);
  }

  return Response.json(report, {
    headers: { "cache-control": "no-store" }
  });
}
