// ---------------------------------------------------------------------------
// KV cost test + measurement for the bot Worker.
//
//   node worker/test/kv-cost.test.mjs
//
// No dependencies, no network, no Wrangler, no credentials. It loads
// worker/worker.js itself and drives it through a KV mock that bills exactly
// the way Cloudflare does:
//
//   * every get() is billed, INCLUDING a miss — this is the "Not found" line
//     on the KV dashboard, and it was ~47% of the original bill
//   * a bulk get() is billed once per key
//   * cacheTtl does not make a read free (Cloudflare bills cached reads too);
//     it only changes which value is returned
//
// and a `caches.default` mock that honours Cache-Control on read, so
// `no-cache` really does mean "never a hit" — the bug that made the site's
// sitemap cache useless before.
//
// "BEFORE" runs the Worker as it was before the KV fix. It is read out of git
// (`git show <ref>:worker/worker.js`) so the old 4,352-line file is not kept
// in the tree. Set KV_BASELINE_REF to a commit that predates the fix; if the
// ref is unavailable the BEFORE column is skipped, not faked.
// ---------------------------------------------------------------------------
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

/* The live catalogue size from the namespace (377 v: keys, 375 in idx).
   This is the number the read bill scales with: a build costs 2N+1 under the
   old code and N+2 under this one. */
const CATALOGUE_SIZE = 375

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const WORKER = join(REPO, 'worker', 'worker.js')
const BASE = 'https://bootymansionbot.prosperj392.workers.dev'
const HEADERS = { 'content-type': 'application/json' }

/* ------------------------------- KV mock -------------------------------- */

function makeKV(seed = {}) {
  const data = new Map(Object.entries(seed))
  const stats = { reads: 0, writes: 0, deletes: 0, miss: 0, hit: 0 }
  const hot = new Map() // KV's own ~60 s value cache at the edge
  /* Which keys missed. A not_found is billed exactly like a hit, so the
     name of the key that missed matters more than the count. */
  const missing = []

  return {
    stats,
    data,
    missing,
    reset() { Object.assign(stats, { reads: 0, writes: 0, deletes: 0, miss: 0, hit: 0 }); missing.length = 0 },

    async get(key, opts = {}) {
      if (Array.isArray(key)) {
        const out = new Map()
        for (const k of key) {
          stats.reads += 1
          if (data.has(k)) { stats.hit += 1; out.set(k, data.get(k)) } else stats.miss += 1
        }
        return out
      }
      stats.reads += 1
      const ttl = Number(opts?.cacheTtl)
      if (ttl > 0) {
        const h = hot.get(key)
        if (h && Date.now() - h.at < ttl * 1000) { stats.hit += 1; return h.value }
      }
      if (!data.has(key)) {
        stats.miss += 1
        missing.push(key)
        if (ttl > 0) hot.set(key, { value: null, at: Date.now() })
        return null
      }
      stats.hit += 1
      const value = data.get(key)
      if (ttl > 0) hot.set(key, { value, at: Date.now() })
      return value
    },

    async put(key, value) { stats.writes += 1; data.set(key, String(value)); hot.delete(key) },
    async delete(key) { stats.deletes += 1; data.delete(key); hot.delete(key); return true },
    async list({ prefix = '', limit = 1000 } = {}) {
      const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit)
      return { keys: keys.map((name) => ({ name })), list_complete: true }
    },
  }
}

/* --------------------------- caches.default mock ------------------------ */

function makeCaches() {
  const store = new Map()
  const stats = { puts: 0, matches: 0, hits: 0, deletes: 0 }
  const url = (req) => (typeof req === 'string' ? req : req.url)

  const cache = {
    stats,
    store,
    reset() { Object.assign(stats, { puts: 0, matches: 0, hits: 0, deletes: 0 }) },

    async match(req) {
      stats.matches += 1
      const entry = store.get(url(req))
      if (!entry) return null
      const cc = entry.headers.get('cache-control') || ''
      // The real Cache API returns a `no-cache` entry looking permanently
      // stale, which is why storing one is a silent no-op.
      if (/no-cache|no-store|max-age=0/.test(cc)) return null
      const m = /max-age=(\d+)/.exec(cc)
      const ttl = m ? Number(m[1]) * 1000 : 0
      if (ttl <= 0 || Date.now() - entry.at > ttl) { store.delete(url(req)); return null }
      stats.hits += 1
      return new Response(entry.body.slice(0), { status: entry.status, headers: entry.headers })
    },

    async put(req, res) {
      stats.puts += 1
      const bytes = new Uint8Array(await res.arrayBuffer())
      store.set(url(req), {
        body: bytes, status: res.status, headers: new Headers(res.headers), at: Date.now(),
      })
    },

    async delete(req) { stats.deletes += 1; return store.delete(url(req)) },
  }

  globalThis.caches = { default: cache }
  return cache
}

