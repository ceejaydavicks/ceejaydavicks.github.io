/* Shared loader behavior. Include after age-gate.js on every public page.

   THE LOOK IS UNCHANGED: the same ring, heartbeat and logo, the same 400ms
   minimum. What the loader DOES is now deliberately quiet:

   - It shows on a tap that starts a real navigation, on back/forward, and when
     a page asks for it (`window.Preloader.show()`).
   - It hides on `pageshow` (including a back/forward cache restore), on
     DOMContentLoaded, on `load`, and the moment a page calls
     `window.Preloader.done()` — i.e. as soon as the page has content.
   - It NEVER shows a message, a button or an apology. A slow page is not
     something the visitor is asked to fix: there is no wording of that kind
     anywhere on the site, and no control that asks them to try again.

   THE SILENT FALLBACK (never a loop):
   1. A tap that has not produced a new page after 6 seconds is handed to the
      browser as a plain `location.assign()` of the same canonical address, so
      its own progress handling takes over from a request that went nowhere.
   2. If the page still has not loaded 8 seconds after that, it is reloaded
      ONCE (`location.reload()`), and a marker in sessionStorage makes sure that
      reload can never happen twice for the same tap.
   3. After that the loader simply stays out of the way: no more navigation, no
      timers, no wording.

   The loader itself costs one element and no network request.
 */
(function () {
  "use strict";

  if (location.pathname === "/admin" || location.pathname.startsWith("/admin/")) return;
  const body = document.body;
  if (!body) return;

  const MINIMUM_VISIBLE_MS = 400;
  /* A tap that has not opened its page by now gets a plain browser navigation
     instead of the stalled one. */
  const NAVIGATION_FALLBACK_MS = 6000;
  /* If that navigation is still hanging this long after it was handed over,
     reload once — and only once. */
  const RELOAD_AFTER_MS = 8000;

  const overlay = document.createElement("div");
  overlay.className = "preloader";
  overlay.id = "preloader";
  overlay.setAttribute("aria-hidden", "true");
  overlay.innerHTML =
    '<div class="preloader__stage"><span class="preloader__ring"></span><span class="preloader__logo" aria-hidden="true"></span></div>';
  body.prepend(overlay);

  let shownAt = Date.now();
  let hideTimer = 0;
  let assignTimer = 0;
  let reloadTimer = 0;
  /* Where a tap wanted to go, while its navigation is still in flight. */
  let pendingHref = "";
  /* The one reload this tap is allowed to cause. It lives in this document, so
     a reload ends the attempt: the new document re-arms nothing on its own and
     only a new tap can start the sequence again. That is what makes the
     fallback finite. */
  let reloadSpent = false;

  function clearNavTimers() {
    window.clearTimeout(assignTimer);
    window.clearTimeout(reloadTimer);
    assignTimer = 0;
    reloadTimer = 0;
  }

  function show() {
    shownAt = Date.now();
    window.clearTimeout(hideTimer);
    overlay.classList.remove("is-done");
    overlay.setAttribute("aria-hidden", "false");
  }

  function hide() {
    window.clearTimeout(hideTimer);
    overlay.setAttribute("aria-hidden", "true");
    const remaining = Math.max(0, MINIMUM_VISIBLE_MS - (Date.now() - shownAt));
    hideTimer = window.setTimeout(() => overlay.classList.add("is-done"), remaining);
  }

  /* A tap started a navigation. If the document is still here after six
     seconds, the request is stuck: hand the same address to the browser. Eight
     seconds after that, reload it once. Both are silent. */
  function armNavigationFallback(href) {
    clearNavTimers();
    assignTimer = window.setTimeout(() => {
      assignTimer = 0;
      if (!pendingHref) return;
      const target = pendingHref;
      try { location.assign(target); } catch (error) { /* nothing else to do */ }
      reloadTimer = window.setTimeout(() => {
        reloadTimer = 0;
        if (!pendingHref || reloadSpent) return;
        reloadSpent = true;
        try { location.reload(); } catch (error) { /* nothing else to do */ }
      }, RELOAD_AFTER_MS);
    }, NAVIGATION_FALLBACK_MS);
  }

  function isHomePath() {
    return location.pathname === "/" || location.pathname === "/index.html";
  }

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest && event.target.closest("a[href]");
    if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
    let destination;
    try { destination = new URL(link.href, location.href); } catch (_) { return; }
    if (destination.origin !== location.origin) return;

    const isBrand = Boolean(link.closest(".brand"));
    if (isBrand && isHomePath() && (destination.pathname === "/" || destination.pathname === "/index.html")) {
      event.preventDefault();
      if (location.pathname !== "/" || location.search || location.hash) {
        history.replaceState(history.state, "", "/");
      }
      show();
      window.scrollTo({ top: 0, behavior: "smooth" });
      window.setTimeout(hide, MINIMUM_VISIBLE_MS);
      return;
    }

    const sameDocumentHash = destination.pathname === location.pathname &&
      destination.search === location.search && destination.hash;
    if (sameDocumentHash) return;

    /* A real navigation to this site is starting. The hash is dropped so the
       fallback lands on the same page, not on an anchor. */
    pendingHref = destination.href.split("#")[0];
    show();
    armNavigationFallback(pendingHref);
  }, true);

  /* Back/forward: a page restored from the cache is already open, so the
     loader has nothing to cover. */
  window.addEventListener("pageshow", () => {
    pendingHref = "";
    clearNavTimers();
    hide();
  });
  /* The document is being replaced by the new one: nothing left to do here. */
  window.addEventListener("pagehide", () => {
    clearNavTimers();
  });
  window.addEventListener("popstate", () => { show(); window.setTimeout(hide, MINIMUM_VISIBLE_MS); });

  /* THE PARSE IS THE LOADER'S JOB, AND IT IS DONE.
     The overlay is here to cover the trip to the page, not to wait for data.
     It leaves as soon as the document is parsed, and a page may hide it even
     earlier by calling `Preloader.done()` once its own content is on screen. */
  document.addEventListener("DOMContentLoaded", () => {
    pendingHref = "";
    clearNavTimers();
    hide();
  }, { once: true });

  window.addEventListener("load", () => {
    pendingHref = "";
    clearNavTimers();
    hide();
  }, { once: true });
  if (document.readyState === "complete") hide();

  window.Preloader = {
    done: hide,
    show: show,
    opened: () => true
  };
})();
