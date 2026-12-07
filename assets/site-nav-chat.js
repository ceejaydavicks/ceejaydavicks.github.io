/* ============================================================================
   CHAT LINKS FOR THE STANDALONE PAGES
   ----------------------------------------------------------------------------
   index.html and watch/index.html load assets/ads.js, which already paints the
   Telegram and Live chat links from the shared settings response. The legal
   pages and 404 do not need the ad code, but they do carry the same two
   buttons in their header and footer, so this tiny module wires those from the
   very same `/api/settings` response (through assets/catalogue.js, so a page
   that also loads the catalogue still makes one request).

   It renders nothing: the markup is static, this only fills hrefs in and
   reveals the Live chat buttons once a link is saved. Rules, unchanged from
   the rest of the site:
     - Telegram with no saved link stays a visible, inert "#telegram" link
     - Live chat with no saved link stays hidden (never a dead button)
     - both open in a new tab with rel="noopener noreferrer"
   ========================================================================== */
(function () {
  "use strict";

  function settingsSource() {
    if (window.Catalogue && typeof window.Catalogue.settings === "function") {
      return window.Catalogue.settings();
    }
    return fetch("/api/settings", {
      headers: { accept: "application/json" },
      credentials: "same-origin",
      cache: "no-cache"
    })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (payload) { return (payload && payload.settings) || {}; })
      .catch(function () { return {}; });
  }

  function applyTelegram(raw) {
    var url = typeof raw === "string" ? raw.trim() : "";
    var ready = /^https?:\/\//i.test(url);
    var links = document.querySelectorAll("[data-telegram]");
    for (var i = 0; i < links.length; i += 1) {
      var link = links[i];
      if (ready) {
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.classList.remove("is-unconfigured");
        link.removeAttribute("aria-disabled");
      } else {
        link.href = "#telegram";
        link.classList.add("is-unconfigured");
        link.setAttribute("aria-disabled", "true");
      }
    }
  }

  function applyLiveChat(raw) {
    var url = typeof raw === "string" ? raw.trim() : "";
    var ready = /^https:\/\//i.test(url);
    var links = document.querySelectorAll("[data-cam-girls]");
    for (var i = 0; i < links.length; i += 1) {
      var link = links[i];
      if (ready) {
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer sponsored nofollow";
        link.hidden = false;
        link.removeAttribute("aria-hidden");
      } else {
        link.hidden = true;
        link.removeAttribute("href");
        link.setAttribute("aria-hidden", "true");
      }
    }
  }

  settingsSource().then(function (settings) {
    applyTelegram(settings && settings.telegramUrl);
    applyLiveChat(settings && settings.camGirlsUrl);
  }).catch(function () { /* the buttons simply stay as shipped */ });
})();
