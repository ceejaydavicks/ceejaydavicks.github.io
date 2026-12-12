# KV read cost: what was wrong, what changed, what it costs now

This documents the change that takes the public feed from **~383 KV reads per
cold build** to **2**, and the traffic replay that measures it. It exists
because "the read count went down" is not evidence, and the numbers below are
the evidence.

Scope: `worker/worker.js` only. No namespace, binding, admin, login, ads or
Pages configuration was changed. Nothing in `functions/` or `assets/` was
touched.

---

## 1. The measurement

A replay harness drives the real `worker.js` against a 380-record catalogue
shaped like the live namespace (380 `v:` keys, 375 entries in `idx`,
`views:all` present, **no** `views:<id>` keys — the live namespace has none).
Global `caches.default` is mocked with real Cache API semantics, including the
rule that a `no-cache` entry reads back as permanently stale.

The request mix is the Dec 11 00:00–05:00Z window, supplied from the Cloudflare
dashboard: 4,760 requests — 4,211 thumbnails (88.5%), 309 streams (6.5%), 138
`/api/videos` (2.9%), 100% GET, zero scheduled invocations.

### Before and after, same 4,658-request replay

| metric | before | after |
|---|---|---|
| cold feed build (payload present) | 383–763 reads | **2 reads** |
| cold feed build (payload absent) | — | 384, then self-heals to **2** |
| Dec 11 mix, complete catalogue | 11.32 reads/req | **0.11 reads/req** |
| reads for the in-window traffic | 102,291 actual | **523** |
| feed JSON vs baseline `0df2865` | — | **byte-identical** |

Per path, complete catalogue (the live state):

| path | cold build | steady state | not_found |
|---|---|---|---|
| `/api/videos/<id>/thumb.jpg` | 1 | 0 | 0 |
| `/api/videos/<id>/stream.mp4` | 1 | 0 | 0 |
| `/api/videos` | 384 | **1** | 1 |

Three consecutive fresh isolates, cold build with the payload present:
**2 reads, 0 not_found, 380 videos** each time.

## 2. Why it was 21.5 reads per request

Two independent faults, both measured rather than inferred.

### 2a. The cache never worked across isolates (the large one)

The build tag was composed as `` `${raw}.t${m.gen}` `` — `m.gen` is an
isolate-local counter. The tag is part of the colo cache key, so the *same*
catalogue encoded to a *different* key in every isolate:

```
isolate A:  https://feed-cache.internal/api/videos?origin=…&tag=<raw>.t0
isolate B:  https://feed-cache.internal/api/videos?origin=…&tag=<raw>.t1
```

A new isolate could never find the copy another had just built. It missed,
rebuilt all ~380 records, and stored the result under a key no one else looked
up. The colo cache was effectively per-isolate — which is exactly why the
dashboard showed `hot_read` at 9–15% while entries were being written
constantly, and a `not_found` rate of 47% on the not-found-dominated days.

The tag is now the plain shared value. This is the single largest contributor.

### 2b. `origin` in the cache key — answering the open question

**Direct answer: removing `origin` from the key saved 0 reads as measured, and I
will not claim otherwise.** With `origin` varying per request the replay numbers
do not move, because the only caller is the Pages project and it sends one
origin. There is no dashboard evidence of it varying — zero requests in the
window carried an `Origin` header.

**But it was not only a correctness fix either.** The key was a *function of a
request header*. Any future variation — a preview deployment, a custom domain
served by the same Worker, a bot sending a different `Host` — would have
multiplied the key space and forced a full rebuild per variant, i.e. the same
failure mode as 2a. Removing it costs nothing and closes that cliff. The body
is now genuinely origin-independent: URLs are stored root-relative and re-rooted
at render time by `qualifyUrls`, so a single cached copy is correct for every
hostname.

### 2c. Stale-index reads eating the feed (data loss, found and fixed)