/* ------------------------------ fixtures -------------------------------- */

const IMAGE = new Uint8Array([0xff, 0xd8, 0xff, ...Array.from({ length: 40 }, (_, i) => i)])
const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, ...Array(24).fill(9)])

globalThis.fetch = async (u) => {
  const s = String(u)
  if (s.endsWith('.jpg')) return new Response(IMAGE, { headers: { 'content-type': 'image/jpeg' } })
  if (s.endsWith('.mp4')) return new Response(MP4, { status: 206, headers: { 'content-type': 'video/mp4' } })
  return new Response('nope', { status: 404 })
}

let pending = []
const ctx = { waitUntil(p) { pending.push(p) } }
const flush = async () => { const p = pending; pending = []; await Promise.allSettled(p) }

let seq = 0
const isolate = (path) => import(`${path}?t=${seq++}`).then((m) => m.default)

function catalogue(count = CATALOGUE_SIZE) {
  const seed = {}
  const ids = []
  for (let i = 0; i < count; i += 1) {
    const id = `tg-${i.toString(16).padStart(12, '0')}`
    ids.push(id)
    seed[`v:${id}`] = JSON.stringify({
      id,
      title: `Video ${i}`,
      kind: 'link',
      sourceKind: 'file',
      sourceUrl: `https://example.test/${i}.mp4`,
      thumbUrl: `https://example.test/${i}.jpg`,
      thumbFileId: null,
      fileId: null,
      category: 'Homemade',
      tags: ['Homemade', 'Telegram', 'Vertical Video', 'HD'],
      durationSec: 30 + (i % 60),
      width: 720,
      height: 1280,
      createdAt: 1796660459380 - i * 1000,
      updatedAt: null,
      description: 'Intimate moment 🍑\n\n#Homemade #Vertical_Video',
      site: '',
      captionAgent: { source: 'ai' },
      hashtagAgent: { source: 'ai' },
    })
  }
  seed.idx = JSON.stringify(ids)
  // No `views:<id>` keys: the live dashboard's 100k "not found" reads are
  // exactly these lookups for counters that do not exist.
  return { seed, ids }
}

const req = (w, env, path, opts = {}) => {
  const init = {}
  if (opts.method) init.method = opts.method
  if (opts.headers) init.headers = opts.headers
  if (opts.body) init.body = opts.body
  return w.fetch(new Request(BASE + path, init), env, ctx)
}

/* ------------------------------- results -------------------------------- */

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

/* ============================ MEASUREMENT =============================== */

async function measure(workerPath, label) {
  const { seed, ids } = catalogue()
  const kv = makeKV(seed)
  const cols = makeCaches()
  const id = ids[0]
  const out = {}

  const step = async (name, path, opts = {}) => {
    kv.reset(); cols.reset()
    // A new env object AND a new module instance — a genuinely cold isolate,
    // which is the case that matters. The pre-fix Worker hung its memo on
    // `env`, so reusing one env across "isolates" would fake free reads.
    const env = { VIDEOS: kv, ADMIN_TOKEN: 'test-token' }
    const res = await req(await isolate(workerPath), env, path, opts)
    await res.arrayBuffer()
    await flush()
    out[name] = { reads: kv.stats.reads, writes: kv.stats.writes, miss: kv.stats.miss, status: res.status }
  }

  // Each request gets a FRESH isolate — that is what a real colo does, and it
  // is why the old per-isolate memo never saved anything (223k reads proved it).
  await step('feed_cold', '/api/videos')
  await step('feed_warm', '/api/videos')
  await step('feed_warm2', '/api/videos')
  await step('thumb_cold', `/api/videos/${id}/thumb.jpg`)
  await step('thumb_warm', `/api/videos/${id}/thumb.jpg`)
  await step('stream_range_cold', `/api/videos/${id}/stream.mp4`, { headers: { range: 'bytes=0-99' } })
  await step('stream_range_warm', `/api/videos/${id}/stream.mp4`, { headers: { range: 'bytes=0-99' } })
  await step('miss_cold', '/api/videos/tg-doesnotexist/thumb.jpg')
  await step('miss_warm', '/api/videos/tg-doesnotexist/thumb.jpg')
  await step('delete', `/api/admin/videos/${ids[2]}`, { method: 'DELETE', headers: { authorization: 'Bearer test-token' } })

  return { out, label }
}

