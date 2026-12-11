# `worker/` — the AfterDark catalogue Worker

A **separate** Cloudflare Worker app. **Start with [SETUP.md](SETUP.md)** — it
walks through KV, the three secrets, deploy and the webhook in 5–10 minutes.

> ⚠️ **This copy is no longer verbatim.** It was copied unmodified from
> upstream and has since been patched to cut its Workers KV read cost — see
> [Divergence from upstream](#divergence-from-upstream). Re-syncing from the
> source repository will silently undo those fixes and reintroduce the quota
> exhaustion described in `SETUP.md`.

## Provenance

| | |
| --- | --- |
| Source | <https://raw.githubusercontent.com/Nior122/Afterdark/main/worker/worker.js> |
| Repo | <https://github.com/Nior122/Afterdark> (`main`, pushed 2026-10-31) |
| Original git blob SHA-1 | `cafe351c751637275f40d679c5d5e7d43c727f33` (175,550 bytes, 4,352 lines) |
| Copied | 2026-10-31, unmodified — no edits, no reformatting |
| Since patched | see below — the original blob above is no longer what this file is |

## Divergence from upstream

One change of purpose: **the KV read bill**. The upstream Worker cost 847 KV
reads per feed build (index + one record + one view counter per video). At 423
videos, a rebuild every ten minutes needs 122% of the 100k/day free allowance
before a single visitor arrives, so the quota was exhausted mid-day and the
feed silently went empty (every `get()` throws, and the code swallows it).

| # | Change | Effect |
| --- | --- | --- |
| 1 | `views:all` — one KV key holding a JSON map of counters, replacing one `views:<id>` key per video | removes ~47% of reads; the old shape paid a billed *miss* for every never-watched video |
| 2 | `readVideos()` — bulk `get([keys])` in chunks of 100 for record reads, with a per-key fallback | one operation instead of 423 round trips |
| 3 | `caches.default` in front of the feed, keyed on a **build tag** (`feed:tag`) | a warm colo answers with 0 KV reads; a cold isolate costs 1 |
| 4 | `caches.default` for posters (`thumb.jpg`), 30-day TTL | a crawler sweep of 423 distinct posters costs 423 reads **once**, then 0 |
| 5 | `FEED_CACHE_TTL_SEC` (default 1 h) — new optional var | the knob that sets the bill: builds/day ≈ colos × 86400 / TTL |
| 6 | The isolate memo moved from `env.__memo` to module scope | `env` is not guaranteed stable between requests, so the old memo could reset every request |
| 7 | `markCatalogChanged` writes a new `feed:tag` | a publish retires every colo's cached feed immediately, not just the publishing isolate's |
| 8 | Admin/scrape N-read loops use `readVideos()` | opening `/admin/` was 2N+1 reads; scraping was N |
| 9 | A cached feed body is parsed before it is served; a bad entry is dropped and rebuilt | a truncated Cache API entry would otherwise be replayed to every visitor until its TTL expired, and the site's `res.json()` would throw, rendering an empty grid |
| 10 | Negative cache for a missing id (60 s) | a crawler walking stale poster URLs of deleted videos costs 1 read, then 0 — the old code paid a read per request forever |
| 11 | `views:all` is read with `cacheTtl: 60` on the build path | a rebuild right after a view must not serve a stale count for the whole feed TTL |

Measured on a 423-video catalogue, fresh isolate and empty cache: **847 → 425
reads** for the worst-case build, and **0** for every request after it. See
`SETUP.md` for the full quota arithmetic and the TTL table.

> The licence note below still applies to the upstream code this file was
> derived from; the patches above are this repository's own work.

> **Licence: the source repository declares no licence.** With no licence, the
> default is *all rights reserved*: redistributing this file in a public repo is
> not covered by any permission from the author. If this repository stays public,
> ask Nior122 for permission (or a licence) first — or keep the copy in a private
> repo. Nothing here changes the licence of the rest of the site.

## What it is

A single-file Worker that owns its own catalogue:

- **Storage: Workers KV** (`VIDEOS`), not D1. Video records, drafts, settings
  and the view-counter map all live in KV; the built feed and posters are
  cached per colo in the Cache API (see the divergence table).
- **Its own routes:** `POST /telegram/webhook`, `GET /api/videos`,
  `POST /api/videos/:id/view`, `GET /api/videos/:id/stream.mp4`,
  `GET /api/videos/:id/thumb.jpg`, `GET /api/settings`, `/api/admin/*`
  (`Authorization: Bearer ADMIN_TOKEN`), `GET /health`.
- **Its own behaviour:** review cards before publishing, page scraping, an AI
  caption/hashtag agent (optional), a streaming proxy with Range support, view
  counting, ad slots and rebuild triggers.

It does **not** read the site's D1 database and does not serve the Pages site.
The two apps are independent.

**It is headless.** `worker.js` contains no dashboard page — the `/admin` UI
belongs to the AfterDark site, which this repo does not copy. You operate this
Worker entirely from Telegram (`/start`, send a video, send a link → ✅ Publish,
`/videos`, `/pending`, `/rename`, `/remove`); `/api/admin/*` is available for
scripts with `Authorization: Bearer ADMIN_TOKEN`.

## Required Cloudflare setup

| Kind | Name | Needed |
| --- | --- | --- |
| KV namespace | `VIDEOS` | **Yes** |
| Secret | `BOT_TOKEN` | **Yes** — token from @BotFather |
| Secret | `WEBHOOK_SECRET` | **Yes** — any long random string |
| Secret | `ADMIN_TOKEN` | Yes, for `/api/admin/*` |
| Secret | `GITHUB_TOKEN`, `CLOUDFLARE_BUILD_HOOK` | Only for rebuild triggers |
| Var | `ALLOWED_USER_IDS` | Recommended — otherwise the first `/start` claims ownership |
| Var | `ALLOWED_CHANNEL_IDS` | Optional — channel posting |
| Var | `SITE_URL` | Optional — a link back to the dashboard |
| Binding | `AI` | Optional — captions only |

```sh
cd worker
npx wrangler kv namespace create VIDEOS     # paste the id into wrangler.toml
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy                         # note the *.workers.dev URL
```

Full walkthrough, verification steps and troubleshooting: **[SETUP.md](SETUP.md)**.
For local runs, copy `.dev.vars.example` to `.dev.vars` (gitignored).

Then point **this worker's own bot** at it:

```sh
curl "https://api.telegram.org/bot<WORKER_BOT_TOKEN>/setWebhook" \
  -d "url=https://<worker>.workers.dev/telegram/webhook" \
  -d "secret_token=<WEBHOOK_SECRET>" \
  -d 'allowed_updates=["message","channel_post","edited_message"]'
```

Check it with `https://<worker>.workers.dev/health` and
`https://api.telegram.org/bot<WORKER_BOT_TOKEN>/getWebhookInfo`.

## Two rules before you deploy this

1. **Use a second bot.** Telegram allows exactly **one webhook per bot token**.
   Registering this Worker with the bot the Pages site already uses silently cuts
   the site's bot off (`/api/telegram/setup` on the site will then show a webhook
   mismatch). Create a new bot with @BotFather for the Worker.
