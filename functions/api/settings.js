/* ============================================================================
   GET /api/settings – public site settings
   PUT /api/settings – admin update (session required)

   The public payload is exactly `{ settings: publicSettings(...) }`: site name,
   Telegram link, the Live chat link, the Smart direct link and the three ad
   placements. Nothing else from the admin panel is ever returned here.

   EACH AD OBEYS ITS OWN SWITCH. publicSettings() publishes an ad (or the Smart
   direct link) only while it is enabled AND has a saved https address; a
   disabled ad is sent as `{enabled:false, src:"", attrs:{}}` — the code stays
   in the database for the admin, but its address never leaves the server. A
   PUT that carries only `enabled` for a slot (the panel's checkbox) changes
   the switch and leaves the saved code alone, so ticking it again brings the
   same address straight back.

   The page descriptions (the home page introduction and one optional
   introduction per category) are edited in the same panel and saved through
   the same PUT, but they are NOT part of the public settings payload: they are
   rendered into the HTML of the page they belong to.

   Cache: revalidated by the browser on every load (ETag → 304 when nothing
   changed), at most 30 seconds in a shared/edge cache, and keyed by the
   database content version on the public site (SETTINGS_CACHE in
   ../_lib/edge-cache.js). The admin panel reads its own copy with `?admin=1`,
   which requires the session and bypasses every cache, so the panel always
   shows exactly what was saved.
   ========================================================================== */

