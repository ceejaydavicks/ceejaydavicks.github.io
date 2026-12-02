/* ============================================================================
   GET /api/settings – public site settings
   PUT /api/settings – admin update (session required)

   The public payload is exactly `{ settings: publicSettings(...) }`: site name,
   Telegram link, the Live chat link and the three ad placements. Nothing else
   from the admin panel is ever returned here.

   Cache: at most 60 seconds, at the edge and in the browser (SETTINGS_CACHE in
   ../_lib/edge-cache.js). The admin panel reads its own copy with `?admin=1`,
   which requires the session and bypasses every cache, so the panel always
   shows exactly what was saved.
   ========================================================================== */

import { isAdminRequest } from "../_lib/auth.js";
import { ensureSchema, publicSettings, readSettings, writeSettings, writeAdSettings } from "../_lib/db.js";
import { cachedResponse, SETTINGS_CACHE } from "../_lib/edge-cache.js";
import { cleanText, fail, safeHttpUrl } from "../_lib/http.js";
import { parseAdSnippet } from "../_lib/ad-code.js";

/* The admin panel's own copy of the settings never passes through a cache. */
const ADMIN_CACHE_CONTROL = "no-store";

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const admin = url.searchParams.get("admin") === "1";

  /* The admin panel reads its own copy of the settings (all fields). It is
     authenticated and never cached. */
  if (admin) {
    if (!(await isAdminRequest({ request, env }))) return fail("Unauthorized", 401);
    await ensureSchema(env);
    const settings = await readSettings(env);
    return Response.json({ settings }, { headers: { "cache-control": ADMIN_CACHE_CONTROL } });
  }

  /* Settings are read on every public page load. A short edge cache removes a
     D1 round trip for almost every visitor without ever keeping a change back
     for more than SETTINGS_CACHE's TTL. */
  return cachedResponse(request, async () => {
    await ensureSchema(env);
    const settings = await readSettings(env);
    return Response.json(
      { settings: publicSettings(settings) },
      {
        headers: {
          "cache-control": SETTINGS_CACHE,
          "content-type": "application/json; charset=utf-8",
          "x-content-type-options": "nosniff"
        }
      }
    );
  });
}

/* ---- write ------------------------------------------------------------- */

function urlField(body, field, label, { httpsOnly = false } = {}) {
  if (!(field in body)) return null;
  const raw = typeof body[field] === "string" ? body[field].trim() : "";
  if (!raw) return { value: "" };

  const url = safeHttpUrl(raw);
  if (!url) return { error: `${label} must be a valid http(s) URL.` };
  if (httpsOnly && !/^https:\/\//i.test(url)) {
    return { error: `${label} must be an https:// URL.` };
  }
  return { value: url };
}

/* Reads one ad placement from the request body. `raw` is the pasted snippet;
   only its parsed script address/attributes (and, for the native banner, its
   container div id) are stored. */
function adPatch(body, slot, { needsContainer = false, label = "Ad" } = {}) {
  const input = body.ads && typeof body.ads === "object" ? body.ads[slot] : null;
  if (!input || typeof input !== "object") return {};

  const patch = {};
  if ("enabled" in input) patch.enabled = input.enabled === true || input.enabled === "true" || input.enabled === 1;

  if ("code" in input) {
    const parsed = parseAdSnippet(input.code, { needsContainer });
    if (!parsed.ok) return { error: `${label}: ${parsed.error}` };

    if (parsed.src) {
      patch.src = parsed.src;
      patch.attrs = parsed.attrs;
      if (needsContainer) patch.containerId = parsed.containerId || "";
    } else {
      /* An empty box saves as "nothing set" — the toggle is switched off with
         it so an enabled ad can never point at an empty address. */
      patch.src = "";
      patch.attrs = {};
      if (needsContainer) patch.containerId = "";
      patch.enabled = false;
    }
  }

  return { patch };
}

export async function onRequestPut({ request, env }) {
  if (!(await isAdminRequest({ request, env }))) return fail("Unauthorized", 401);

  let body;
  try {
    body = await request.json();
  } catch (error) {
    return fail("Invalid JSON body");
  }
  if (!body || typeof body !== "object") return fail("Invalid JSON body");

  const patch = {};

  if ("siteName" in body) {
    const siteName = cleanText(body.siteName, 60);
    if (!siteName) return fail("Site name cannot be empty.", 422);
    patch.siteName = siteName;
  }

  const telegram = urlField(body, "telegramUrl", "Telegram link");
  if (telegram && telegram.error) return fail(telegram.error, 422);
  if (telegram) patch.telegramUrl = telegram.value;

  /* The Live chat button opens an external, sponsored page: https only. The
     stored key and field name are unchanged, so a saved link keeps working. */
  const camGirls = urlField(body, "camGirlsUrl", "Live chat link", { httpsOnly: true });
  if (camGirls && camGirls.error) return fail(camGirls.error, 422);
  if (camGirls) patch.camGirlsUrl = camGirls.value;

  /* Where the Telegram bot's own catalogue is mirrored from. "off" switches
     the mirror off; an empty value falls back to the built-in default. */
  if ("botFeedUrl" in body) {
    const raw = typeof body.botFeedUrl === "string" ? body.botFeedUrl.trim() : "";
    if (raw.toLowerCase() === "off") {
      patch.botFeedUrl = "off";
    } else {
      const url = safeHttpUrl(raw);
      if (raw && !url) return fail('The bot feed URL must be a valid http(s) URL (or "off").', 422);
      patch.botFeedUrl = url;
    }
  }

  const ads = {};
  const placements = [
    ["popunder", "Popunder"],
    ["socialBar", "Social bar"],
    ["nativeBanner", "Native banner"]
  ];
  for (const [slot, label] of placements) {
    const result = adPatch(body, slot, { needsContainer: slot === "nativeBanner", label });
    if (result.error) return fail(result.error, 422);
    if (result.patch) ads[slot] = result.patch;
  }

  await ensureSchema(env);
  let settings = await writeSettings(env, patch);
  if (Object.keys(ads).length) settings = await writeAdSettings(env, ads);

  /* The admin gets the full record back, so every status line can be redrawn
     from what the server actually stored (not from what was typed). */
  return Response.json({ settings }, { headers: { "cache-control": ADMIN_CACHE_CONTROL } });
}
