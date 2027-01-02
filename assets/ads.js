/* ============================================================================
   LIVE CHAT BUTTON + THE THREE AD PLACEMENTS
   ----------------------------------------------------------------------------
   Loaded on every public page as a classic (defer) script, after
   assets/catalogue.js. It owns two things only:

   1. The sponsored "Live chat" button, in the home page's top bar and in the
      hamburger drawer. The address comes from the admin panel (stored under
      the same key as before, so a saved link keeps working); when it is empty
      every button is hidden, so nothing is ever shown that links nowhere.

   2. The three ad placements — popunder, social bar and native banner. Nothing
      is hardcoded: each one loads only when the admin saved it AND enabled it.
      The script element is built here in JavaScript from a saved https URL
      (never from pasted HTML), inside try/catch, so a failing ad network can
      never break the page.

   Timing: nothing runs before the age gate has been accepted and the page has
   finished loading (which is also when the preloader hides), so ads never slow
   the first view. The native slot reserves 250px so the page cannot jump, and
   hides itself if the network renders nothing within 5 seconds.
   ========================================================================== */
(function () {
  "use strict";

  if (location.pathname === "/admin" || location.pathname.startsWith("/admin/")) return;

  var NATIVE_MIN_HEIGHT = 250;
  var NATIVE_RENDER_WAIT = 5000;
  /* Ten seconds, not a minute: a switch the admin flips must never be held
     back by a copy this tab made earlier. The server drops its own edge entry
     the moment a save lands (functions/api/settings.js), and the response is
     `no-cache` with an ETag, so a re-read inside this window is usually a 304
     rather than a fresh body. Every new page load revalidates. */
  var SETTINGS_TTL_MS = 10000;
  var SETTINGS_KEY = "bootymansion.adsettings.v1";

  /* ---- small helpers --------------------------------------------------- */

  /* ======================================================================
     0. ?ads_debug=1 — a visible, opt-in report of what each placement did
     ----------------------------------------------------------------------
     The three placements fail in three different places: the switch is off in
     the database, the script is never requested, the request is refused by the
     network, or it loads and renders nothing. Guessing between those from a
     screenshot is impossible, so this prints the answer on the page — only for
     a URL that asks for it. No visitor ever sees it: `ADS_DEBUG` is false
     unless the query string says `ads_debug=1`.
     ====================================================================== */
  var ADS_DEBUG = /(?:\?|&)ads_debug=1(?:&|$)/.test(location.search);
  var debugLines = {};
  var debugPanel = null;

  function renderDebug() {
    if (!ADS_DEBUG) return;
    try {
      if (!debugPanel) {
        debugPanel = document.createElement("pre");
        debugPanel.id = "ads-debug";
        debugPanel.setAttribute("style", "position:fixed;z-index:2147483647;left:6px;top:6px;max-width:92vw;margin:0;padding:8px 10px;border-radius:8px;background:rgba(0,0,0,.86);color:#7CFFB2;font:11px/1.45 ui-monospace,monospace;white-space:pre-wrap;pointer-events:none;");
        (document.body || document.documentElement).appendChild(debugPanel);
      }
      var text = Object.keys(debugLines).map(function (key) { return key + ": " + debugLines[key]; }).join("\n");
      debugPanel.textContent = "ads_debug\n" + text;
    } catch (error) { /* a diagnostic must never break the page */ }
  }

  function debugSet(key, value) {
    if (!ADS_DEBUG) return;
    debugLines[key] = String(value);
    renderDebug();
  }

  function isHttps(value) {
    return typeof value === "string" && /^https:\/\/[^\s]+$/i.test(value.trim());
  }

  /* Safe URLs only: an absolute https address, or a site-relative one that
     resolves to https (the shipped default is "/go" until a link is saved). */
  function absoluteHttps(value) {
    var raw = typeof value === "string" ? value.trim() : "";
    if (!raw) return "";
    try {
      var parsed = new URL(raw, location.href);
      return parsed.protocol === "https:" ? parsed.href : "";
    } catch (error) {
      return "";
    }
  }

  /* ======================================================================
     1. "Live chat"
     ====================================================================== */

  var camUrl = "";

  /* The buttons are static markup with a data attribute, so this can run again
     after any re-render without duplicating a listener. */
  function paintCamLinks() {
    var links = document.querySelectorAll("[data-cam-girls]");
    for (var index = 0; index < links.length; index += 1) {
      var link = links[index];
      if (camUrl) {
        link.href = camUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer sponsored nofollow";
        link.setAttribute("aria-label", "Live chat (sponsored)");
        link.hidden = false;
        link.removeAttribute("aria-hidden");
        link.classList.remove("is-unconfigured");
        link.removeAttribute("aria-disabled");
      } else {
        /* No link saved: the button disappears instead of linking nowhere. */
        link.hidden = true;
        link.removeAttribute("href");
        link.setAttribute("aria-hidden", "true");
      }
    }
  }

  function setCamUrl(value) {
    camUrl = absoluteHttps(value);
    paintCamLinks();
  }

  /* Kept under the original name so any page already calling into it (the
     watch page used to) keeps working. */
  window.CamGirls = {
    setUrl: setCamUrl,
    /* Re-decorates buttons that were rendered after the first paint. */
    refresh: paintCamLinks,
    url: function () { return camUrl; }
  };

  /* ======================================================================
     2. The three ad placements
     ====================================================================== */

  /* One record per placement. Each is injected at most once per page load; the
     native banner owns the page's single slot. */
  var state = {
    config: null,      // the last applied settings.ads object
    popunder: null,    // the <script> currently in <head>
    socialBar: null,   // the <script> currently at the end of <body>
    native: null,      // signature of the ad in the slot
    started: false,
    nativeReset: false
  };

  function adOf(name) {
    var ad = state.config && state.config[name];
    if (!ad || ad.enabled !== true) return null;
    var src = isHttps(ad.src) ? ad.src.trim() : "";
    if (!src) return null;
    return {
      src: src,
      attrs: ad.attrs && typeof ad.attrs === "object" ? ad.attrs : {},
      containerId: typeof ad.containerId === "string" ? ad.containerId.trim() : ""
    };
  }

  function anyAdConfigured() {
    return Boolean(adOf("popunder") || adOf("socialBar") || adOf("nativeBanner"));
  }

  /* Builds the network's script element from the SAVED values only. */
  function injectScript(src, attrs, parent, slot) {
    if (!isHttps(src) || !parent) return null;
    var script = document.createElement("script");
    script.src = src.trim();
    script.async = true;
    script.setAttribute("data-ad-loader", "1");
    var map = attrs && typeof attrs === "object" ? attrs : {};
    if (map["data-cfasync"] === "false" || map["data-cfasync"] === "true") {
      script.setAttribute("data-cfasync", map["data-cfasync"]);
    }
    if (map.fetchpriority === "high" || map.fetchpriority === "low" || map.fetchpriority === "auto") {
      script.setAttribute("fetchpriority", map.fetchpriority);
    }
    /* A failed ad load is ignored — it must never surface as a page error.
       The debug panel (only with ?ads_debug=1) is the one place it is said. */
    script.addEventListener("load", function () { debugSet(slot || "ad", "script LOADED, nothing rendered yet"); });
    script.addEventListener("error", function () { debugSet(slot || "ad", "script BLOCKED or 404 (network/adblock)"); });
    debugSet(slot || "ad", "requested " + script.src);
    parent.appendChild(script);
    return script;
  }

  /* ---- popunder: once, in <head> ---------------------------------------- */
  /* While the Smart direct link (assets/smart-link.js) still holds the first
     pop, the popunder script is held back here so it can never race, block or
     overlay it: the smart link always pops first, and the popunder takes over
     from the next tap (SiteAds.releasePopunder runs after it fires). When no
     smart link is active the gate is always open. */
  function mountPopunder(force) {
    if (!force && window.SmartDirectLink && typeof window.SmartDirectLink.holdsFirstPop === "function"
        && window.SmartDirectLink.holdsFirstPop()) {
      debugSet("popunder", "held: the Smart direct link takes the first tap");
      return;
    }
    var ad = adOf("popunder");
    if (!ad) { debugSet("popunder", "off in the database (or no https address saved)"); return; }
    if (state.popunder) return;
    state.popunder = injectScript(ad.src, ad.attrs, document.head, "popunder") || state.popunder;
  }

  /* ---- social bar: once, at the end of <body> --------------------------- */
  function mountSocialBar() {
    var ad = adOf("socialBar");
    if (!ad) { debugSet("socialbar", "off in the database (or no https address saved)"); return; }
    if (state.socialBar) return;
    var host = document.createElement("div");
    host.className = "ad-socialbar";
    host.setAttribute("data-ad-socialbar", "1");
    document.body.appendChild(host);
    var script = injectScript(ad.src, ad.attrs, host, "socialbar");
    if (!script) {
      debugSet("socialbar", "refused: the address is not https");
      host.remove();
      return;
    }
    state.socialBar = script;
  }

  /* ---- native banner: the page's one slot -------------------------------
     The page decides where the slot sits; this only fills it. A request for
     the script is remembered so a slot that appears later (a view rendered
     after the settings arrived) is still filled exactly once. */
  var nativePending = false;
  var nativeWaiters = 0;

  function nativeTarget() {
    return document.querySelector("[data-ad-native], #ad-native-slot");
  }

  function requestNative() {
    if (!adOf("nativeBanner")) return;
    if (mountNativeBanner()) return;

    /* No slot in the page (yet). Watch for it briefly instead of polling. */
    nativePending = true;
    if (typeof MutationObserver !== "function" || nativeWaiters > 0) return;
    nativeWaiters += 1;
    var observer = new MutationObserver(function () {
      if (!nativePending) {
        observer.disconnect();
        nativeWaiters -= 1;
        return;
      }
      if (mountNativeBanner()) {
        nativePending = false;
        observer.disconnect();
        nativeWaiters -= 1;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    window.setTimeout(function () {
      nativePending = false;
      observer.disconnect();
      nativeWaiters = Math.max(0, nativeWaiters - 1);
    }, 30000);
  }

  function hideNative(target) {
    if (!target) return;
    target.hidden = true;
    target.classList.remove("is-active");
    target.style.minHeight = "";
  }

  function nativeSignature(ad) {
    return [ad.src, ad.containerId, JSON.stringify(ad.attrs || {})].join("|");
  }

  function mountNativeBanner() {
    var ad = adOf("nativeBanner");
    if (!ad || !ad.containerId) return false;
    var target = nativeTarget();
    if (!target) return false;

    var signature = nativeSignature(ad);
    if (state.native === signature && target.querySelector(".ad-native-box")) return true;

    /* A changed setting replaces the slot's contents; nothing is left over. */
    target.replaceChildren();
    state.native = signature;
    /* The page must not move this node again: its own script is watching it. */
    target.dataset.mounted = "1";
    target.hidden = false;
    target.classList.add("is-active");
    /* 250px is reserved the moment the ad is mounted, so scrolling past it
       cannot jump. It is released again if nothing renders. */
    target.style.minHeight = NATIVE_MIN_HEIGHT + "px";

    var box = document.createElement("div");
    box.id = ad.containerId;
    box.className = "ad-native-box";
    target.appendChild(box);

    if (!injectScript(ad.src, ad.attrs, target)) {
      hideNative(target);
      delete target.dataset.mounted;
      state.native = null;
      return false;
    }

    /* Nothing rendered? Take the slot out of the flow completely, so a broken
       network leaves no 250px hole behind. */
    window.setTimeout(function () {
      if (!box.isConnected) return;
      if (box.childElementCount === 0 && !String(box.textContent || "").trim()) hideNative(target);
    }, NATIVE_RENDER_WAIT);
    return true;
  }

  /* THE POPUNDER'S HOLD IS BOUNDED.
     While the Smart direct link is due to pop it takes the first tap, and the
     popunder script is deliberately not loaded until then. But a visitor who
     lands and does not tap a card for a while used to get NO popunder at all on
     that page — enabled, saved, and never requested. That is the "popunder is
     on but does nothing" report. After 8 seconds the hold is dropped so the
     script is ready for whatever the visitor does next; a tap releases it
     immediately, exactly as before. */
  var POPUNDER_HOLD_MAX_MS = 8000;
  var popunderHoldTimer = 0;

  function mountAds() {
    if (state.started || !anyAdConfigured()) {
      if (!anyAdConfigured()) debugSet("settings", "received, but every placement is off");
      return;
    }
    state.started = true;
    debugSet("settings", "received: " + Object.keys(state.config || {}).filter(function (key) { return adOf(key); }).join(", "));
    try { mountPopunder(); } catch (error) { /* never break the page */ }
    try { mountSocialBar(); } catch (error) { /* never break the page */ }
    try { requestNative(); } catch (error) { /* never break the page */ }

    var held = !state.popunder && window.SmartDirectLink &&
      typeof window.SmartDirectLink.holdsFirstPop === "function" && window.SmartDirectLink.holdsFirstPop();
    if (held) {
      window.clearTimeout(popunderHoldTimer);
      popunderHoldTimer = window.setTimeout(function () {
        popunderHoldTimer = 0;
        debugSet("popunder", "released after 8s without a tap");
        try { mountPopunder(true); } catch (error) { /* never break the page */ }
      }, POPUNDER_HOLD_MAX_MS);
    }
  }

  /* ---- apply one settings payload --------------------------------------- */
  function removeAll(marker) {
    var nodes = document.querySelectorAll(marker);
    for (var index = 0; index < nodes.length; index += 1) nodes[index].remove();
  }

  function setAds(ads) {
    var next = ads && typeof ads === "object" ? ads : null;
    var previous = state.config;
    state.config = next;

    if (next) {
      /* A placement that is no longer enabled goes away: its script element is
         removed and the page's slot is emptied. A script that already ran
         cannot be un-run, but nothing new is ever injected. */
      if (!adOf("popunder")) {
        removeAll("head script[data-ad-loader]");
        state.popunder = null;
      }
      if (!adOf("socialBar")) {
        removeAll(".ad-socialbar");
        removeAll("body script[data-ad-loader]");
        state.socialBar = null;
      }
      if (!adOf("nativeBanner")) {
        var slot = nativeTarget();
        if (slot && (slot.childElementCount || state.native)) {
          slot.replaceChildren();
          hideNative(slot);
          delete slot.dataset.mounted;
          state.nativeReset = true;
        }
        state.native = null;
      }
    }

    if (next !== previous) state.started = false;
    if (ADS_DEBUG) {
      window.__adsDebug = state;
      debugSet("switches", Object.keys(next).map(function (key) {
        var ad = next[key];
        var on = ad && ad.enabled === true;
        var hasCode = Boolean(ad && (ad.src || ad.containerId));
        return key + "=" + (on ? "on" : "off") + (hasCode ? "" : " (no code saved)");
      }).join(", "));
    }
    if (!next) return;

    /* Ads wait for the age gate + the page load. mountAds is idempotent, so
       calling it again later (a re-placed slot) costs nothing. */
    whenReady(mountAds);
  }

  /* HOW AN AD IS ALLOWED ONTO THE PAGE.
     Three conditions, in this order, and none of them is negotiable:

       1. the age gate has been accepted (an ad over the gate is not allowed);
       2. the page has finished loading (`load`), which is also when the
          preloader hides — so no ad ever competes with the first paint;
       3. the browser is IDLE (requestIdleCallback), i.e. after the layout and
          the images that matter. Where it does not exist, a short delay after
          `load` stands in for it. The idle wait has a ceiling, so a page that
          never goes idle cannot starve the ad either.

     A slow or failing ad script therefore cannot delay a page opening, a card
     being tapped or a video starting: by the time it is even requested, all
     three of those have already happened. */
  var AD_IDLE_DELAY_MS = 300;
  var AD_IDLE_TIMEOUT_MS = 2000;

  function whenIdle(callback) {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(function () { callback(); }, { timeout: AD_IDLE_TIMEOUT_MS });
      return;
    }
    window.setTimeout(callback, AD_IDLE_DELAY_MS);
  }

  function whenReady(callback) {
    var loaded = document.readyState === "complete";
    var gateTimer = 0;
    var fired = false;

    function gateOpen() {
      var root = document.documentElement;
      if (root.classList.contains("age-locked")) return false;
      if (document.querySelector(".age-gate")) return false;
      return true;
    }

    function run() {
      if (!loaded || fired) return;
      if (!gateOpen()) return;
      fired = true;
      window.clearInterval(gateTimer);
      gateTimer = 0;
      whenIdle(callback);
    }

    if (!loaded) {
      window.addEventListener("load", function () { loaded = true; run(); }, { once: true });
      window.setTimeout(function () { loaded = true; run(); }, 12000);
    }

    /* Accepting the gate removes the overlay and flips the root class. A short
       interval is the smallest thing that catches both, and it stops itself. */
    if (!gateOpen()) {
      gateTimer = window.setInterval(run, 400);
      window.setTimeout(function () { window.clearInterval(gateTimer); }, 10 * 60 * 1000);
    }

    run();
  }

  window.SiteAds = {
    setConfig: setAds,
    /* Called by a page after it (re)renders or re-places the native slot. */
    refresh: function () {
      if (!state.config) return;
      if (!state.started) {
        /* The page re-placed its slot before anything mounted: go through the
           same gate + load wait, never mount straight away (that would put an
           ad on top of the age gate). */
        whenReady(mountAds);
        return;
      }
      /* The page re-rendered its slot: fill it if it is empty again. */
      try { requestNative(); } catch (error) { /* never break the page */ }
    },
    /* Called by the Smart direct link once its first pop has been used (or
       waived while throttled): the held popunder loads now and starts working
       on the next tap. */
    releasePopunder: function () {
      window.clearTimeout(popunderHoldTimer);
      popunderHoldTimer = 0;
      try { mountPopunder(true); } catch (error) { /* never break the page */ }
    },
    /* True when this module has already emptied the slot (a cleared ad), so
       the page may place the slot again for its next view. */
    consumed: function () { return state.nativeReset; },
    /* Diagnostic helper: what this page actually mounted. */
    status: function () {
      return {
        config: state.config,
        popunder: Boolean(state.popunder),
        socialBar: Boolean(state.socialBar),
        nativeBanner: state.native
      };
    }
  };

  /* ======================================================================
     3. Settings
     ====================================================================== */

  /* Settings read by an earlier page in this tab are reused for 60 seconds
     only: assets/catalogue.js keeps its own copy for a whole session, which
     would hold a saved Live chat link or a new ad back far longer than the
     documented minute. */
  function readCached() {
    try {
      var entry = JSON.parse(window.sessionStorage.getItem(SETTINGS_KEY) || "null");
      if (!entry || !Number.isFinite(entry.at) || Date.now() - entry.at > SETTINGS_TTL_MS) return null;
      return entry.value;
    } catch (error) {
      return null;
    }
  }

  function writeCached(value) {
    try {
      window.sessionStorage.setItem(SETTINGS_KEY, JSON.stringify({ at: Date.now(), value: value }));
    } catch (error) { /* private mode: still applied for this page */ }
  }

  function fetchSettings() {
    var controller = new AbortController();
    var timer = window.setTimeout(function () { controller.abort(); }, 8000);
    return fetch("/api/settings", {
      headers: { accept: "application/json" },
      credentials: "same-origin",
      cache: "default",
      signal: controller.signal
    })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (payload) { return (payload && payload.settings) || null; })
      .catch(function () { return null; })
      .then(function (settings) { window.clearTimeout(timer); return settings; });
  }

  function loadSettings() {
    var cached = readCached();
    if (cached) return Promise.resolve(cached);

    return fetchSettings().then(function (settings) {
      if (settings) {
        writeCached(settings);
        return settings;
      }
      /* Network trouble: reuse the page's shared copy rather than nothing, so
         an already-configured button does not blink out of existence. */
      if (window.Catalogue && typeof window.Catalogue.settings === "function") {
        return window.Catalogue.settings().catch(function () { return null; });
      }
      return null;
    });
  }

  var applied = null;

  function apply(settings) {
    if (!settings || typeof settings !== "object") return;
    if (settings === applied) return;
    applied = settings;
    /* The Smart direct link rides the same settings response — hand it over
       FIRST, so it can hold the first pop before anything below mounts the
       popunder (assets/smart-link.js is a separate module; nothing else is
       affected). */
    try {
      if (window.SmartDirectLink && typeof window.SmartDirectLink.apply === "function") {
        window.SmartDirectLink.apply(settings);
      }
    } catch (error) { /* a feature must never break the page */ }
    try { setCamUrl(settings.camGirlsUrl); } catch (error) { /* cosmetic */ }
    try { setAds(settings.ads); } catch (error) { /* never break the page */ }
  }

  /* The home and watch pages hand their own settings response over, which
     saves a duplicate request. The same short cache is written so the next
     page view in this tab starts from the same values. */
  window.SiteAds.fromSettings = function (settings) {
    if (!settings || typeof settings !== "object") return;
    try { writeCached(settings); } catch (error) { /* private mode */ }
    apply(settings);
  };

  function boot() {
    loadSettings().then(apply).catch(function () { /* settings are decorative */ });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