import { isAdminRequest } from "../_lib/auth.js";
import {
  bumpCatalogueVersion,
  ensureSchema,
  publicSettings,
  readDescriptions,
  readSettings,
  writeAdSettings,
  writeDescriptions,
  writeSettings
} from "../_lib/db.js";
import { readCatalogueSnapshot, SETTINGS_ONLY } from "../_lib/catalogue-cache.js";
import { cachedJson, purgeCacheEntry, SETTINGS_CACHE } from "../_lib/edge-cache.js";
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
    const { siteDescription, categoryDescriptions } = await readDescriptions(env);
    return Response.json(
      { settings: { ...settings, siteDescription, categoryDescriptions } },
      { headers: { "cache-control": ADMIN_CACHE_CONTROL } }
    );
  }

  /* Settings are read on every public page load.

     They used to be a `SELECT key, value FROM settings` on every one of those
     loads — a whole-table read for 15 values that change a few times a year.
     They now come from the shared catalogue snapshot (which reads settings
     once, alongside the catalogue, and caches both under the content version).
     A normal page load therefore costs ZERO D1 reads; a save bumps the version,
     which makes the old snapshot unreachable immediately.

     The browser still revalidates with an ETag, so an unchanged payload is a
     byte-free 304. */
  return cachedJson(request, {
    cacheControl: SETTINGS_CACHE,
    make: async () => {
      let snapshot;
      try {
        /* SETTINGS_ONLY: this route answers from the settings map, so it must
           not pull the catalogue. Before this it read all 423 videos to return
           three values, on every cold settings request. */
        snapshot = await readCatalogueSnapshot(env, { want: SETTINGS_ONLY });
      } catch (error) {
        /* No snapshot and no stale copy: fall back to ONE direct read rather
           than serving an empty settings object (which would blank the Live
           chat link and the ads). No ensureSchema here: running the whole
           schema-bootstrap batch (31 statements) to answer a settings request
           is exactly the kind of read this change exists to remove. */
        const settings = await readSettings(env);
        return JSON.stringify({ settings: publicSettings(settings) });
      }
      if (!snapshot.settings) {
        const settings = await readSettings(env);
        return JSON.stringify({ settings: publicSettings(settings) });
      }
      return JSON.stringify({ settings: publicSettings(snapshot.settings) });
    }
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

/* ---- smart direct link -------------------------------------------------
   One https address, opened on the first video tap on the public site.
   Nothing about any ad network is hardcoded here: the field stores whatever
   address the admin saves and nothing is published while it is empty or
   disabled. https only (http, javascript:, data: and anything unparsable are
   refused with a clear message), 2000 characters maximum, and the minutes
   value is a whole number of minutes. Exported for the tests. */
export function smartLinkPatch(body) {
  const patch = {};
  let hasUrl = false;
  let url = "";

  if ("smartLinkUrl" in body) {
    hasUrl = true;
    const raw = typeof body.smartLinkUrl === "string" ? body.smartLinkUrl.trim() : "";
    if (raw) {
      if (raw.length > 2000) {
        return { error: "The Smart direct link must be 2000 characters or fewer." };
      }
      const parsed = safeHttpUrl(raw, 2000);
      if (!parsed) {
        return {
          error: "The Smart direct link must be a valid https:// URL. http://, javascript: and data: links are refused."
        };
      }
      if (!/^https:\/\//i.test(parsed)) {
        return { error: "The Smart direct link must be an https:// URL. http:// links are refused." };
      }
      url = parsed;
    }
    patch.smartDirectUrl = url;
  }

  if ("smartLinkMinutes" in body) {
    const minutes = Number(body.smartLinkMinutes);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 525600) {
      return { error: "Minimum minutes must be a whole number between 0 and 525600." };
    }
    patch.smartDirectMinutes = String(minutes);
  }

  if ("smartLinkEnabled" in body) {
    const enabled = body.smartLinkEnabled === true || body.smartLinkEnabled === "true" || body.smartLinkEnabled === 1;
    patch.smartDirectEnabled = enabled ? "1" : "0";
  }

  /* An empty address saves as "nothing set" — the feature is switched off with
     it, so an enabled link can never point at nothing. */
  if (hasUrl && !url) patch.smartDirectEnabled = "0";

  return { patch };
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

  /* ---- page descriptions -------------------------------------------------
     Plain text only. Markup is not stored (the admin panel renders these as
     text), so a stray < enters the page as &lt; and never as an element. 800
     characters is roughly 130 words — more than the 60-100 the hint asks for,
     with room to spare. */
  const DESCRIPTIONS_MAX = 800;
  let siteDescription;
  if ("siteDescription" in body) {
    siteDescription = cleanText(body.siteDescription, DESCRIPTIONS_MAX);
    if (typeof body.siteDescription === "string" && body.siteDescription.trim() && !siteDescription) {
      return fail("The site description could not be read. Use plain text.", 422);
    }
  }

  let categoryDescriptions = null;
  if ("categoryDescriptions" in body) {
    const input = body.categoryDescriptions;
    if (input !== null && typeof input !== "object") {
      return fail("Category descriptions must be an object of name → text.", 422);
    }
    categoryDescriptions = {};
    for (const [rawName, rawText] of Object.entries(input || {})) {
      const name = String(rawName || "").trim();
      if (!name) continue;
      if (typeof rawText !== "string") {
        return fail(`The description for “${name}” must be text.`, 422);
      }
      categoryDescriptions[name] = cleanText(rawText, DESCRIPTIONS_MAX);
    }
    if (Object.keys(categoryDescriptions).length > 100) {
      return fail("Too many category descriptions in one save.", 422);
    }
  }

  const smartLink = smartLinkPatch(body);
  if (smartLink.error) return fail(smartLink.error, 422);
  if (smartLink.patch) Object.assign(patch, smartLink.patch);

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

  /* A site name, Telegram link, Live chat link or ad change is page content,
     so the public feeds' cache key moves with it.

     The bump runs AFTER the writes: bumping first left a window in which a
     concurrent read could fill the new version's snapshot with the OLD row.

     The version makes every `/api/…?v=<version>` copy unreachable, but
     `/api/settings` is fetched by the page's own scripts WITHOUT a version
     (assets/ads.js, assets/site-nav-chat.js), so its edge entry would keep
     answering for up to 30 seconds with the settings from before the save —
     which is how a disabled ad stayed disabled-looking in the panel and live
     on the site. It is dropped here by name, so a save is visible on the next
     page load. One cache write per save; nothing per page view. */
  await bumpCatalogueVersion(env);
  try {
    await purgeCacheEntry(new URL("/api/settings", new URL(request.url).origin).href);
  } catch (error) {
    /* Best effort: the 30-second s-maxage is the backstop. */
  }

  if (siteDescription !== undefined || categoryDescriptions) {
    await writeDescriptions(env, { siteDescription, categoryDescriptions });
  }

  /* The admin gets the full record back, so every status line can be redrawn
     from what the server actually stored (not from what was typed). */
  const { siteDescription: storedSite, categoryDescriptions: storedCategories } =
    await readDescriptions(env);
  return Response.json(
    { settings: { ...settings, siteDescription: storedSite, categoryDescriptions: storedCategories } },
    { headers: { "cache-control": ADMIN_CACHE_CONTROL } }
  );
}
