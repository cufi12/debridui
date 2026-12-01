#!/usr/bin/env bash
set -euo pipefail

command -v python3 >/dev/null 2>&1 || {
  echo "VXParser integration requires python3 in the Render Node environment." >&2
  exit 1
}
command -v git >/dev/null 2>&1 || {
  echo "VXParser integration requires git in the Render build environment." >&2
  exit 1
}

VENDOR_DIR="$(cd "$(dirname "$0")" && pwd)/vendor/vxparser"
mkdir -p "$(dirname "$VENDOR_DIR")"
if [ ! -d "$VENDOR_DIR/.git" ]; then
  git clone --depth 1 --branch main https://github.com/Mastaaa1987/vxparser.git "$VENDOR_DIR"
else
  git -C "$VENDOR_DIR" fetch --depth 1 origin main
  git -C "$VENDOR_DIR" reset --hard FETCH_HEAD
fi

python3 -m venv "$(dirname "$0")/.venv"
"$(dirname "$0")/.venv/bin/python" -m pip install --upgrade pip
"$(dirname "$0")/.venv/bin/python" -m pip install -r "$VENDOR_DIR/vxparser/requirements.txt"