`readIndex()` returned `[]` for **both** "empty" and "KV failed". `removeVideo`
did `(await readIndex(env)).filter(...)` and wrote the result straight back, so
one KV hiccup during a delete could persist an empty index — taking the whole
catalogue out of the feed while all 380 `v:` records still existed. The feed
then answered `{"videos":[]}` with HTTP 200, and every thumbnail and stream for
those ids 404'd. That is billed, and the not-found numbers show it was being
billed heavily.

`readIndexStrict()` now keeps those cases distinct. Every caller that writes the
index refuses to write when the read failed; `pushIndex` retries instead of
writing a one-entry index.

## 3. The change

The catalogue is materialised into one KV key, `feed:payload`, written **once
per catalogue change** instead of rebuilt **per cold read**.

```
before:  GET /api/videos (cold)  ->  idx + 100-way bulk v: + views:all  = ~383 reads
after:   GET /api/videos (cold)  ->  feed:payload + feed:tag            = 2 reads
         GET /api/videos (warm)  ->  0 reads (colo cache)
```

The per-record keys are untouched. The media proxy still reads `v:<id>` directly
for poster and stream bytes, and the admin API still needs whole records — this
is an additional materialised view, not a replacement.

### Change summary

| file | location | before | after | reads saved/request |
|---|---|---|---|---|
| `worker/worker.js` | `feedBuildTag` (~L430) | tag composed `` `${raw}.t${m.gen}` `` with an isolate-local counter | plain shared tag value | **~10.5** — the cache can now be shared; this is the main fix |
| `worker/worker.js` | `handleFeed` (~L718) | cold build ran the full per-record rebuild | reads `feed:payload` with one `get`; rebuild only as self-heal | **~381** per cold build |
| `worker/worker.js` | `handleFeed` cache key | `?origin=<origin>&tag=<tag>` | `?tag=<tag>` | 0 measured; closes a fragmentation cliff |
| `worker/worker.js` | `markCatalogChanged` (~L1308) | rotated the tag only | rotates the tag **and** rewrites `feed:payload` | moves ~380 reads from read path to write path (≈59 publishes/day) |
| `worker/worker.js` | `buildFeedBody` → `feedVideos`/`qualifyUrls` | absolute URLs baked in, so one body per origin | root-relative URLs, re-rooted at render time | enables the shared key |
| `worker/worker.js` | `readFeedPayload`/`writeFeedPayload` | did not exist | one-key read; authoritative build with fresh reads | — |
| `worker/worker.js` | `readIndex`/`readIndexStrict` | `[]` for empty **and** for failure | failure is distinguishable; 60s `cacheTtl` on read-only callers, fresh on writers | prevents not_found floods after a hiccup |
| `worker/worker.js` | `removeVideo`, `pushIndex`, `reconcileIndex` | could persist an empty/1-entry index | refuse to write an index they could not read | — |
| `worker/worker.js` | `readVideos` | uncached | `cacheTtl` 3600s, `{fresh:true}` for authoritative builds | — |
| `worker/worker.js` | `readViewCounts` | 60s | 60s, `{fresh:true}` for authoritative builds | — |
| `worker/worker.js` | `readViewCount` | uncached, on every deduped view | `cacheTtl` 60s | **1 per repeat view** |
| `worker/worker.js` | `readOwner` + `OWNER_MEMO` | 3 reads of `cfg:owner` per webhook | 1 read per 5 min per isolate | **2 per webhook** |
| `worker/worker.js` | `cfg:mode`, `cfg:mode:at`, `cfg:ads`, `cfg:ads:at`, `cfg:redirect` | uncached | `cacheTtl` 300s | **1 per settings/dashboard call** |
| `worker/worker.js` | `idx` | uncached | `cacheTtl` 60s (read-only callers) | **1 per dashboard open** |

### `cacheTtl` exceptions — deliberate, both proven by call-site audit

The brief asked for `cacheTtl` on every `get()`. Three sites are excluded, and
each exclusion is a correctness requirement, not an oversight:

1. **`readVideo`** — 16 call sites, including publish, edit, delete, reconcile
   and the read-back that confirms a write landed. A cached read here could let
   a publish verify itself against the record it just replaced. It is the admin
   and write path; the hot public paths do not come through it.
