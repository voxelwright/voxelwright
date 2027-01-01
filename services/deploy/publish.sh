#!/usr/bin/env bash
# Run from deploy/ after assembling target folders. Actions supplies the commit and summary file.
# Usage: bash publish.sh [dev | site | production]
set -euo pipefail
target=${1:-production}
if [[ -z "${CLOUDFLARE_API_TOKEN:-}" || -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]]; then
  echo "Missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID for target '$target'. Configure them in the GitHub environment secrets." >&2
  exit 1
fi
publish() (
  set -e
  local worker=$1 mode=$2 origin=$3 folder=$4
  local args=(--message "$GITHUB_SHA") pages=() manifest="" pin=""
  if [[ -n "$mode" ]]; then
    args+=(--mode "$mode")
  fi
  if [[ "$mode" == world || "$mode" == world-dev ]]; then
    # The pinned release as it is: a city with rebuilt buildings (#2580) stops here, before the upload.
    node buildings.ts check "$folder"
    pin="$(node -p "require('../../engine/sf/pilot/current.json').release")"
    manifest="/$(node -p "require('../../engine/sf/pilot/current.json').manifest")"
    # (The three words are any friend's link: the game answers at each, public-routes.ts `phraseRedirects`.)
    pages=(/ /foggy-pelican-trolley /build.json /current.json "$manifest")
  else
    pages=(/ /blog/ /blog/feed.xml)
  fi
  local curl_auth=()
  if [[ -n "${CF_ACCESS_CLIENT_ID:-}" && -n "${CF_ACCESS_CLIENT_SECRET:-}" ]]; then
    curl_auth=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET")
  fi
  local deployed=false
  finish() {
    local code=$?
    if (( code != 0 )); then
      if [[ "$deployed" == true ]]; then
        if npx wrangler rollback --name "$worker" -y -m "live check failed for $GITHUB_SHA"; then
          echo "- $worker failed its live check and rolled back." >> "$GITHUB_STEP_SUMMARY"
        else
          echo "- $worker failed its live check and rollback failed." >> "$GITHUB_STEP_SUMMARY"
        fi
      else
        echo "- $worker deploy failed before confirmation." >> "$GITHUB_STEP_SUMMARY"
      fi
      # A CLI failure can follow a successful upload. Report what actually has traffic.
      npx wrangler deployments status --name "$worker" >> "$GITHUB_STEP_SUMMARY" ||
        echo "Could not read $worker traffic status." >> "$GITHUB_STEP_SUMMARY"
    fi
  }
  trap finish EXIT
  # The blog's posts are in a store of their own: without it every post would be gone from the site (blog-db.ts).
  if [[ -z "$mode" ]]; then
    node blog-db.ts
  fi
  # zahynailo.dev's "/" brings in the live city: everything it asks for must be in the folder before it goes (#2288).
  if [[ -z "$mode" && -f "$folder/index.html" ]] && grep -q 'data-view=' "$folder/index.html"; then
    node buildings.ts check "$folder"
    node landing-check.ts "$folder"
  fi
  # Workers build into the same .cloudflare/output next to cloudflare.config.ts, so two builds at once wipe each
  # other's output ("no root config found"). Take turns for the build and upload; the live checks still overlap.
  flock .cf-build.lock npx cf deploy "${args[@]}"
  deployed=true
  # Cloudflare can be a few seconds late to know a good upload (#3124): ask again. Each try judges only its own answer
  # (tee empties the file first), chained with && because `set -e` is off inside `if`.
  # The commit must be the Message of the version listed at (100%), inside its own block: after a rollback, the
  # deployment's own Message names the commit that is no longer served.
  local serving='
    /^(Version\(s\):)?[ \t]*\([0-9.]+%\)/ { full = index($0, "(100%)") }
    full && NF == 2 && $1 == "Message:" && $2 == sha { found = 1 }
    END { exit !found }'
  local try wait=${PUBLISH_CONFIRM_WAIT_SECONDS:-3}
  for try in 1 2 3 4 5 6 7 8 9 10; do
    if npx wrangler deployments status --name "$worker" | tee "status.$worker.txt" &&
      awk -v sha="$GITHUB_SHA" "$serving" "status.$worker.txt"; then
      break
    fi
    (( try < 10 )) || exit 1
    echo "$worker deployment not confirmed yet (try $try/10; waiting ${wait}s)" >&2
    sleep "$wait"
  done
  # Retry HTTP 404 or a stale /current.json pin briefly: Cloudflare Workers edge propagation can
  # take several seconds after cf deploy reports 100% when a new release swaps thousands of assets.
  get() {
    local path=$1 want_pin=${2:-} attempt status
    for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
      if [[ -n "$want_pin" ]]; then
        status=$(curl -sS --max-time 30 -o "body.$worker.tmp" -D "headers.$worker.txt" -w '%{http_code}' "${curl_auth[@]}" -H 'Cache-Control: no-cache' "$origin$path" || true)
      else
        status=$(curl -sS --max-time 30 -o /dev/null -D "headers.$worker.txt" -w '%{http_code}' "${curl_auth[@]}" -H 'Accept-Encoding: br, gzip' "$origin$path" || true)
      fi
      status=${status:-000}
      if [[ "$status" == 200 ]]; then
        if [[ -z "$want_pin" ]] || grep -Fq "$want_pin" "body.$worker.tmp"; then
          echo "$status"
          return 0
        fi
        status="200-stale-pin"
      fi
      if (( attempt < 15 )); then
        echo "$origin$path $status (attempt $attempt/15; waiting for edge propagation)" >&2
        sleep 3
      fi
    done
    cat "headers.$worker.txt" >&2 || true
    echo "$status"
  }
  local page status
  for page in "${pages[@]}"; do
    if [[ ( "$mode" == world || "$mode" == world-dev ) && "$page" == /current.json ]]; then
      status=$(get "$page" "$pin")
    else
      status=$(get "$page")
    fi
    echo "$origin$page $status"
    test "$status" = 200
  done
  if [[ "$mode" == world || "$mode" == world-dev ]]; then
    grep -qi '^content-encoding: br' "headers.$worker.txt"
    grep -qi "^content-length: $(stat -c%s "$folder$manifest.br")"$'\r'"\?$" "headers.$worker.txt"
    # The stored `.br` copy must come from static assets, never the Worker (#1113): plain bytes, exact `.br` length,
    # no Content-Encoding, and no Worker Vary: Accept-Encoding.
    status=$(get "$manifest.br")
    echo "$origin$manifest.br $status"
    test "$status" = 200
    if grep -qi '^content-encoding:' "headers.$worker.txt"; then
      echo "$origin$manifest.br unexpectedly carried Content-Encoding" >&2
      exit 1
    fi
    if grep -qi '^vary:.*accept-encoding' "headers.$worker.txt"; then
      echo "$origin$manifest.br unexpectedly carried Vary: Accept-Encoding (ran the Worker)" >&2
      exit 1
    fi
    grep -qi "^content-length: $(stat -c%s "$folder$manifest.br")"$'\r'"\?$" "headers.$worker.txt"
    # Does this Worker have its feedback database? Without the FEEDBACK_DB binding it answers 503 and the page keeps
    # every bug report offline (#1187). With it, an empty report is refused (400), or rate-limited (429) if this runner
    # sent too many; neither writes anything.
    local attempt
    for attempt in 1 2 3 4 5; do
      status=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' "${curl_auth[@]}" -H 'Content-Type: application/json' --data '{}' "$origin/api/feedback" || true)
      if [[ "$status" == 400 || "$status" == 429 ]] || (( attempt == 5 )); then break; fi
      sleep 3
    done
    echo "$origin/api/feedback ${status:-000} (an empty report; want 400 or 429)"
    [[ "$status" == 400 || "$status" == 429 ]]
  else
    # Verify owner-only blog editor fails closed without Cloudflare Access (401/403 from Worker, or 302 from Access).
    status=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' "$origin/blog/api/posts" || true)
    echo "$origin/blog/api/posts ${status:-000} (unauthenticated; want 302, 401 or 403)"
    [[ "$status" == 302 || "$status" == 401 || "$status" == 403 ]]
    # And live: the landing's code, its stylesheets and its city's files answer as the page asks for them (#2288).
    if grep -q 'data-view=' "$folder/index.html"; then
      node landing-check.ts "$origin" "$folder"
    fi
    # An empty store answers 503 above; one that lost its published posts still answers, so look for one. After the
    # landing's check, which waits for the version just deployed. Into a file: `curl | grep -q` fails on a long answer.
    local attempt listed=
    for attempt in 1 2 3 4 5; do
      if curl -sS --max-time 30 -o "notes.$worker.json" "$origin/blog/notes.json" && grep -q '"url"' "notes.$worker.json"; then listed=1; break; fi
      sleep 3
    done
    rm -f "notes.$worker.json"
    if [[ -z "$listed" ]]; then
      echo "- $origin/blog/ lists no published post." >> "$GITHUB_STEP_SUMMARY"
      exit 1
    fi
  fi
  echo "- $worker ($origin) deployed and passed the live check at $GITHUB_SHA." >> "$GITHUB_STEP_SUMMARY"
)

