/* Shared loader behavior. Include after age-gate.js on every public page.

   THE LOOK IS UNCHANGED: the same ring, heartbeat and logo, the same 8-second
   failsafe, the same 400ms minimum. What changed is what happens when the
   wait does not end:

   - If the page is OPEN (DOMContentLoaded has passed and there is content),
     the loader hides as before.
   - If a tap started a navigation and the new page has not taken over after
     8 seconds, the loader now says so and offers "Tap to retry" and "Open
     anyway" instead of silently vanishing and leaving the visitor staring at
     the page they were already on.
   - If the tap's navigation still has not happened after 10 seconds, the
     browser is handed a plain `location.assign` of the same address, so its
     own progress handling takes over from a dead request.

   It always hides on `pageshow` (including a back/forward cache restore) and
   as soon as the new document is ready, and `window.Preloader.done()` lets a
   page hide it the moment its own content is on screen.
 */
(function () {
  "use strict";

  if (location.pathname === "/admin" || location.pathname.startsWith("/admin/")) return;
  const body = document.body;
  if (!body) return;

  const MINIMUM_VISIBLE_MS = 400;
  /* Unchanged: the loader never stays longer than this without saying why. */
  const MAX_VISIBLE_MS = 8000;
  /* A tap that has not opened its page by now gets a plain browser navigation
     instead of the stalled one. */
  const NAVIGATION_FALLBACK_MS = 10000;

  const overlay = document.createElement("div");
  overlay.className = "preloader";
  overlay.id = "preloader";
  overlay.setAttribute("aria-hidden", "true");
  overlay.innerHTML =
    '<div class="preloader__stage"><span class="preloader__ring"></span><span class="preloader__logo" aria-hidden="true"></span></div>' +
    '<div class="preloader__msg" id="preloader-msg" role="status" aria-live="polite" hidden>' +
    '<p class="preloader__msg-text" id="preloader-msg-text">This is taking longer than usual.</p>' +
    '<div class="preloader__msg-actions">' +
    '<button class="btn btn-accent" type="button" id="preloader-retry">Tap to retry</button>' +
    '<a class="btn btn-ghost" id="preloader-open" href="#" hidden>Open anyway</a>' +
    "</div>" +
    "</div>";
  body.prepend(overlay);

  const message = overlay.querySelector("#preloader-msg");
  const messageText = overlay.querySelector("#preloader-msg-text");
  const retryButton = overlay.querySelector("#preloader-retry");
  const openLink = overlay.querySelector("#preloader-open");

  let shownAt = Date.now();
  let safetyTimer = 0;
  let hideTimer = 0;
  let navTimer = 0;
  /* Where a tap wanted to go, while its navigation is still in flight. */
  let pendingHref = "";
  let answered = false;

  /* The page is usable: the document has been parsed and there is something
     to look at. Deliberately NOT `document.readyState === "complete"` — one
     slow lazy image must not count as "the page did not open". */
  function pageOpened() {
    if (document.readyState === "complete") return true;
    if (document.readyState !== "interactive") return false;
    try {
      return Boolean(document.body && document.body.scrollHeight > 0);
    } catch (error) {
      return true;
    }
  }

  function hideMessage() {
    if (!message) return;
    message.hidden = true;
    overlay.setAttribute("aria-hidden", "true");
    if (openLink) openLink.hidden = true;
    if (retryButton) retryButton.hidden = false;
  }

  function show() {
    shownAt = Date.now();
    answered = false;
    window.clearTimeout(hideTimer);
    window.clearTimeout(safetyTimer);
    hideMessage();
    overlay.classList.remove("is-done");
    safetyTimer = window.setTimeout(onFailsafe, MAX_VISIBLE_MS);
  }

  function hide() {
    window.clearTimeout(safetyTimer);
    window.clearTimeout(navTimer);
    navTimer = 0;
    pendingHref = "";
    hideMessage();
    const remaining = Math.max(0, MINIMUM_VISIBLE_MS - (Date.now() - shownAt));
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => overlay.classList.add("is-done"), remaining);
  }

  /* The wait did not end. Say so, with a way out — never a silent hide that
     leaves the visitor on a page that looks like it did nothing. */
  function onFailsafe() {
    /* No tap in flight: the page itself is simply slow. If it is usable, get
       out of the way exactly as before. */
    if (!pendingHref) {
      if (pageOpened()) hide();
      else showMessage();
      return;
    }
    /* A tap is in flight and the new page has not taken over. */
    showMessage();
  }

  function showMessage() {
    if (!message) {
      overlay.classList.add("is-done");
      return;
    }
    const target = pendingHref;
    if (target) {
      messageText.textContent = "This video isn't opening. Your connection looks slow.";
      /* One retry of the SAME address, through the browser, not the loader. */
      retryButton.textContent = "Tap to retry";
      openLink.hidden = false;
      openLink.href = target;
    } else {
      messageText.textContent = "This page is taking longer than usual.";
      retryButton.textContent = "Tap to retry";
      openLink.hidden = true;
    }
    message.hidden = false;
    overlay.setAttribute("aria-hidden", "false");
  }

  function retry() {
    answered = true;
    window.clearTimeout(navTimer);
    navTimer = 0;
    const target = pendingHref;
    hide();
    const next = target || location.href;
    /* `assign` (not `reload`) so a destination that a tap named is the one
       that is opened, and the browser shows its own progress. */
    location.assign(next);
  }

  retryButton?.addEventListener("click", retry);
  openLink?.addEventListener("click", () => { answered = true; window.clearTimeout(navTimer); navTimer = 0; });

  function isHomePath() {
    return location.pathname === "/" || location.pathname === "/index.html";
  }

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest && event.target.closest("a[href]");
    if (!link || link.hasAttribute("download") || link.target && link.target !== "_self") return;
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

    /* A real navigation to this site is starting. Remember where it is going:
       the failsafe and the 10-second fallback both need it. The hash is
       dropped so a retry lands on the same page, not on an anchor. */
    pendingHref = destination.href.split("#")[0];
    show();
    window.clearTimeout(navTimer);
    navTimer = window.setTimeout(() => {
      navTimer = 0;
      if (answered) return;
      /* Still on the old document 10 seconds later: the navigation stalled.
         Hand it to the browser as a plain assignment. */
      if (pendingHref) location.assign(pendingHref);
    }, NAVIGATION_FALLBACK_MS);
  }, true);

  /* Back/forward restores a page from the cache: it is already open, so the
     loader has nothing to announce and must not cover it. */
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      pendingHref = "";
      window.clearTimeout(navTimer);
      navTimer = 0;
      hide();
    }
  });
  /* A page that is being replaced by the new document: nothing to keep. */
  window.addEventListener("pagehide", () => {
    window.clearTimeout(safetyTimer);
    window.clearTimeout(navTimer);
    navTimer = 0;
  });
  window.addEventListener("popstate", () => { show(); window.setTimeout(hide, MINIMUM_VISIBLE_MS); });

  /* The document is parsed: if it already has content on screen (every page
     here does — the server writes its cards, or the player, into the HTML)
     the loader is covering a finished page and has no business staying. This
     is what turns a 2-second wait on a weak connection into "the page is
     there", instead of an overlay over content the visitor cannot touch. */
  /* THE PARSE IS THE LOADER'S JOB, AND IT IS DONE.
     The overlay is here to cover the trip to the page, not to wait for data —
     the page draws its own skeleton and error states. Holding it up on a
     content test (`pageOpened`) meant a page that laid out small — a locked
     body, an age gate, a thin first screen on a phone — kept the spinner on
     top until the failsafe at 8 s, which reads exactly like "it loads after a
     while". It now leaves as soon as the document is parsed. The failsafe
     message still fires, for the case it was written for: a tap whose page
     never parses at all. */
  document.addEventListener("DOMContentLoaded", () => { hide(); }, { once: true });

  /* The new page is ready. */
  window.addEventListener("load", hide, { once: true });
  if (document.readyState === "complete") hide();

  /* Safety net in case a resource or load handler never completes. */
  safetyTimer = window.setTimeout(onFailsafe, MAX_VISIBLE_MS);

  /* A page may hide the loader the moment its own content is on screen, which
     is what the home and watch pages do instead of waiting for every image. */
  window.Preloader = {
    done: hide,
    show: show,
    opened: pageOpened
  };
})();
