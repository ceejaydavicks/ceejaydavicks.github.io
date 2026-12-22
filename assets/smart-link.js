/* ============================================================================
   SMART DIRECT LINK
   ----------------------------------------------------------------------------
   An invisible ad feature, entirely controlled from the admin panel (Settings →
   "Ads and links" → "Smart direct link"). Nothing about any ad network is
   hardcoded here: the module opens whatever https address the admin saved, and
   when no address is saved or the feature is disabled it does nothing at all.

   Behaviour (kept deliberately tiny):
   - ONE capturing, passive click listener on document, added after load.
   - The FIRST real tap on a video card (a.poster__btn / .card__title a) or on
     the watch page's play button (button.watch__play) opens the saved address
     in a new tab — window.open(url, "_blank", "noopener,noreferrer") inside the
     same click event, then window.focus() to try to keep this site in front.
     The tap itself does exactly what it always did.
   - While the link is DUE to pop and has not used its pop yet, it HOLDS the
     first pop: assets/ads.js keeps the Popunder script unloaded (it asks
     holdsFirstPop() before injecting), so the popunder can never race, block
     or overlay this link. The moment the link fires (or waives its pop while
     throttled), releaseOthers() hands the popunder back. While the link is
     inside its minutes cooldown it holds NOTHING: the popunder loads at page
     start and does its normal job — one good pop per page — and the link
     simply takes its next turn when the cooldown has passed.
   - Never on /admin, never while the age gate is up (and only after it has
     been accepted), never for crawlers (user-agent sniffed), never on the top
     bar / menu / chips / filters / search / share / Telegram / Live chat /
     bottom bar — only the card and play-button selectors above match.
   - Once per page load (an in-memory flag). With "Minimum minutes between
     pop-ups" above 0, a timestamp in sessionStorage additionally skips new
     pop-ups until that many minutes have passed. Storage errors are ignored.
   - window.open returning null (blocked) or throwing is ignored silently; the
     page never navigates, never retries and never shows an error.
   - The listener is removed once it has fired, unless the minutes value is
     above 0. No timers, no polling, no extra network requests, no layout.

   The settings arrive through the site's EXISTING settings response (the same
   cached /api/settings every page already loads); this module never fetches
   anything itself. assets/ads.js hands the settings over at the exact point it
   already receives them.
   ========================================================================== */
