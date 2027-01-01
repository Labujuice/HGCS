#!/usr/bin/env bash
# PWA offline test: load once (SW installs + runtime cache), kill server,
# load again with same profile -> app shell must render from cache.
set -u
cd "$(dirname "$0")/.."
# Chrome/Chromium resolution: $CHROME wins; otherwise probe PATH.
if [ -z "${CHROME:-}" ]; then
  for _c in google-chrome google-chrome-stable chromium chromium-browser chrome-headless-shell; do
    if command -v "$_c" >/dev/null 2>&1; then CHROME="$(command -v "$_c")"; break; fi
  done
fi
if [ -z "${CHROME:-}" ] || [ ! -x "$CHROME" ]; then
  echo "FAIL: no Chrome/Chromium found; set CHROME=/path/to/chrome (see scripts/README.md)" >&2; exit 1
fi
PROFILE=$(mktemp -d)
(cd web-ui && npm run build >/tmp/hgcs-build.log 2>&1) || { echo "FAIL build"; exit 1; }
pkill -f "http.server 18082" 2>/dev/null || true
(cd web-ui/dist && python3 -m http.server 18082 >/tmp/hgcs-http.log 2>&1 & echo $! > /tmp/hgcs-http.pid)
sleep 1
"$CHROME" --no-sandbox --disable-gpu --user-data-dir="$PROFILE" --virtual-time-budget=15000 \
  --dump-dom "http://127.0.0.1:18082/?mock=1&view=fly" > /tmp/hgcs-pwa-online.html 2>/dev/null
# second load so SW controls + runtime-caches hashed assets
"$CHROME" --no-sandbox --disable-gpu --user-data-dir="$PROFILE" --virtual-time-budget=15000 \
  --dump-dom "http://127.0.0.1:18082/?mock=1&view=fly" > /tmp/hgcs-pwa-online2.html 2>/dev/null
kill "$(cat /tmp/hgcs-http.pid)" 2>/dev/null; sleep 1
"$CHROME" --no-sandbox --disable-gpu --user-data-dir="$PROFILE" --virtual-time-budget=15000 \
  --screenshot=docs/reports/view-pwa-offline.png --window-size=1440,900 \
  "http://127.0.0.1:18082/?mock=1&view=fly" 2>/dev/null
"$CHROME" --no-sandbox --disable-gpu --user-data-dir="$PROFILE" --virtual-time-budget=15000 \
  --dump-dom "http://127.0.0.1:18082/?mock=1&view=fly" > /tmp/hgcs-pwa-offline.html 2>/dev/null
if grep -q "HTML GROUND CONTROL" /tmp/hgcs-pwa-offline.html && grep -q "#1 PX4" /tmp/hgcs-pwa-offline.html; then
  echo "PASS pwa offline launch (app shell + mock vehicle from cache, server down)"
else
  echo "FAIL pwa offline launch"; grep -o "<title>[^<]*" /tmp/hgcs-pwa-offline.html | head -1; exit 1
fi
