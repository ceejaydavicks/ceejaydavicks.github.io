#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Measure the bot Worker's KV cost and cache behaviour, from YOUR machine.
#
# The sandbox that wrote this fix cannot reach the domain over TLS, so this is
# the probe that produces the real numbers. It answers three questions:
#
#   1. Is the feed coming from the colo cache?   (X-Feed-Cache: hit | miss)
#   2. Is a poster coming from the colo cache?   (2nd request should be fast)
#   3. What does a crawler sweep cost now?
#
# READ THE HEADERS, NOT THE CLOCK. `X-Feed-Cache: hit` means zero KV reads.
# Run it once, wait an hour (the default FEED_CACHE_TTL_SEC), run it again and
# compare — the second window should be mostly `hit`.
#
# Usage:
#   ./scripts/kv-cost-probe.sh                      # defaults to the live host
#   ./scripts/kv-cost-probe.sh https://your.workers.dev
# ---------------------------------------------------------------------------
set -u

BASE="${1:-https://bootymansionbot.prosperj392.workers.dev}"

# Colours only when talking to a terminal.
if [ -t 1 ]; then B=$'\e[1m'; DIM=$'\e[2m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'
else B=''; DIM=''; G=''; Y=''; R=''; N=''; fi

say() { printf '%s\n' "$*"; }
hr()  { printf '%s\n' "${DIM}────────────────────────────────────────────────────────────${N}"; }

hits=0; misses=0

# One request; print status, cache headers and time.
probe() {
  local label="$1" url="$2" show_body="${3:-0}"
  local out headers code time body
  out=$(curl -sS -m 20 -o /tmp/kvprobe.$$ -D /tmp/kvprobe.h.$$ \
        -w '%{http_code} %{time_total} %{size_download}' "$url" 2>&1) || {
    printf '  %-28s %sNETWORK ERROR%s  %s\n' "$label" "$R" "$N" "$out"; return 1; }
  code=$(printf '%s' "$out" | awk '{print $1}')
  time=$(printf '%s' "$out" | awk '{print $2}')
  body=$(printf '%s' "$out" | awk '{print $3}')

  local xf cc age vary sc xth
  xf=$(grep -i '^x-feed-cache:'      /tmp/kvprobe.h.$$ | tr -d '\r' | cut -d' ' -f2-)
  xth=$(grep -i '^x-thumb-cache:'    /tmp/kvprobe.h.$$ | tr -d '\r' | cut -d' ' -f2-)
  cc=$(grep -i '^cache-control:'     /tmp/kvprobe.h.$$ | tr -d '\r' | cut -d' ' -f2-)
  age=$(grep -i '^age:'              /tmp/kvprobe.h.$$ | tr -d '\r' | cut -d' ' -f2-)
  vary=$(grep -i '^vary:'            /tmp/kvprobe.h.$$ | tr -d '\r' | cut -d' ' -f2-)
  sc=$(grep -i '^set-cookie:'        /tmp/kvprobe.h.$$ | tr -d '\r' | cut -d' ' -f2- | cut -c1-40)

  # A poster reports its own cache status; a feed reports x-feed-cache.
  local signal="${xf:-${xth:-}}"
  local mark=''
  case "${signal:-}" in
    hit)  mark="${G}HIT${N}  (0 KV reads)";  hits=$((hits + 1)) ;;
    miss) mark="${Y}MISS${N} (1 build)";     misses=$((misses + 1)) ;;
    *)    mark="${DIM}${xf:-n/a}${N}" ;;
  esac

  local ms
  ms=$(awk -v t="$time" 'BEGIN{printf "%.0f", t*1000}')
  printf '  %-24s %s  %7sms  %7sB  %s\n' "$label" "$code" "$ms" "$body" "$mark"
  printf '      %scache-control:%s %s\n' "$DIM" "$N" "${cc:-—}"
  [ -n "${age:-}" ]   && printf '      %sage:%s %s\n' "$DIM" "$N" "$age"
  [ -n "${vary:-}" ]  && printf '      %svary:%s %s\n' "$DIM" "$N" "$vary"
  [ -n "${sc:-}" ]    && printf '      %sset-cookie:%s %s\n' "$DIM" "$N" "$sc"
  [ -n "${xth:-}" ]   && printf '      %sx-thumb-cache:%s %s\n' "$DIM" "$N" "$xth"
  if [ "$show_body" = 1 ]; then
    printf '      %sbody:%s %s\n' "$DIM" "$N" "$(head -c 90 /tmp/kvprobe.$$ | tr -d '\n')"
  fi
  rm -f /tmp/kvprobe.$$ /tmp/kvprobe.h.$$
  return 0
}

