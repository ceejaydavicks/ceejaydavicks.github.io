/* ============================================================================
   Shared catalogue loader — one request path for the header, home and watch.
   ----------------------------------------------------------------------------
   Loaded once per page as a classic (defer) script so both the shared nav and
   the page's own module can use it. It provides:

   - the current CONTENT VERSION first (`/api/version`, never cached), then
     every feed URL carries it as `?v=<version>`
   - a single in-flight promise per page load: the home page, watch page and
     shared nav no longer each fetch /api/videos and /api/settings separately
   - an 8s per-attempt timeout with up to 3 attempts and a short backoff
   - 24-row pages fetched in parallel, deduped by id (a stale edge-cache page
     can never produce a duplicate card)
   - a public detail endpoint for the playable URL, prefetchable on card hover

   No video list is ever reused on a normal page load: the old sessionStorage
   copy meant a fresh upload stayed invisible in a tab that had already loaded
   the feed. The list is fetched from the server on every load (a cheap 304
   when nothing changed), and because the URL carries the content version a
   write from /admin or the Telegram bot can never be answered from an older
   cached copy.
   ========================================================================== */
(function () {
  "use strict";

  var TIMEOUT_MS = 8000;
  var ATTEMPTS = 3;
  var BACKOFF_MS = [200, 600];
  var PAGE_SIZE = 24;
  var MAX_PAGES = 40;
  /* Prefetched detail rows are keyed by content version too, so a version
     bump (edit, delete, pin) can never be answered from a stale prefetch. */
  var DETAIL_PREFIX = "bootymansion.detail.v3.";
  /* Cache-key markers the server ignores: `shape` separates response shapes
     written by older deploys, `v` is the database content version. */
  var SHAPE = "shape=nodates2";
  /* The whole catalogue in one request. The server caps this at the snapshot
     size, so it is one cheap read instead of a fan-out of paged requests. */
  var FULL_LIMIT = 500;
  var VERSION_PATH = "/api/version";

  var catalogueInflight = null;
  var settingsInflight = null;
  var versionInflight = null;
  var contentVersion = "";
  var details = new Map();
  var warmedHosts = new Set();

  /* Most posters live on one other origin (the bot's Worker). A single
     preconnect removes a DNS + TLS round trip from EVERY card image, which is
     by far the slowest part of a cold page load. Purely an optimisation. */
  function warmThumbnailHosts(rows) {
    try {
      for (var i = 0; i < rows.length && warmedHosts.size < 2; i += 1) {
        var raw = rows[i] && rows[i].thumbnail_url;
        if (!raw || !/^https?:\/\//i.test(raw)) continue;
        var parsed = new URL(raw, window.location.href);
        if (parsed.origin === window.location.origin || warmedHosts.has(parsed.origin)) continue;
        warmedHosts.add(parsed.origin);
        var link = document.createElement("link");
        link.rel = "preconnect";
        link.href = parsed.origin;
        document.head.appendChild(link);
      }
    } catch (error) { /* an optimisation must never break the feed */ }
  }

  function delay(ms) {
    return new Promise(function (resolve) { window.setTimeout(resolve, ms); });
  }

  /* One GET, retried on network errors, 5xx, bad JSON or an 8s timeout.
     4xx is retried too — a transient edge error often looks like one.
     `cache: "no-cache"` means the browser may keep a copy but must ask before
     using it — exactly the server's own Cache-Control, stated twice on
     purpose. The version request is `no-store`: it must never be answered
     from the browser's cache at all. */
  async function fetchJson(url, options) {
    var mode = (options && options.cache) || "no-cache";
    var lastError = null;
    for (var attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      var controller = new AbortController();
      var timer = window.setTimeout(function () { controller.abort(); }, TIMEOUT_MS);
      try {
        var response = await window.fetch(url, {
          headers: { accept: "application/json" },
          credentials: "same-origin",
          cache: mode,
          signal: controller.signal
        });
        if (!response.ok) throw new Error(url + " responded " + response.status);
        return await response.json();
      } catch (error) {
        lastError = error;
        if (attempt < ATTEMPTS - 1) await delay(BACKOFF_MS[attempt] || 600);
      } finally {
        window.clearTimeout(timer);
      }
    }
    throw lastError || new Error("Request failed");
  }

  /* The database's content version, fetched first and never cached. If the
     request fails the feeds are still requested (without `v`) rather than the
     page going blank: the server's own no-cache policy still applies. */
  function loadVersion() {
    if (contentVersion) return Promise.resolve(contentVersion);
    if (!versionInflight) {
      versionInflight = fetchJson(VERSION_PATH, { cache: "no-store" })
        .then(function (payload) {
          var value = Number(payload && payload.version);
          contentVersion = Number.isFinite(value) && value > 0 ? String(Math.trunc(value)) : "";
          return contentVersion;
        })
        .catch(function () {
          versionInflight = null;
          return "";
        });
    }
    return versionInflight;
  }

  function versionParam(version) {
    return version ? "v=" + encodeURIComponent(version) : "";
  }

  function withParams(path, params) {
    var query = params.filter(Boolean).join("&");
    return query ? path + "?" + query : path;
  }

  function pageUrl(offset, version, limit) {
    return withParams("/api/videos", [
      "limit=" + (limit || PAGE_SIZE),
      "offset=" + offset,
      SHAPE,
      versionParam(version)
    ]);
  }

  async function loadCatalogue() {
    /* Fresh on every page load — there is no stored list to reuse.

       ONE request, not one per page. The browser shuffle needs the whole
       catalogue, and this used to fetch it 24 rows at a time: a 423-video site
       issued 18 parallel /api/videos requests on every page view, and each one
       ran a COUNT over the table plus a 24-row scan. The server now returns the
       whole catalogue in a single response, so the request count is 1 + 1
       (/api/version) instead of 18 + 1. */
    var version = await loadVersion();
    var first = await fetchJson(pageUrl(0, version, FULL_LIMIT));
    var rows = Array.isArray(first && first.videos) ? first.videos.slice() : [];
    var total = Number(first && first.total) || rows.length;

    /* Only if the server truncated the response (a catalogue larger than its
       snapshot) does a second request happen, and only for the remainder. */
    if (first && first.hasMore && total > rows.length) {
      var offsets = [];
      for (var offset = rows.length; offset < total && offsets.length < MAX_PAGES; offset += FULL_LIMIT) {
        offsets.push(offset);
      }
      var results = await Promise.allSettled(offsets.map(function (o) {
        return fetchJson(pageUrl(o, version, FULL_LIMIT));
      }));
      results.forEach(function (result) {
        if (result.status === "fulfilled" && Array.isArray(result.value && result.value.videos)) {
          rows = rows.concat(result.value.videos);
        }
      });
    }

    var seen = new Set();
    rows = rows.filter(function (row) {
      if (!row || row.id == null) return false;
      var key = String(row.id);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    warmThumbnailHosts(rows);

    return { videos: rows, total: total, partial: rows.length < total, version: version };
  }

  function load() {
    if (!catalogueInflight) {
      catalogueInflight = loadCatalogue().catch(function (error) {
        catalogueInflight = null;
        throw error;
      });
    }
    return catalogueInflight;
  }

  /* Settings are decorative; a failure must never blank the page. Fetched once
     per page load and never kept in sessionStorage: a saved Live chat link or
     Telegram link has to be live on the next page view, not a minute later. */
  function settings() {
    if (!settingsInflight) {
      settingsInflight = loadVersion()
        .then(function (version) {
          return fetchJson(withParams("/api/settings", [versionParam(version)]));
        })
        .then(function (payload) {
          return (payload && payload.settings) || {};
        })
        .catch(function () {
          settingsInflight = null;
          return {};
        });
    }
    return settingsInflight;
  }

  function normaliseId(id) {
    return String(id == null ? "" : id).replace(/^a/, "");
  }

  function detail(id) {
    var key = normaliseId(id);
    if (!key) return Promise.resolve(null);
    if (details.has(key)) return details.get(key);
    var promise = loadVersion()
      .then(function (version) {
        return fetchJson(withParams("/api/videos/" + encodeURIComponent(key), [SHAPE, versionParam(version)]));
      })
      .then(function (payload) { return (payload && payload.video) || null; })
      .catch(function () { details.delete(key); return null; });
    details.set(key, promise);
    return promise;
  }

  /* Read a prefetched detail synchronously on the watch page, so the player
     can be built before the network round trip finishes. */
  function cachedDetail(id) {
    var key = normaliseId(id);
    if (!key) return null;
    try {
      /* Keyed by content version: a prefetch from before an edit is ignored
         instead of painting an old title or picture. */
      var raw = window.sessionStorage.getItem(detailKey(key));
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function detailKey(key) {
    return DETAIL_PREFIX + (contentVersion || "0") + "." + key;
  }

  var prefetchedHtml = new Set();

  /* PREFETCH IS MEMORY-ONLY. IT ISSUES NO NETWORK REQUEST.
     -------------------------------------------------------------------------
     This used to do two network things per call:
       - `detail(key)` — a real GET to /api/videos/<id>. The watch page already
         has the whole catalogue in memory, so this was a request whose answer
         was sitting right there.
       - `<link rel="prefetch" href="/watch/?v=<id>">` — an EXTRA full HTML
         request, and to the legacy ?v= address, which the server answers with a
         301 first. Two requests, one of them to a URL that redirects.
     On a phone scrolling a related list that is a request per card, which is
     exactly the read pattern that exhausted the D1 and KV allowances.

     Now it reads the catalogue it already holds and stashes the row for the
     watch page to pick up. Zero requests, zero D1, zero KV. A miss is a no-op:
     the watch page falls back to its own single detail request, as before. */
  function prefetch(id) {
    var key = normaliseId(id);
    if (!key) return;
    /* THE IN-MEMORY CATALOGUE — one limit=500 request, already in flight or
       already resolved. `load()` returns that same promise, so awaiting it here
       NEVER issues a request of its own; it is the one the page already made. */
    if (!catalogueInflight) return;
    catalogueInflight.then(function (catalogue) {
      var videos = (catalogue && catalogue.videos) || [];
      var video = null;
      var needle = String(key).replace(/^a/, "");
      for (var i = 0; i < videos.length; i += 1) {
        if (videos[i] && normaliseId(videos[i].id) === needle) { video = videos[i]; break; }
      }
      if (!video) return;

      /* The watch page reads this key. Nothing is fetched to fill it. */
      try {
        window.sessionStorage.setItem(detailKey(key), JSON.stringify(video));
        var stale = window.sessionStorage.getItem(DETAIL_PREFIX + "index");
        var list = [];
        try { list = JSON.parse(stale || "[]"); } catch (error) { list = []; }
        if (list.indexOf(detailKey(key)) === -1) list.push(detailKey(key));
        if (list.length > 24) {
          var old = list.shift();
          window.sessionStorage.removeItem(old);
        }
        window.sessionStorage.setItem(DETAIL_PREFIX + "index", JSON.stringify(list));
      } catch (error) { /* storage full */ }
    }).catch(function () { /* a miss is a no-op; the page loads its own detail */ });
  }

  /* Only in-page state: the persistent caches are gone, so there is nothing
     stored to clear except the prefetched details. */
  function clear() {
    catalogueInflight = null;
    settingsInflight = null;
    versionInflight = null;
    contentVersion = "";
    details.clear();
    try {
      var prefixLength = DETAIL_PREFIX.length;
      var stale = [];
      for (var i = 0; i < window.sessionStorage.length; i += 1) {
        var name = window.sessionStorage.key(i);
        if (name && name.indexOf(DETAIL_PREFIX) === 0 && name.length > prefixLength) stale.push(name);
      }
      stale.forEach(function (name) { window.sessionStorage.removeItem(name); });
    } catch (error) { /* private mode */ }
  }

  /* The cards the server already wrote into the HTML, as JSON. A page that was
     rendered by a Function (see _lib/seo-page.js) puts them here, so the first
     paint can happen before the feed request finishes: a visitor on a slow
     connection sees real titles and posters immediately instead of a skeleton.
     They are only ever a first paint — the feed is still fetched and replaces
     them, so a card can never be out of date or duplicated. */
  function firstPaintRows() {
    try {
      var node = document.getElementById("seo-cards");
      if (!node) return null;
      var rows = JSON.parse(node.textContent || "[]");
      if (!Array.isArray(rows) || !rows.length) return null;
      return rows.map(function (row) {
        var id = String(row.id == null ? "" : row.id);
        var seconds = Number(row.duration_seconds) || 0;
        return {
          id: "a" + id,
          title: String(row.title || ""),
          slug: "",
          thumb: String(row.thumbnail_url || ""),
          hasThumb: Boolean(row.thumbnail_url) &&
            !String(row.thumbnail_url).endsWith("/embed-placeholder.webp"),
          duration: String(row.duration || ""),
          durationSeconds: seconds,
          orientation: row.orientation === "vertical" ? "vertical" : "horizontal",
          ratio: row.orientation === "vertical" ? 9 / 16 : 16 / 9,
          views: String(row.views == null ? "" : row.views),
          tag: String(row.tag || ""),
          tags: String(row.tags || ""),
          creator: String(row.creator || "")
        };
      });
    } catch (error) {
      return null;
    }
  }

  window.Catalogue = {
    load: load,
    firstPaintRows: firstPaintRows,
    settings: settings,
    version: loadVersion,
    detail: detail,
    cachedDetail: cachedDetail,
    prefetch: prefetch,
    clear: clear,
    pageSize: PAGE_SIZE,
    timeout: TIMEOUT_MS,
    attempts: ATTEMPTS
  };
})();
