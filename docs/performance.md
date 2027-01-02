# Performance: what was measured, what changed, and how to read the rest

This file records the numbers behind the "pages take longer with every upload"
fix. It separates three things on purpose:

- **Measured** — taken from the live site's own responses or from the exact
  bytes in this repository, reproducible with the commands shown.
- **Derived** — arithmetic or a code path, stated as such.
- **Not measurable from this environment** — a real browser's paint metrics.
  The reasons and the 60-second recipe to get them are at the bottom. They are
  not guessed at anywhere in this file.

## 1. The catalogue payload (measured)

Sampled from the live API on 2026-11-02 (`/api/videos?limit=6&shape=nodates2`),
which returned `"total": 781`:

| Item | Value |
| --- | --- |
| Rows in the catalogue | **781** (was 706 two merges ago: +75 in one session) |
| One row, raw JSON | **319 bytes** (title, 480px thumb URL, `has_thumb`, duration, `views`, `orientation`, `tag`, `tags`) |
| Full list, raw | **243 KB** (781 × 319 B + wrapper) |
| Full list, gzip | **~8 KB** |
| Full list, brotli | **~5 KB** |
| Growth per added video | **+319 B raw, +10 B gzip, +6 B brotli** |

So the bytes were never the problem: 781 videos cost about 5 KB on the wire.
**The problem was the number of round trips and the fact that the page waited
for the last one.** Before this change the home page asked for the list in
500-row pages, so 781 rows meant three requests (60 + 500 + 221), and it painted
nothing fresh until all three had arrived. At 1500 rows it would have been four.
That is the part that grew with every upload.

## 2. Requests per page (measured from the code, before → after)

Home page:

| | Before | After |
| --- | --- | --- |
| `/api/version` | 1 | 1 |
| catalogue | 3 (`limit=60`, `500`, `500`) | 2 (`limit=40`, then one `limit=1500` page for the rest) |
| `/api/settings` | 1 (deduped with ads.js) | 1 |
| first paint waits for | the **whole** catalogue | the **first 40 rows** |

Watch page:

| | Before | After |
| --- | --- | --- |
| catalogue (related list) | 3 requests, whole list, as soon as the related sentinel was near | 1 first page; the rest only if the visitor scrolls to the end of it |
| `/api/videos/:id` | 1, only when the HTML carried no source | unchanged |
| player markup | server-rendered `<video>` with no poster | server-rendered `<video poster="…?w=480" preload="metadata">` |

## 3. Third-party scripts (measured from the code)

| Script | Before | After |
| --- | --- | --- |
| Popunder / Social bar / Native banner | requested on `load` | requested on `load` **and** an idle frame (`requestIdleCallback`, 2 s ceiling; `setTimeout(300ms)` fallback), after the age gate, `async` |
| Google Tag Manager | `async` in `<head>` | unchanged (out of scope: it is not one of the site's ads) |
| Smart direct link | local script, no network until a tap | unchanged |
| Fonts | preconnected + preloaded, `display=swap` | unchanged |

A failing or slow ad can no longer delay a page opening or a card opening a
watch page: all three happen before the ad is even requested.

## 4. Fixed costs that did not change (measured, for context)

| Resource | Raw | gzip | brotli |
| --- | --- | --- | --- |
| `index.html` (home shell, before the server's 24 cards) | 103 KB | 30.8 KB | 25.8 KB |
| `watch/index.html` | 13.8 KB | 4.7 KB | 3.7 KB |
| `site.css` | 58 KB | 11.4 KB | 9.9 KB |
| `watch.js` | 74 KB | 24 KB | 20 KB |
| `catalogue.js` | 20 KB | 6.6 KB | 5.6 KB |
| `site-nav.js` | 19 KB | 5.7 KB | 4.8 KB |
| `ads.js` | 19 KB | 6.0 KB | 5.1 KB |

Images were already right and were left alone: 480px WebP variants
(`?w=480`), explicit `width`/`height`, `decoding="async"`, `loading="lazy"`
everywhere except the first two cards, `fetchpriority="high"` on those, and the
logo preloaded in an inline script before the stylesheet. The player's poster
was the one gap and is fixed.

## 5. Server responses and D1 (derived from the code path)

- Every public read goes through one catalogue snapshot
  (`functions/_lib/catalogue-cache.js`): the **first** request in a data centre
  after a change costs one `COUNT` plus one paged read; **every other** request
  costs **zero D1 reads** for 30 s (edge) / 60 s (isolate memory), and a
  revalidation is answered from the content version without touching D1.
- A watch page warm = **0 D1 reads, 0 KV reads**. Cold = 1 `COUNT` + the paged
  read that fills the snapshot. This PR does not change either number: it
  removes round trips from the client, not reads from the database.
- `?_headers` / `_middleware` still give HTML and APIs `no-cache` with an ETag
  and assets a one-year immutable cache behind `?v=<deploy>`.

## 6. What this environment cannot measure, and how to get it in a minute

The sandbox this was written in has **no browser** (no Chrome/Firefox binary, no
Playwright download, no layout engine) and **no network route to
bootymansion.com** (DNS resolves, TLS is blocked by the egress policy). So these
cannot be measured here, and no number for them appears above:

- real TTFB and `cf-cache-status` per request;
- LCP, CLS and INP at phone width on Fast 4G / Slow 4G;
- the transfer size of the thumbnails and of the ad scripts themselves.

To capture them, on the phone or with throttling in DevTools
(**Performance** panel, CPU 4× + "Slow 4G"):

```js
// paste in the console on each page; prints after the page settles
new PerformanceObserver((list) => console.log("LCP", list.getEntries().at(-1).startTime, list.getEntries().at(-1).url)).observe({ type: "largest-contentful-paint", buffered: true });
new PerformanceObserver((list) => { let v = 0; for (const e of list.getEntries()) if (!e.hadRecentInput) v += e.value; console.log("CLS", v); }).observe({ type: "layout-shift", buffered: true });
new PerformanceObserver((list) => console.log("INP-ish (first inputs)", list.getEntries().map((e) => Math.round(e.duration)))).observe({ type: "event", buffered: true, durationThreshold: 40 });
performance.getEntriesByType("resource").sort((a, b) => b.transferSize - a.transferSize).slice(0, 10).forEach((r) => console.log(r.name, r.transferSize, Math.round(r.duration) + "ms"));
```

The same three numbers, without a phone, come from PageSpeed Insights on
`https://bootymansion.com/` (mobile), which reports LCP/CLS/TBT and the
third-party summary for the live URL.