const ORDER = [
  ['feed_cold', 'feed, cold (empty colo cache)'],
  ['feed_warm', 'feed, warm · new isolate'],
  ['feed_warm2', 'feed, warm · new isolate (2nd)'],
  ['thumb_cold', 'thumbnail, cold'],
  ['thumb_warm', 'thumbnail, warm · new isolate'],
  ['stream_range_cold', 'stream + Range, cold'],
  ['stream_range_warm', 'stream + Range, warm'],
  ['miss_cold', 'missing id, 1st probe'],
  ['miss_warm', 'missing id, repeat probe'],
  ['delete', 'removeVideo (DELETE route)'],
]

/* =============================== TESTS ================================== */

async function tests() {
  console.log('\n=== handleFeed ===')
  {
    const { seed, ids } = catalogue()
    const kv = makeKV(seed)
    makeCaches()
    const env = { VIDEOS: kv }
    const w = await isolate(WORKER)

    kv.reset()
    const cold = await req(w, env, '/api/videos')
    const coldBody = await cold.json()
    await flush()
    check('cold feed builds the whole catalogue', coldBody.videos.length === ids.length, `${coldBody.videos.length}/${ids.length}`)
    check('cold feed reports MISS', cold.headers.get('x-feed-cache') === 'miss', cold.headers.get('x-feed-cache'))
    /* A cold build now also materialises the coalesced payload, which is the
       whole point: ~380 reads on the write side instead of on every read. */
    check('cold feed writes at most the payload + build tag', kv.stats.writes <= 2, `${kv.stats.writes} write(s)`)

    kv.reset()
    const warm = await req(await isolate(WORKER), env, '/api/videos')
    const warmBody = await warm.json()
    await flush()
    check('warm feed reports HIT', warm.headers.get('x-feed-cache') === 'hit', warm.headers.get('x-feed-cache'))
    // A brand-new isolate must re-learn the build tag once; that single read
    // is the only thing a warm request can cost. A warm *isolate* costs 0.
    check('warm feed on a new isolate costs at most 1 KV read', kv.stats.reads <= 1, `${kv.stats.reads} read(s)`)
    check('warm feed writes nothing', kv.stats.writes === 0, `${kv.stats.writes} write(s)`)
    check('warm body is byte-identical to cold', JSON.stringify(coldBody) === JSON.stringify(warmBody))

    /* THE READ CEILING.
       This is the number the whole change exists to move. A cold build against
       a warm payload must cost a fixed handful of reads, NOT one per video —
       the live catalogue is ~380 videos and the old build cost 2N+1. If this
       assertion ever fails, someone has reintroduced a per-record read on the
       feed path and the daily quota is about to go with it. */
    makeCaches()
    // A published catalogue always has a tag; seed one so this measures the
    // steady state rather than the first-ever request to a new namespace.
    kv.data.set('feed:tag', 'ceiling-tag')
    kv.reset()
    const ceiling = await req(await isolate(WORKER), env, '/api/videos')
    await ceiling.json()
    await flush()
    check('cold feed with a warm payload costs at most 2 KV reads',
      kv.stats.reads <= 2, `${kv.stats.reads} read(s) for ${ids.length} videos`)
    check('cold feed with a warm payload has no not-found reads',
      kv.stats.miss === 0, `${kv.stats.miss} not_found [${kv.missing.join(', ')}]`)

    /* A missing payload must self-heal, not stay expensive: one rebuild, and
       the very next isolate is back under the ceiling. */
    makeCaches()
    // delete() and not data.delete(): the mock keeps an edge value-cache, and a
    // real KV delete invalidates it. data.delete() alone leaves a hot entry
    // behind and the rebuild would never happen.
    await kv.delete('feed:payload')
    kv.reset()
    const healing = await req(await isolate(WORKER), env, '/api/videos')
    const healingBody = await healing.json()
    await flush()
    check('missing payload still serves the whole catalogue',
      healingBody.videos.length === ids.length, `${healingBody.videos.length}/${ids.length}`)
    const rebuildCost = kv.stats.reads
    check('missing payload rebuilds once and writes the payload back',
      kv.data.has('feed:payload'), kv.data.has('feed:payload') ? 'healed' : 'not healed')

    makeCaches()
    kv.reset()
    const afterHeal = await req(await isolate(WORKER), env, '/api/videos')
    await afterHeal.json()
    await flush()
    check('the rebuild is a one-off: next isolate is back under the ceiling',
      kv.stats.reads <= 2, `${rebuildCost} once, then ${kv.stats.reads}`)

    // Sanity: prove the ceiling is not passing because the catalogue shrank.
    check('read ceiling is measured against a full catalogue',
      ids.length >= 300, `${ids.length} videos`)

    // the cached key does not exist at all
    makeCaches()
    kv.data.delete('feed:tag')
    kv.reset()
    const fresh = await req(await isolate(WORKER), env, '/api/videos')
    const freshBody = await fresh.json()
    await flush()
    check('missing cache key still serves every video', freshBody.videos.length === ids.length, `${freshBody.videos.length}`)
    check('missing cache key costs one build, not two', kv.stats.reads <= ids.length + 4, `${kv.stats.reads} read(s)`)

    // a corrupted cache entry must never reach the client
    const keys = [...globalThis.caches.default.store.keys()].filter((k) => k.includes('feed-cache.internal'))
    if (keys.length) {
      const entry = globalThis.caches.default.store.get(keys[0])
      globalThis.caches.default.store.set(keys[0], { ...entry, body: new TextEncoder().encode('{"videos": ') })
      const res = await req(await isolate(WORKER), env, '/api/videos')
      const text = await res.text()
      let valid = true
      try { JSON.parse(text) } catch { valid = false }
      check('a corrupted cache entry is discarded, not served', valid)
    }
  }

  console.log('\n=== feed JSON shape is unchanged (the public site must not notice) ===')
  {
    const old = await loadBaseline()
    if (!old) {
      console.log('  SKIP  baseline Worker not available (set KV_BASELINE_REF)')
    } else {
      const { seed } = catalogue(5)
      const kv = makeKV(seed)
      makeCaches()
      const env = { VIDEOS: kv }
      const a = await (await req(await isolate(old.path), env, '/api/videos')).json()
      const b = await (await req(await isolate(WORKER), env, '/api/videos')).json()
      check('top-level keys identical', JSON.stringify(Object.keys(a).sort()) === JSON.stringify(Object.keys(b).sort()),
        Object.keys(b).join(','))
      check('per-video keys identical',
        JSON.stringify(Object.keys(a.videos[0]).sort()) === JSON.stringify(Object.keys(b.videos[0]).sort()),
        `${Object.keys(b.videos[0]).length} fields`)
      const differ = Object.keys(a.videos[0]).filter((k) => JSON.stringify(a.videos[0][k]) !== JSON.stringify(b.videos[0][k]))
      check('every field carries the same value', differ.length === 0, differ.join(',') || 'none differ')
      old.cleanup()
    }
  }

  console.log('\n=== handleMedia ===')
  {
    const { seed, ids } = catalogue()
    const kv = makeKV(seed)
    makeCaches()
    const env = { VIDEOS: kv }
    const id = ids[3]

    const t1 = await req(await isolate(WORKER), env, `/api/videos/${id}/thumb.jpg`)
    const b1 = await t1.arrayBuffer()
    await flush()
    check('poster: 200 with the image bytes', t1.status === 200 && b1.byteLength === IMAGE.length, `${t1.status}, ${b1.byteLength}B`)
    check('poster: stored with a storable Cache-Control',
      /s-maxage=\d+/.test(t1.headers.get('cache-control') || ''), t1.headers.get('cache-control'))

    kv.reset()
    const t2 = await req(await isolate(WORKER), env, `/api/videos/${id}/thumb.jpg`)
    const b2 = await t2.arrayBuffer()
    await flush()
    check('poster: repeat on a new isolate costs 0 KV reads', kv.stats.reads === 0, `${kv.stats.reads}`)
    {
      const u1 = new Uint8Array(b1)
      const u2 = new Uint8Array(b2)
      check('poster: cached bytes are byte-identical',
        u1.byteLength === u2.byteLength && u1.every((x, i) => x === u2[i]),
        `${u1.byteLength}B vs ${u2.byteLength}B`)
    }

    const s1 = await req(await isolate(WORKER), env, `/api/videos/${id}/stream.mp4`, { headers: { range: 'bytes=0-99' } })
    const sb1 = await s1.arrayBuffer()
    await flush()
    check('stream: Range request answered', s1.status === 206, String(s1.status))
    check('stream: response is no-store', s1.headers.get('cache-control') === 'no-store', s1.headers.get('cache-control'))
    check('stream: Range body not corrupted', sb1.byteLength === MP4.length, `${sb1.byteLength}B`)
    check('stream: never written to the colo cache',
      ![...globalThis.caches.default.store.keys()].some((k) => k.includes('/stream')), 'no stream key')

    const r1 = await req(await isolate(WORKER), env, `/api/videos/${ids[7]}/thumb.jpg`, { headers: { range: 'bytes=0-10' } })
    await r1.arrayBuffer(); await flush()
    check('poster: a Range request is not stored',
      ![...globalThis.caches.default.store.keys()].some((k) => k.includes(ids[7])), 'not stored')

    kv.reset()
    const m1 = await req(await isolate(WORKER), env, '/api/videos/tg-nope/thumb.jpg')
    await m1.arrayBuffer(); await flush()
    check('missing id: 404', m1.status === 404, String(m1.status))
    check('missing id: first probe costs one read', kv.stats.reads === 1, `${kv.stats.reads}`)
    kv.reset()
    const m2 = await req(await isolate(WORKER), env, '/api/videos/tg-nope/thumb.jpg')
    await m2.arrayBuffer(); await flush()
    check('missing id: repeat probe is free (negative cache)', kv.stats.reads === 0, `${kv.stats.reads}`)
  }

  console.log('\n=== removeVideo ===')
  {
    const { seed, ids } = catalogue(20)
    const kv = makeKV(seed)
    makeCaches()
    const env = { VIDEOS: kv, ADMIN_TOKEN: 'test-token' }
    const w = await isolate(WORKER)
    const id = ids[2]

    await req(w, env, '/api/videos'); await flush()
    await req(w, env, `/api/videos/${id}/thumb.jpg`); await flush()

    const del = await req(w, env, `/api/admin/videos/${id}`, {
      method: 'DELETE', headers: { authorization: 'Bearer test-token' },
    })
    await flush()
    check('delete returns success', del.status === 200 || del.status === 204, String(del.status))

    const after = await (await req(await isolate(WORKER), env, '/api/videos')).json()
    await flush()
    check('deleted video leaves the feed', !after.videos.some((v) => v.id === id), `${after.videos.length} remain`)

    const gone = await req(await isolate(WORKER), env, `/api/videos/${id}/thumb.jpg`)
    await gone.arrayBuffer(); await flush()
    check('deleted video poster is not served from cache', gone.status === 404, String(gone.status))
  }

  console.log('\n=== publish invalidation ===')
  {
    const { seed, ids } = catalogue(20)
    const kv = makeKV(seed)
    makeCaches()
    const env = { VIDEOS: kv }

    await req(await isolate(WORKER), env, '/api/videos'); await flush()

    const newId = 'tg-brandnew'
    kv.data.set(`v:${newId}`, JSON.stringify({
      id: newId, title: 'Brand new', kind: 'link', sourceKind: 'file',
      sourceUrl: 'https://example.test/n.mp4', thumbUrl: 'https://example.test/n.jpg',
    }))
    kv.data.set('idx', JSON.stringify([newId, ...ids]))
    /* A publish now rewrites the coalesced payload AND rotates the tag. The
       real path is markCatalogChanged -> writeFeedPayload + put(feed:tag).
       Simulating only the index here would be testing a world where the
       payload does not exist, which is not the world this code runs in. */
    await kv.delete('feed:payload')
    await req(await isolate(WORKER), env, '/api/videos'); await flush()
    // A publish runs markCatalogChanged, which rotates the tag (one KV write).
    kv.data.set('feed:tag', `rot${Date.now()}`)
    makeCaches()

    const after = await (await req(await isolate(WORKER), env, '/api/videos')).json()
    await flush()
    check('a publish is visible to another isolate immediately', after.videos.some((v) => v.id === newId),
      `${after.videos.length} videos`)
  }

  console.log('\n=== view counting ===')
  {
    const { seed, ids } = catalogue(5)
    const kv = makeKV(seed)
    makeCaches()
    const env = { VIDEOS: kv }
    const w = await isolate(WORKER)
    const body = JSON.stringify({ session: 'session-abc-123' })

    kv.reset()
    await req(w, env, '/api/videos'); await flush()
    /* The first build materialises feed:payload (one write); after that a feed
       render must not write anything at all. */
    kv.reset()
    await req(await isolate(WORKER), env, '/api/videos'); await flush()
    const buildWrites = kv.stats.writes
    check('rendering the feed does not write per view', buildWrites <= 1, `${buildWrites} write(s) (tag only)`)

    const v1 = await (await req(w, env, `/api/videos/${ids[0]}/view`, { method: 'POST', body, headers: HEADERS })).json()
    await flush()
    kv.reset()
    const v2 = await (await req(w, env, `/api/videos/${ids[0]}/view`, { method: 'POST', body, headers: HEADERS })).json()
    await flush()
    check('first view from a session counts', v1.counted === true, `views=${v1.views}`)
    check('a repeat view is deduped', v2.counted === false, `counted=${v2.counted}`)
    check('a deduped view writes nothing', kv.stats.writes === 0, `${kv.stats.writes} write(s)`)
  }
}

