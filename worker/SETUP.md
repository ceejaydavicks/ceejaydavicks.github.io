# Deploy this Worker (5–10 minutes)

This turns `worker/worker.js` into your own running bot with its own catalogue.
It is **headless** — there is no `/admin` web page inside `worker.js` (that page
belongs to the AfterDark site, which this repo does not copy). You run it from
**Telegram**: send a video or a link, tap ✅ Publish.

Your existing Pages site (`/admin`, D1, `functions/`) is a separate app and is
not affected by anything here.

---

## 0. What you need

- Node.js 18+ on the machine you deploy from (or the Cloudflare dashboard, but
  Wrangler is faster)
- A **new bot** from [@BotFather](https://t.me/BotFather) — **not** the bot your
  Pages site already uses. Telegram allows one webhook per bot token, so reusing
  it will silently cut the site's bot off.
- Nothing paid — but read the quota note below before you assume it is free
  forever. Workers KV's free allowance is 100k reads / 1k writes / 1k deletes
  per day, and it is easy to spend all of it on a catalogue nobody is even
  browsing.

### The KV read quota (this bites at ~400 videos)

A feed build reads the index plus **one record and one view counter per
video**, so a 423-video catalogue costs **847 reads per build**. The free tier
funds **118 builds a day — one every 12 minutes**, and once the day's reads
are gone every `get()` fails until 00:00 UTC, which looks like "the feed is
empty and thumbnails are 404" rather than an error.

Current code keeps a build much cheaper:

- **one `views:all` key** instead of one per video (this removed ~47% of all
  reads; the old shape also paid for a "not found" on every never-watched
  video, because a miss is billed like a hit)
- **bulk `get([keys])`** for the record reads — still billed per key, but one
  operation instead of 423
- **a build tag** so a publish retires every colo's cached feed at once
- **`caches.default`** for the feed and for posters, so a warm colo answers
  without touching KV at all

The bill is now set by `FEED_CACHE_TTL_SEC` (default 1 h), not by traffic:

| `FEED_CACHE_TTL_SEC` | builds/day (3 colos) | reads/day |
| --- | --- | --- |
| 3600 (default) | 77 | ~34k (34% of free) |
| 1800 | 149 | ~65k (65%) |
| 900 | 293 | ~126k — **over the free cap** |
| 60 | 4,320 | ~3.66M — **impossible on free** |

If you need second-level freshness, that is what Workers Paid is for: 10M
reads/month included at $5. Do not set the TTL to a minute on the free plan.

---

## 1. Check the KV namespace in `wrangler.toml`

This checkout is already wired to the live Worker, so **do not create a new
namespace** — `wrangler.toml` points at `bootymansionbot` and its existing
`VIDEOS` namespace:

```toml
name = "bootymansionbot"
compatibility_date = "2026-10-31"

[[kv_namespaces]]
binding = "VIDEOS"
id = "8bc56c00d4a74e7f84ef1562a068717e"

[ai]
binding = "AI"
```

Two things will bite if you change them:

- **`name` must stay `bootymansionbot`.** A different name publishes a
  *different* Worker and leaves the live one untouched — the deploy exits 0 and
  looks successful.
- **Keep the `[ai]` block.** A toml-driven deploy replaces the Worker's whole
  binding set rather than merging with it, so removing `[ai]` drops `env.AI`
  and the caption/hashtag agents silently fall back to the deterministic
  caption. Secrets (`ADMIN_TOKEN`, `BOT_TOKEN`, `WEBHOOK_SECRET`) are *not* in
  this file and do survive a deploy.

To deploy from scratch instead, `npx wrangler kv namespace create VIDEOS` prints
an id you can paste in place of the one above.

## 2. Set the secrets

```sh
npx wrangler secret put BOT_TOKEN        # the NEW bot's token from @BotFather
npx wrangler secret put WEBHOOK_SECRET   # any long random string (letters + digits)
npx wrangler secret put ADMIN_TOKEN      # any long random string — only used by /api/admin
```

`ADMIN_TOKEN` is optional: without it `/api/admin/*` always answers 401. The bot
itself does not need it.

Optional but recommended, in `wrangler.toml` under `[vars]`:

```toml
[vars]
ALLOWED_USER_IDS = "your-telegram-user-id"
```

If you skip it, **the first person to send `/start` becomes the owner** — fine if
that is you, but don't leave the bot unclaimed in a chat with strangers.

## 3. Deploy

```sh
npx wrangler deploy
```

Wrangler prints the URL, e.g.
`https://bootymansionbot.<your-subdomain>.workers.dev`. Open
`.../health` — it should read `AfterDark Telegram bot worker: ok`.

## 4. Point the bot at it

Use the **new** bot's token and your actual worker URL:

```sh
curl "https://api.telegram.org/bot<NEW_BOT_TOKEN>/setWebhook" \
  -d "url=https://bootymansionbot.<your-subdomain>.workers.dev/telegram/webhook" \
  -d "secret_token=<WEBHOOK_SECRET>" \
  -d 'allowed_updates=["message","channel_post","edited_message","callback_query"]'
```

`callback_query` is what makes the ✅ Publish / Edit buttons work — leave it in.

Verify:

```
https://api.telegram.org/bot<NEW_BOT_TOKEN>/getWebhookInfo
```

The `url` must match exactly and `pending_update_count` should fall to 0.

## 5. Smoke test in Telegram

| Action | Expected |
| --- | --- |
| `/start` | claims ownership (first run) and prints the help menu |
| send a video (≤ 20 MB) | published immediately |
| send a page link | scraping starts → a review card with ✅ Publish / ✏️ Edit / 🏷 Category / ❌ Cancel |
| `/videos` or `/list` | everything published, with Rename / Delete |
| `/pending` | drafts waiting for review |
| `/remove <id>`, `/rename <id> <title>` | unpublish / rename |
| `/id` | your Telegram user id |
| `/caption` | whether the AI caption agent is on |

`GET /api/videos` on the worker should then list the published items.

## 6. How your site would read it (not wired up yet)

The feed is public and CORS-enabled (`Access-Control-Allow-Origin: *`), so your
site can fetch it cross-origin — but the field names differ from the D1 rows
`index.html` currently maps, and playback goes through the worker's proxy:

| Worker feed | Your site expects |
| --- | --- |
| `thumbUrl` | `thumbnail_url` |
| `streamUrl` | `video_url` |
| `sourceUrl` (embeds only) | `embed_url` |
| `durationSec` (number) | `duration` (`"m:ss"` string) |
| `views` (number) | `views` (string) |
| `category` / `tags` | `tag` |

Nothing in the site points at the worker today. If you want the site to render
this catalogue instead of D1, that is a small change behind a config constant
(defaulting to the current behaviour) — ask and I'll wire it.

## 7. Behaviour worth knowing

- **Bots can only download 20 MB.** Videos larger than that are registered but
  not published to the feed; the bot tells you when it happens. Scraped links are
  different: they are *referenced*, never uploaded, so size does not matter.
- **No storage cost.** Scraped files play through the worker's streaming proxy
  from wherever they already live.
- **Workers AI is bound here, not optional.** The live Worker has `env.AI`, and
  `wrangler.toml` declares `[ai]` so a deploy does not drop it. The worker
  degrades gracefully without it — it publishes its built-in fallback caption
  instead of an AI-written one — but that fallback is silent, so a missing
  binding looks like "the AI stopped working", not like a config error.
- **Accounts the bot may publish from:** anything in `ALLOWED_USER_IDS`, plus
  channel posts from `ALLOWED_CHANNEL_IDS` when added.

## 8. If something is wrong

### Checking the bill without the dashboard

```sh
node test/kv-cost.test.mjs
```

Drives `worker.js` against a KV mock that bills the way Cloudflare bills
(every `get()` counts, misses included), prints reads/not-found/writes per
operation against the pre-fix code, then runs 33 assertions: cold and warm
feeds, a missing cache key, a corrupted cache entry, posters, a Range request,
`removeVideo`, publish invalidation and view deduplication. Needs no
credentials, no network and no Wrangler; the BEFORE column is read out of git
(`KV_BASELINE_REF`, default `d69e884`).

| Symptom | Check |
| --- | --- |
| `/health` 404 | you opened the wrong host, or the deploy failed |
| Bot silent | `getWebhookInfo` → `last_error_message`; a `401` means the `secret_token` in `setWebhook` doesn't match `WEBHOOK_SECRET` |
| "Send /start first" | ownership was never claimed — send `/start` |
| Feed looks stale | a colo keeps its copy for `FEED_CACHE_TTL_SEC` (default 1 h). A publish invalidates it immediately in the colo that published and within the TTL everywhere else. Lower the TTL to trade reads for freshness |
| Thumbnails 404 / feed empty but `/health` says ok | the day's KV reads are spent. Check Workers → KV metrics for a `Not found`/`Cold read` mix; the allowance resets at 00:00 UTC |
| `KV get() limit exceeded` in logs | same thing — reads exhausted. Raise `FEED_CACHE_TTL_SEC`, or move to Workers Paid |
| Buttons do nothing | `setWebhook` was missing `callback_query` in `allowed_updates` |
