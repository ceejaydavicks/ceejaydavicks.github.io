/* ============================================================================
   Shared catalogue loader — one request path for the header, home and watch.
   ----------------------------------------------------------------------------
   Loaded once per page as a classic (defer) script so both the shared nav and
   the page's own module can use it. It provides:

   - the current CONTENT VERSION (`/api/version`, never cached), used as the
     cache-key marker on every feed URL
   - a single in-flight promise per page load and per stage: the home page, the
     watch page and the shared nav share ONE first-page request and ONE full
     request instead of each issuing their own
   - a FIRST PAGE of 60 rows, so a page can paint and become interactive in one
     small request while the rest of the catalogue loads behind it
   - the last good catalogue in localStorage, used immediately on the next page
     and refreshed in the background (stale-while-revalidate), with a size cap
     and every storage error swallowed
   - a 10s timeout per attempt, at most two retries with backoff, and NEVER a
     retry on 429 / any 4xx — a rate limit is made worse, not better, by a
     retry, and a 404 will still be a 404
   - a public detail endpoint for the playable URL, prefetchable on card hover

   WHY THE FIRST PAGE AND THE REST ARE ONE READ
   --------------------------------------------
   `/api/videos?limit=60` and `/api/videos?limit=500&offset=60` are answered
   from the SAME cached catalogue snapshot (see _lib/catalogue-cache.js): the
   snapshot is read from D1 at most once per TTL per data centre, and each URL
   gets its own edge entry. So splitting the list into "what a page needs to
   open" and "the rest" adds no D1 read, no KV read and no per-card request —
   it only changes how many bytes are needed before the first card can paint.

   The list is still fetched from the server on every page load, and every feed
   URL still carries the content version, so a write from /admin or the bot can
   never be answered from an older cached copy.
   ========================================================================== */