say ""
say "${B}Bot Worker KV cost probe${N}"
say "  host: $BASE"
say "  $(date -u '+%Y-%m-%d %H:%M:%SZ')"
hr

say "${B}1. Feed — three requests in a row${N}"
say "${DIM}   req 1 is allowed to be a MISS (it builds). req 2 and 3 should be HIT.${N}"
for i in 1 2 3; do probe "feed #$i" "$BASE/api/videos" 0; sleep 1; done
hr

say "${B}2. A poster — three requests in a row${N}"
say "${DIM}   The first may cost one KV read; the rest must cost none.${N}"
# Pull a real id + slug out of the feed if we can.
THUMB=$(curl -sS -m 20 "$BASE/api/videos" 2>/dev/null \
        | tr ',' '\n' | grep -o '"thumbUrl":"[^"]*"' | head -1 | cut -d'"' -f4)
if [ -n "${THUMB:-}" ]; then
  case "$THUMB" in
    /*) THUMB="${BASE}${THUMB}" ;;
    *)  # The public feed always advertises the workers.dev host; when probing
        # a different host, keep the path and swap the origin.
        THUMB="${BASE}$(printf '%s' "$THUMB" | sed 's#^[a-z]*://[^/]*##')" ;;
  esac
  say "${DIM}   using ${THUMB}${N}"
  for i in 1 2 3; do probe "thumb #$i" "$THUMB" 0; sleep 1; done
else
  say "  ${Y}could not find a thumbUrl in the feed${N} — is the feed empty?"
fi
hr

say "${B}3. What a crawler sweep costs${N}"
say "${DIM}   Fetch 10 DIFFERENT posters twice. The second round must be free:${N}"
say "${DIM}   that is what turns a Googlebot sweep from N reads into one.${N}"
mapfile -t IDS < <(curl -sS -m 20 "$BASE/api/videos" 2>/dev/null \
  | tr ',' '\n' | grep -o '"thumbUrl":"[^" ]*/api/videos/[^/"]*/thumb.jpg"' \
  | sed 's#.*/api/videos/##; s#/thumb.jpg"##' | head -10)
if [ "${#IDS[@]}" -gt 0 ]; then
  before_hits=$hits; before_miss=$misses
  for id in "${IDS[@]}"; do probe "sweep $id" "$BASE/api/videos/$id/thumb.jpg" 0; done
  say "  ${DIM}— second round, same ids —${N}"
  for id in "${IDS[@]}"; do probe "again $id" "$BASE/api/videos/$id/thumb.jpg" 0; done
else
  say "  ${Y}no poster ids found${N}"
fi
hr

say "${B}4. Where the quota stands${N}"
say "  Cloudflare dashboard → Workers & Pages → KV → your namespace → the"
say "  'Read' count for today. The free allowance is 100,000 reads/day and it"
say "  resets at 00:00 UTC. Rough expectation on this code at 3 colos and a"
say "  1 h feed TTL: ${B}~34,000 reads/day${N}, i.e. about a third of the cap."
hr

say "${B}Summary of this run${N}"
printf '  feed responses:  %s%d hit%s / %s%d miss%s\n' "$G" "$hits" "$N" "$Y" "$misses" "$N"
if [ "$misses" -eq 0 ] && [ "$hits" -gt 0 ]; then
  say "  ${G}Every response came from a cache.${N}"
elif [ "$misses" -gt 0 ] && [ "$hits" -eq 0 ]; then
  say "  ${R}Nothing was cached.${N} Either this is a cold colo every time (expected"
  say "  on the very first request after a deploy) or the Cache API is not"
  say "  storing anything — check that the response says"
  say "  'cache-control: ... s-maxage=3600' and not 'no-cache'."
else
  say "  ${Y}Mixed.${N} A MISS per colo per feed TTL is expected; a MISS on every"
  say "  request is not."
fi
say ""
