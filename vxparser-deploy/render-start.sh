#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PYTHON="$ROOT/vxparser-deploy/.venv/bin/python"
export VX_SOURCE_ROOT="$ROOT/vxparser-deploy/vendor/vxparser/vxparser"
export VX_DATA_DIR="${VX_DATA_DIR:-/tmp/debridui-vxparser-data}"
export VX_INTERNAL_PORT=8080
export VXPARSER_INTERNAL_USERNAME="${VXPARSER_INTERNAL_USERNAME:-debridui}"
export VXPARSER_INTERNAL_PASSWORD="${VXPARSER_INTERNAL_PASSWORD:-pass}"

if [ ! -x "$PYTHON" ]; then
  echo "VXParser Python environment missing. Rebuild the Render service." >&2
  exit 1
fi

"$PYTHON" "$ROOT/vxparser-deploy/launcher.py" &
VX_PID=$!
HOSTNAME=0.0.0.0 PORT="${PORT:-10000}" node "$ROOT/.next/standalone/server.js" &
APP_PID=$!

cleanup() {
  kill "$VX_PID" "$APP_PID" 2>/dev/null || true
  wait "$VX_PID" "$APP_PID" 2>/dev/null || true
}
trap cleanup TERM INT EXIT

set +e
wait -n "$VX_PID" "$APP_PID"
STATUS=$?
set -e
exit "$STATUS"
