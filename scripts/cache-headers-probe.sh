#!/usr/bin/env bash
# Live cache-header probe for bootymansion.com.
#
# Run this from a machine with normal internet access (this is exactly the
# measurement the task asks for). It requests each public data route THREE
# times in a row with no cookies, and prints:
#
#   cf-cache-status   what Cloudflare's own CDN did (DYNAMIC is expected for a
#                     Function route: Cloudflare does not CDN-cache those)
#   x-edge-cache      what OUR Cache API did: MEMORY / HIT / MISS / STALE
#   age               CDN age (only meaningful when cf-cache-status is HIT)
#   cache-control     the policy the browser is given
#   vary, set-cookie  the two headers that silently break caching
#
# The pair that matters is x-edge-cache: request 1 should be MISS, requests 2
# and 3 should be MEMORY or HIT. If they are MISS every time, the cache is not
# working and the rows-read bill will stay high.

set -u
HOST="https://bootymansion.com"

probe() {
  local path="$1"
  echo
  echo "=== $path ==="
  for i in 1 2 3; do
    # -sS quiet, -D- headers, -o /dev/null no body, no cookie jar on purpose
    local headers
    headers=$(curl -sS -o /dev/null -D - "${HOST}${path}" 2>/dev/null)
    local code cfs xec age cc vary sc
    code=$(printf '%s' "$headers" | awk 'NR==1{print $2}')
    cfs=$(printf '%s' "$headers" | tr -d '\r' | awk -F': ' 'tolower($1)=="cf-cache-status"{print $2}')
    xec=$(printf '%s' "$headers" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-edge-cache"{print $2}')
    age=$(printf '%s' "$headers" | tr -d '\r' | awk -F': ' 'tolower($1)=="age"{print $2}')
    cc=$(printf '%s' "$headers" | tr -d '\r' | awk -F': ' 'tolower($1)=="cache-control"{print $2}')
    vary=$(printf '%s' "$headers" | tr -d '\r' | awk -F': ' 'tolower($1)=="vary"{print $2}')
    sc=$(printf '%s' "$headers" | tr -d '\r' | awk -F': ' 'tolower($1)=="set-cookie"{print "PRESENT"}')
    printf '  req %s  status=%-3s  cf-cache-status=%-9s  x-edge-cache=%-6s  age=%-4s  vary=%-5s  set-cookie=%s\n' \
      "$i" "${code:-?}" "${cfs:--}" "${xec:--}" "${age:--}" "${vary:--}" "${sc:--}"
    printf '         cache-control: %s\n' "${cc:--}"
    sleep 1
  done
}

echo "Expecting: req 1 = MISS, req 2/3 = HIT or MEMORY."
echo "cf-cache-status=DYNAMIC is CORRECT on a Function route (Cloudflare does"
echo "not CDN-cache Function responses; our Cache API is what must hit)."

probe "/api/videos?limit=24"
probe "/api/settings"
probe "/api/version"
probe "/"
probe "/sitemap.xml"
probe "/sitemap-videos-1.xml"

echo
echo "=== data centre ==="
curl -sS "${HOST}/cdn-cgi/trace" | grep -E '^(colo|loc)='

echo
echo "=== what is in the admin diagnostics (needs the admin cookie) ==="
echo "  curl -sS -b 'bm_session=<your cookie>' '${HOST}/api/diagnostics?daily=1' | head -c 2000"
echo
echo "Read it as:"
echo "  daily.routes[]      rows read per route today"
echo "  daily.budget.percent  how much of the 5,000,000 daily limit is used"
echo "  traffic.families[]  share of requests by Googlebot / bingbot / other-bot / browser"