(function () {
  "use strict";

  /* Every data request a page makes on its own behalf. */
  var TIMEOUT_MS = 10000;
  /* The one detail a watch page may still need (a page served without its
     embedded source). Deliberately longer than the list budget. */
  var WATCH_TIMEOUT_MS = 15000;
  /* The content version is a cache-key nicety: if it cannot be had quickly the
     feed is requested without it rather than making the visitor wait. */
  var VERSION_TIMEOUT_MS = 6000;
  /* One try plus at most TWO retries. */
  var ATTEMPTS = 3;
  var BACKOFF_MS = [400, 1200];
  var PAGE_SIZE = 24;
  /* What a page needs to open: enough cards for the first screen, the first
     scroll and the related list (~13 KB instead of ~250 KB for the full list).
     Forty is also what the server is asked for on a cold page, so the first
     cards never wait for a second request. */
  var FIRST_PAGE = 40;
  var MAX_PAGES = 40;
  /* Prefetched detail rows are keyed by content version too, so a version
     bump (edit, delete, pin) can never be answered from a stale prefetch. */
  var DETAIL_PREFIX = "bootymansion.detail.v3.";
  /* Cache-key markers the server ignores: `shape` separates response shapes
     written by older deploys, `v` is the database content version. */
  var SHAPE = "shape=nodates2";
  /* The largest page the server will answer in one go (its own ceiling is the
     same number). One request for the rest of the catalogue, not two or three:
     the count of requests no longer grows with every upload. */
  var FULL_LIMIT = 1500;
  var VERSION_PATH = "/api/version";

  /* THE LAST GOOD CATALOGUE. One key, replaced on every successful full load.
     The cap is far above the real size (~250 KB for 683 rows) so the write is
     skipped rather than throwing when the quota is smaller (Safari private
     mode allows almost nothing). */
  var STORE_KEY = "bootymansion.catalogue.v4";
  var STORE_MAX_CHARS = 1600000;
  var STORE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

  var firstResult = null;
  var firstInflight = null;
  var fullResult = null;
  var fullInflight = null;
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

  function dedupe(rows) {
    var seen = new Set();
    return rows.filter(function (row) {
      if (!row || row.id == null) return false;
      var key = String(row.id);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /* ONE GET, with a hard timeout, at most two retries and a short backoff.
     A 4xx is FINAL: 429 means "slow down", and retrying a rate limit is how a
     blocked visitor stays blocked. Only a network error, a timeout or a 5xx is
     worth another try. `cache: "no-cache"` means the browser may keep a copy
     but must ask before using it; the version request is `no-store`. */
  async function fetchJson(url, options) {
    var opts = options || {};
    var mode = opts.cache || "no-cache";
    var timeout = opts.timeout || TIMEOUT_MS;
    var attempts = Math.max(1, Math.min(opts.attempts || ATTEMPTS, ATTEMPTS));
    var lastError = null;

    for (var attempt = 0; attempt < attempts; attempt += 1) {
      var controller = new AbortController();
      var timer = window.setTimeout(function () { controller.abort(); }, timeout);
      try {
        var response = await window.fetch(url, {
          headers: { accept: "application/json" },
          credentials: "same-origin",
          cache: mode,
          signal: controller.signal
        });
        if (!response.ok) {
          var failure = new Error(url + " responded " + response.status);
          failure.status = response.status;
          throw failure;
        }
        return await response.json();
      } catch (error) {
        lastError = error;
        var status = Number(error && error.status) || 0;
        /* 4xx (including 429 and "limit exceeded") is never retried. */
        if (status >= 400 && status < 500) break;
        if (attempt < attempts - 1) await delay(BACKOFF_MS[attempt] || 1200);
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
      versionInflight = fetchJson(VERSION_PATH, {
        cache: "no-store",
        timeout: VERSION_TIMEOUT_MS,
        attempts: 2
      })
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

  /* ---- the last good catalogue (localStorage, best effort) --------------- */

  function recall() {
    try {
      var raw = window.localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      var data = JSON.parse(raw);
      if (!data || !Array.isArray(data.videos) || !data.videos.length) return null;
      if (Date.now() - Number(data.at || 0) > STORE_MAX_AGE_MS) return null;
      return {
        videos: data.videos,
        total: Number(data.total) || data.videos.length,
        version: String(data.version || ""),
        storedAt: Number(data.at) || 0,
        stale: true
      };
    } catch (error) {
      return null;
    }
  }

  function remember(payload) {
    try {
      if (!payload || !payload.videos || !payload.videos.length) return;
      var text = JSON.stringify({
        at: Date.now(),
        version: String(payload.version || ""),
        total: Number(payload.total) || payload.videos.length,
        videos: payload.videos
      });
      /* Size-safe: a catalogue bigger than the budget is simply not stored —
         the page still works, the next visit just fetches it again. */
      if (text.length > STORE_MAX_CHARS) {
        try { window.localStorage.removeItem(STORE_KEY); } catch (ignored) { /* nothing else to do */ }
        return;
      }
      window.localStorage.setItem(STORE_KEY, text);
    } catch (error) {
      /* Quota, private mode, disabled storage: none of it may break a page. */
      try { window.localStorage.removeItem(STORE_KEY); } catch (ignored) { /* nothing else to do */ }
    }
  }

  /* ---- the first page ---------------------------------------------------- */

  /* The rows a page needs to open. One request (plus the tiny version
     request), 60 rows, and it is shared by every consumer on the page. */
  function first() {
    if (firstResult) return Promise.resolve(firstResult);
    if (firstInflight) return firstInflight;

    firstInflight = (async function () {
      var version = await loadVersion();
      var payload = await fetchJson(pageUrl(0, version, FIRST_PAGE));
      var rows = dedupe(Array.isArray(payload && payload.videos) ? payload.videos : []);
      var total = Number(payload && payload.total) || rows.length;
      warmThumbnailHosts(rows);
      firstResult = {
        videos: rows,
        total: total,
        partial: rows.length < total,
        version: version
      };
      return firstResult;
    })().catch(function (error) {
      firstInflight = null;
      throw error;
    });

    return firstInflight;
  }

  /* ---- the whole catalogue ---------------------------------------------- */

  async function loadCatalogue() {
    /* The first page is already in flight or done on every page; the rest is
       asked for by offset, in parallel, and merged in order. Each request is
       answered from the same cached snapshot, so this is still one D1 read per
       cache TTL for the whole site. */
    var firstPage = await first();
    var rows = firstPage.videos.slice();
    var total = Number(firstPage.total) || rows.length;

    if (rows.length < total) {
      var offsets = [];
      for (var offset = rows.length; offset < total && offsets.length < MAX_PAGES; offset += FULL_LIMIT) {
        offsets.push(offset);
      }
      var results = await Promise.allSettled(offsets.map(function (o) {
        return fetchJson(pageUrl(o, firstPage.version, FULL_LIMIT));
      }));
      results.forEach(function (result) {
        if (result.status === "fulfilled" && Array.isArray(result.value && result.value.videos)) {
          rows = rows.concat(result.value.videos);
        }
      });
    }

    rows = dedupe(rows);
    warmThumbnailHosts(rows);

    var catalogue = {
      videos: rows,
      total: total,
      partial: rows.length < total,
      version: firstPage.version
    };
    remember(catalogue);
    return catalogue;
  }

  function load() {
    if (fullResult) return Promise.resolve(fullResult);
    if (!fullInflight) {
      fullInflight = loadCatalogue()
        .then(function (catalogue) {
          fullResult = catalogue;
          return catalogue;
        })
        .catch(function (error) {
          fullInflight = null;
          throw error;
        });
    }
    return fullInflight;
  }

  /* Whatever is already resolved, synchronously: the stored copy, the first
     page, or the full list. Used to paint before any request finishes. */
  function latest() {
    if (fullResult) return fullResult;
    if (firstResult) return firstResult;
    return recall();
  }

  /* Settings are decorative; a failure must never blank the page. Fetched once
     per page load and never kept: a saved Live chat link or Telegram link has
     to be live on the next page view, not a minute later. */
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
        return fetchJson(withParams("/api/videos/" + encodeURIComponent(key), [SHAPE, versionParam(version)]), {
          /* The watch page is allowed a longer budget than a list: it is the
             one request that decides whether the video plays. */
          timeout: WATCH_TIMEOUT_MS
        });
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

  /* PREFETCH IS MEMORY-ONLY. IT ISSUES NO NETWORK REQUEST.
     It reads the catalogue this page already holds (or is already loading)
     and stashes the row for the watch page to pick up. Zero requests, zero
     D1, zero KV. A miss is a no-op: the watch page falls back to its own
     single detail request. */
  function prefetch(id) {
    var key = normaliseId(id);
    if (!key) return;
    /* The first page is enough to warm a related card's row: waiting for the
       whole catalogue here would mean no prefetch at all on a watch page. */
    if (!firstResult && !firstInflight && !fullResult && !fullInflight) return;
    (firstResult ? Promise.resolve(firstResult) : load()).then(function (catalogue) {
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

  /* Drop everything this page caches so a retry really asks again. The stored
     last-good catalogue is deliberately KEPT: it is what lets the retry paint
     something instead of an empty page. */
  function clear() {
    firstResult = null;
    firstInflight = null;
    fullResult = null;
    fullInflight = null;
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
     paint can happen before the feed request finishes. They are only ever a
     first paint — the feed is still fetched and replaces them, so a card can
     never be out of date or duplicated. */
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
    /* what a page needs to open */
    first: first,
    /* the whole list, in the background */
    load: load,
    /* whatever is available right now, with no waiting at all */
    latest: latest,
    /* the last good catalogue from the previous page load */
    recall: recall,
    firstPaintRows: firstPaintRows,
    settings: settings,
    version: loadVersion,
    detail: detail,
    cachedDetail: cachedDetail,
    prefetch: prefetch,
    clear: clear,
    pageSize: PAGE_SIZE,
    firstPageSize: FIRST_PAGE,
    timeout: TIMEOUT_MS,
    watchTimeout: WATCH_TIMEOUT_MS,
    attempts: ATTEMPTS
  };
})();