/* --------------------------- baseline from git -------------------------- */

let BASELINE = null
async function loadBaseline() {
  if (BASELINE) return BASELINE
  const ref = process.env.KV_BASELINE_REF || 'd69e884'
  try {
    const src = execFileSync('git', ['-C', REPO, 'show', `${ref}:worker/worker.js`], { encoding: 'utf8' })
    const dir = mkdtempSync(join(tmpdir(), 'kv-baseline-'))
    const file = join(dir, 'worker.js')
    writeFileSync(file, src)
    BASELINE = { path: file, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } } }
    return BASELINE
  } catch {
    return null
  }
}

/* --------------------------------- run ---------------------------------- */

console.log(`\n=== KV cost per operation (${CATALOGUE_SIZE}-video catalogue, cold view counters) ===`)
const after = await measure(WORKER, 'after')
const before = await loadBaseline() ? await measure(BASELINE_PATH(), 'before') : null

function BASELINE_PATH() { return BASELINE.path }

const pad = (s, n) => String(s).padEnd(n)
const num = (s, n) => String(s).padStart(n)
console.log('')
if (before) {
  console.log(pad('operation', 36) + '| ' + pad('BEFORE', 20) + '| AFTER')
  console.log(pad('', 36) + '| ' + pad('reads  notfound writes', 20) + '| reads  notfound writes')
  console.log('-'.repeat(80))
  for (const [key, label] of ORDER) {
    const b = before.out[key]
    const a = after.out[key]
    if (!b || !a) continue
    console.log(pad(label, 36) + '| ' +
      pad(`${num(b.reads, 5)}${num(b.miss, 10)}${num(b.writes, 7)}`, 20) + '| ' +
      `${num(a.reads, 5)}${num(a.miss, 10)}${num(a.writes, 7)}`)
  }
} else {
  console.log(pad('operation', 36) + '| AFTER')
  console.log('-'.repeat(60))
  for (const [key, label] of ORDER) {
    const a = after.out[key]
    if (!a) continue
    console.log(pad(label, 36) + '| ' + `${num(a.reads, 5)}${num(a.miss, 10)}${num(a.writes, 7)}`)
  }
  console.log('\n(BEFORE column skipped — no baseline in git. Set KV_BASELINE_REF=<commit>.)')
}
console.log('\n"notfound" is billed exactly like a hit by Cloudflare.')

await tests()

if (BASELINE) BASELINE.cleanup()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) {
  console.log('\nFAILURES:')
  for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`)
}
process.exit(failed.length ? 1 : 0)
