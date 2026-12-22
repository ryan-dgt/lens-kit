#!/bin/sh
# Pull the AI report (Markdown) from Lens.
#   ./report.sh                         last 7 days, Mobile, local dev server (key from .dev.vars)
#   ./report.sh 2026-11-18 2026-11-24   a date range (days in the brand's time zone)
#   DEV=Desktop PAGES=15 VISITS=20 FORMAT=json ./report.sh 2026-11-18 2026-11-24
#   LENS_URL=https://lens.yourstore.com LENS_KEY=... ./report.sh   the deployed Worker
# Keep the key out of your shell history: put LENS_URL and LENS_KEY in a .env file beside this
# script (git-ignored) and it is read from there.
cd "$(dirname "$0")" || exit 1
if [ -z "$LENS_KEY" ] && [ -f .env ]; then
  LENS_URL=$(sed -n 's/^LENS_URL=//p' .env)
  LENS_KEY=$(sed -n 's/^LENS_KEY=//p' .env)
fi
URL="${LENS_URL:-http://localhost:8806}"
KEY="${LENS_KEY:-$(sed -n 's/^VIEW_KEY=//p' .dev.vars 2>/dev/null)}"
Q="dev=${DEV:-Mobile}&pages=${PAGES:-10}&sessions=${VISITS:-12}&format=${FORMAT:-md}"
[ -n "$1" ] && Q="$Q&from=$1"
[ -n "$2" ] && Q="$Q&to=$2"
[ -n "$MIN_VIEWS" ] && Q="$Q&min_views=$MIN_VIEWS"
exec curl -sS -H "Authorization: Bearer $KEY" "$URL/api/report?$Q"