2. **Nothing carries over by itself.** The site's videos live in D1 (`videos`
   rows: `title`, `thumbnail_url`, `video_url`, `embed_url`, `duration`, `tag`…).
   This Worker reads KV records (`id`, `title`, `kind`, `thumbFileId`,
   `durationSec`, `sourceUrl`, `site`, …). There is no shared storage and no
   importer included here, so a cutover needs one of:
   - re-ingest the videos through the Worker's own bot/admin, or
   - a one-off script that reads `GET /api/videos` (site) and writes the mapped
     records into KV, or
   - keep the site as the catalogue and use the Worker only as a second property.

## Relationship to the current site

The live site keeps working exactly as it did: Pages Functions + D1, the scraper
in `functions/_lib/scrape.js`, and the bot in `functions/_lib/telegram.js`. This
folder is inert until someone runs `wrangler deploy` inside it — nothing in the
Pages build compiles or serves it. Wiring the site's front end to this Worker's
feed is a separate, opt-in change (see step 6 of SETUP.md).

Two small protections are in place:

- `.assetsignore` lists `/worker`, so the Cloudflare Pages deployment does not
  publish this source as a static asset.
- If this repository stays public, GitHub Pages will still serve the file at
  `/worker/worker.js` (it contains no secrets — only the app source).