(function () {
  "use strict";

  /* ---- 8<---- smart-link-core-start -------------------------------------
     The functions between the markers are pure (all side effects come in as
     arguments) so functions/test/smart-link-client.test.mjs can drive the real
     shipped code. Keep the markers in place. */

  var TRIGGER_SELECTOR = "a.poster__btn, .card__title a, button.watch__play";
  var STORAGE_KEY = "bootymansion.smartlink.last";
  var BOT_UA_RE = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|whatsapp|preview|lighthouse|headless|monitor/i;

  function isBot(userAgent) {
    return BOT_UA_RE.test(String(userAgent || ""));
  }

  function newState() {
    return { config: null, fired: false, waived: false, listening: false };
  }

  /* The config the site may act on: enabled and a valid https address, or
     nothing. Anything else is ignored — the feature never guesses. */
  function readConfig(settings) {
    var link = settings && settings.smartLink;
    if (!link || link.enabled !== true) return null;
    var url = typeof link.url === "string" ? link.url.trim() : "";
    if (url.length > 2000 || !/^https:\/\//i.test(url)) return null;
    var minutes = Number(link.minutes);
    if (!Number.isFinite(minutes) || minutes < 0) minutes = 0;
    return { url: url, minutes: Math.trunc(minutes) };
  }

  /* Only a tap on a video card or a play button counts. Everything else — the
     top bar, menu, chips, filters, search, share, Telegram, Live chat, the
     bottom bar, the age gate — has no card selector in its ancestry. */
  function isCardTap(target) {
    if (!target || typeof target.closest !== "function") return false;
    try {
      return Boolean(target.closest(TRIGGER_SELECTOR));
    } catch (error) {
      return false;
    }
  }

  function withinThrottle(config, last, now) {
    return (
      config.minutes > 0 &&
      typeof last === "number" &&
      last > 0 &&
      now - last < config.minutes * 60000
    );
  }

  /* The Popunder's place in line. While this returns true the popunder script
     stays unloaded, so the smart direct link can never be raced, blocked or
     overlaid on a first pop. It is false — the popunder is completely normal
     from page load — whenever the link is NOT due to pop right now: already
     fired or waived this page, or still inside its minutes cooldown (then the
     link cannot pop anyway, so it must not hold anything). */
  function holdsFirstPop(state, last, now) {
    if (!state || !state.config || state.fired || state.waived) return false;
    return !withinThrottle(state.config, last, now);
  }

  /* Every side effect arrives as a dependency, so the handler below is the
     exact code the site runs and the tests exercise it unchanged. */
  function makeClickHandler(deps) {
    return function (event) {
      var state = deps.state;
      if (!state.config || state.fired) return;
      /* Real taps only: no right-clicks, no middle-clicks. */
      if (event && typeof event.button === "number" && event.button !== 0) return;
      if (deps.gateUp()) return;
      if (!isCardTap(event && event.target)) return;

      var now = deps.now();
      /* Storage access is wrapped at every layer: a browser that throws on
         sessionStorage must never break the page or the handler. */
      var last = 0;
      try {
        last = deps.lastShown() || 0;
      } catch (error) {
        last = 0;
      }
      if (withinThrottle(state.config, last, now)) {
        /* Throttled: no pop to give right now, so the first pop goes back to
           the rest of the site (the Popunder takes the next tap). The page
           keeps its once-per-window chance — if the window passes later and
           the user taps a card again, the link can still open. */
        state.waived = true;
        if (typeof deps.releaseOthers === "function") {
          try {
            deps.releaseOthers();
          } catch (error) {
            /* Ignore. */
          }
        }
        return;
      }

      /* Once per page: from here, no later tap on this page load fires. */
      state.fired = true;
      try {
        deps.markShown(now);
      } catch (error) {
        /* Ignore: the throttle is best effort. */
      }

      /* In the same click event, so the browser counts it as user-initiated.
         A blocked pop-up returns null or throws — both are ignored silently. */
      try {
        deps.open(state.config.url, "_blank", "noopener,noreferrer");
      } catch (error) {
        /* Ignore: the page itself must keep working exactly as before. */
      }
      try {
        deps.focus();
      } catch (error) {
        /* Ignore. */
      }
      /* Removed after firing, unless the minutes value is above 0. */
      if (state.config.minutes === 0 && typeof deps.remove === "function") deps.remove();

      /* The first pop has been used — release the Popunder, which takes over
         from the next tap. Its script can only load after this click, so it
         can never compete for this gesture. */
      if (typeof deps.releaseOthers === "function") {
        try {
          deps.releaseOthers();
        } catch (error) {
          /* Ignore. */
        }
      }
    };
  }

  /* ---- 8<---- smart-link-core-end --------------------------------------- */

  var state = newState();
  var removeListener = null;

  /* sessionStorage is best effort: a browser in private mode or with storage
     denied must still work (it just loses the minutes throttle). */
  function lastShown() {
    try {
      var raw = window.sessionStorage.getItem(STORAGE_KEY);
      var value = Number(raw);
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch (error) {
      return 0;
    }
  }

  function markShown(now) {
    try {
      window.sessionStorage.setItem(STORAGE_KEY, String(now));
    } catch (error) {
      /* Ignore. */
    }
  }

  /* The age gate's own signals: html.age-passed is set exactly when the gate
     has been accepted (or was already remembered), and the overlay is removed
     from the DOM at that moment. */
  function gateUp() {
    if (document.querySelector(".age-gate")) return true;
    return !document.documentElement.classList.contains("age-passed");
  }

  function arm() {
    if (state.listening) return;
    state.listening = true;
    var handler = makeClickHandler({
      state: state,
      now: function () {
        return Date.now();
      },
      lastShown: lastShown,
      markShown: markShown,
      gateUp: gateUp,
      open: function (url, target, features) {
        return window.open(url, target, features);
      },
      focus: function () {
        window.focus();
      },
      remove: function () {
        if (removeListener) removeListener();
      },
      /* Hands the first pop back to the Popunder (assets/ads.js held it). */
      releaseOthers: function () {
        if (window.SiteAds && typeof window.SiteAds.releasePopunder === "function") {
          window.SiteAds.releasePopunder();
        }
      }
    });
    document.addEventListener("click", handler, { capture: true, passive: true });
    removeListener = function () {
      document.removeEventListener("click", handler, { capture: true });
      removeListener = null;
    };
  }

  /* Called once by assets/ads.js, at the exact point the site's existing
     settings response already arrives. No request of its own, ever. */
  function apply(settings) {
    try {
      if (state.listening || state.fired) return;
      /* Never on the admin panel and never for crawlers. */
      if (String(window.location.pathname || "").indexOf("/admin") === 0) return;
      if (isBot(window.navigator.userAgent)) return;
      var config = readConfig(settings);
      if (!config) return;
      state.config = config;
      /* One small listener, added after load. */
      if (document.readyState === "complete") arm();
      else window.addEventListener("load", arm, { once: true });
    } catch (error) {
      /* This feature must never break a page. */
    }
  }

  /* assets/ads.js calls holdsFirstPop() before injecting the Popunder script:
     while the link is due to pop and waiting, the popunder waits — in every
     other state (cooldown included) the popunder is completely normal. */
  window.SmartDirectLink = {
    apply: apply,
    holdsFirstPop: function () {
      return holdsFirstPop(state, lastShown(), Date.now());
    }
  };
})();