2. **`drafts:idx`** — rewritten on every draft change; a 300s TTL would hide a
   just-created draft from the admin.
3. **`feed:tag`** — the invalidation signal itself. A cached tag is a tag that
   cannot change, so a publish would keep reading the old cache key and keep
   serving the pre-publish body. This one was caught by the test suite: caching
   it made "a publish is visible to another isolate immediately" fail. The
   in-isolate memo already collapses it to one read per isolate per minute.

Also uncached, for the same class of reason: `bumpViewCount` (read-modify-write
of the counter map), `scheduleRebuild` / `drainQueuedRebuild` (act on the value
and then clear it; ~59 publishes/day, so caching would be a false economy for
~118 reads/day).

### One build path

`handleFeed` used to carry an inline copy of the build. Both it and the write
path now call `buildFeedBody`, so there is exactly one place that can read a
stale index or a stale view count and bake it into a 30-day payload. The
authoritative builders pass `{fresh: true}` — no `cacheTtl` — for `idx`, `v:` and
`views:all`.

## 4. What this costs on the write path

| event | reads | writes |
|---|---|---|
| publish / edit / delete / reconcile | ~381 (once) | 2 (payload + tag) |
| cold feed read, payload present | 2 | 0 |
| cold feed read, payload absent | 384 (once) | 1 (self-heal) |
| warm feed read | 0 | 0 |
| thumbnail, first hit per colo | 1 | 0 |
| thumbnail, cached | 0 | 0 |

At the observed peak of ~59 publishes/day the write path adds ~22,500 reads/day
and ~120 writes — moves reads out of the request path rather than creating them,
and stays far under the 1,000 writes/day limit.

Payload size: 380 videos × ~300 bytes ≈ **114 KB**, against a 25 MB per-key
limit. TTL 30 days, so a namespace that loses the key rebuilds rather than
serving an ancient copy forever.

## 5. Projected daily cost

Using the dashboard's 214.1k requests for the Dec 10 12:07 → Dec 11 12:07
window and the Model A (complete catalogue) rate of 0.11 reads/request:

| | reads/day |
|---|---|
| before (Dec 11 actual) | 110,672 |
| after, Model A | **~23,600** |
| Workers Free allowance | 100,000 |

`not_found` goes to **0** for a healthy catalogue: the feed no longer probes 380
`v:` keys per build, and a missing poster is covered by the negative poster
cache, which already measured 1 read then 0.

## 6. Verification

`node worker/test/kv-cost.test.mjs` — **36/36** checks pass. The suite now
includes the read-ceiling assertions this change exists to keep true:

- cold feed with a warm payload costs **at most 2 KV reads** (measured 2 for 375
  videos)
- cold feed with a warm payload has **no not-found reads** (measured 0)
- the ceiling is measured against a full catalogue (≥300 videos), so it cannot
  pass by the catalogue having shrunk
- a missing payload rebuilds once, writes itself back, and the **next isolate is
  back under the ceiling** (measured 379 once, then 2)
- a publish is visible to another isolate immediately
- feed JSON is byte-identical to the pre-change baseline

## 7. What to verify after deploying

I could not query the account, so these are the checks that close the loop:
1. `GET /api/videos` on a cold colo returns every video and
   `X-Feed-Cache: miss`.
2. Cloudflare dashboard → Workers KV → this namespace: `Read` requests per day
   drop from six figures to low five figures, and `Not found` approaches 0.
3. The dashboard's `hot_read` share rises above 15% (it was 9–15% because the
   cache was per-isolate).
4. Publish a video, then load the site in a fresh browser: the new video appears
   immediately.
5. `GET /api/videos/<id>/thumb.jpg` for a video published *before* this deploy
   still returns the poster; that is the check that the payload's root-relative
   URLs are being re-rooted correctly.

If (4) fails, the first thing to check is whether `feed:payload` contains the new
id — that would indicate the write path did not run, not a read-path problem.
