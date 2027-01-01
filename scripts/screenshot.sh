#!/usr/bin/env bash
# Build web-ui, serve dist, screenshot a mock view with headless Chromium.
# Usage: scripts/screenshot.sh <out.png> [query]   e.g. scripts/screenshot.sh docs/reports/milestone-10pct.png "mock=2&view=fly"
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:?out png path}"; QUERY="${2:-mock=2&view=fly}"
# Chrome/Chromium resolution: $CHROME wins; otherwise probe PATH.
if [ -z "${CHROME:-}" ]; then
  for _c in google-chrome google-chrome-stable chromium chromium-browser chrome-headless-shell; do
    if command -v "$_c" >/dev/null 2>&1; then CHROME="$(command -v "$_c")"; break; fi
  done
fi
if [ -z "${CHROME:-}" ] || [ ! -x "$CHROME" ]; then
  echo "FAIL: no Chrome/Chromium found; set CHROME=/path/to/chrome (see scripts/README.md)" >&2; exit 1
fi
(cd web-ui && npm run build >/tmp/hgcs-build.log 2>&1) || { tail -30 /tmp/hgcs-build.log; exit 1; }
pkill -f "http.server 18082" 2>/dev/null || true
(cd web-ui/dist && python3 -m http.server 18082 >/tmp/hgcs-http.log 2>&1 & echo $! > /tmp/hgcs-http.pid)
sleep 1
mkdir -p "$(dirname "$OUT")"
"$CHROME" --no-sandbox --disable-gpu --window-size=1440,900 --virtual-time-budget=30000 \
  --screenshot="$OUT" "http://127.0.0.1:18082/?$QUERY" 2>/tmp/hgcs-chrome.log || true
"$CHROME" --no-sandbox --disable-gpu --virtual-time-budget=30000 --dump-dom \
  "http://127.0.0.1:18082/?$QUERY" > /tmp/hgcs-dom.html 2>/dev/null || true
kill "$(cat /tmp/hgcs-http.pid)" 2>/dev/null || true
ls -lh "$OUT"
grep -o 'No vehicle[^<]*' /tmp/hgcs-dom.html | head -1 || true
grep -oE '#[0-9]+ (PX4|ArduPilot)' /tmp/hgcs-dom.html | head -3 || true
grep -ci 'error' /tmp/hgcs-chrome.log || true