case "$target" in
  dev)
    echo "Deploying dev world Worker (voxelwright-dev at https://dev.voxels.world); rolls back if its live check fails." >> "$GITHUB_STEP_SUMMARY"
    # Pending feedback-database migrations first: the new Worker may read what they add (migrate.ts).
    node migrate.ts dev
    publish voxelwright-dev world-dev https://dev.voxels.world dist-world-dev 2>&1 | sed -u 's/^/[voxelwright-dev] /'
    ;;
  site)
    echo "Deploying zahynailo.dev only (zahynailo Worker + static site/blog); rolls back if its live check fails." >> "$GITHUB_STEP_SUMMARY"
    publish zahynailo "" https://zahynailo.dev dist 2>&1 | sed -u 's/^/[zahynailo] /'
    ;;
  production|prod)
    # The two Workers are independent, so they deploy and are checked side by side, each with its own scratch files and its
    # own rollback. Each is waited on by itself: one failing never hides the other's outcome, and the step fails if either did.
    echo "Both Workers build one at a time, then are checked side by side; each rolls itself back if its own live check fails." >> "$GITHUB_STEP_SUMMARY"
    node migrate.ts production
    publish voxelwright world https://voxels.world dist-world 2>&1 | sed -u 's/^/[voxelwright] /' & world=$!
    publish zahynailo "" https://zahynailo.dev dist 2>&1 | sed -u 's/^/[zahynailo] /' & site=$!
    rc=0
    wait "$world" || rc=1
    wait "$site" || rc=1
    exit $rc
    ;;
  *)
    echo "Unknown deploy target '$target' (expected 'dev', 'site', or 'production')." >&2
    exit 2
    ;;
esac
