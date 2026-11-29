"""Headless VxParser startup with DebridUI's loopback management bridge."""
import os
import sys
from pathlib import Path
from multiprocessing import Process

import vxparser

package_dir = os.path.dirname(os.path.abspath(vxparser.__file__))
sys.path.insert(0, package_dir)

# Upstream imports utils.xstream before defining UvicornServer. xstream imports
# services, and services imports UvicornServer from this still-partial api
# module. Publish the class before that import; api.py's original definition
# later replaces it with the same implementation.
api_file = Path(package_dir) / "api.py"
api_source = api_file.read_text(encoding="utf-8")
marker = "import utils.xstream as xstream"
sentinel = "# DEBRIDUI_EARLY_UVICORN_SERVER"
if sentinel not in api_source:
    if marker not in api_source:
        raise RuntimeError("Unsupported VxParser api.py: import-cycle patch marker not found")
    bootstrap = '''# DEBRIDUI_EARLY_UVICORN_SERVER
class UvicornServer(__import__("multiprocessing").Process):
    def __init__(self, config):
        super().__init__()
        self.config = config

    def stop(self):
        self.terminate()

    def run(self, *args, **kwargs):
        from uvicorn import Server
        Server(config=self.config).run()

'''
    api_file.write_text(api_source.replace(marker, bootstrap + marker, 1), encoding="utf-8")
    print("[vxparser] Applied early UvicornServer import-cycle compatibility patch", flush=True)

import utils.common as common

common.check()
common.set_setting("init", "1")
common.set_setting("lang", "1")
common.set_setting("server_host", "127.0.0.1")
common.set_setting("server_port", str(int(os.getenv("VX_PARSER_PORT", "8080"))))
# Vavoo's live HLS URLs are stored in channel.hls. The upstream Xtream
# endpoint defaults to the TS mode, which instead queries channel.url (empty
# for these channels) and returns 404. Force HLS mode for Vavoo live playback.
common.set_setting("xtream_codec", "h")
# The test service runs Vavoo channel DB fill and playlist generation as one
# sequential refresh pipeline. Do not start the upstream M3U8 loop in parallel:
# both paths write the same SQLite channel database.
common.set_setting("m3u8_service", "0")
# EPG uses its separate database and can continue on its normal interval.
common.set_setting("epg_service", "1")
common.set_setting("vod_service", "0")
common.set_setting("server_service", "0")
common.set_setting("serienstream_username", "")
common.set_setting("serienstream_password", "")

# Upstream EPG downloads use requests.get without a timeout. One stalled
# provider request can otherwise block the entire EPG refresh indefinitely.
# Apply a bounded default to requests.get while preserving explicit timeouts.
import requests
import time as _request_time
_original_requests_get = requests.get
def _requests_get_with_timeout(*args, **kwargs):
    kwargs.setdefault("timeout", (5, 30))
    url = str(args[0]) if args else str(kwargs.get("url", ""))
    is_epg_provider = "live.tvspielfilm.de" in url
    started = _request_time.monotonic()
    if is_epg_provider:
        print(f"[EPG] HTTP start pid={os.getpid()} url={url}", flush=True)
    try:
        response = _original_requests_get(*args, **kwargs)
    except Exception as exc:
        if is_epg_provider:
            elapsed = _request_time.monotonic() - started
            print(f"[EPG] HTTP failed pid={os.getpid()} elapsed={elapsed:.1f}s error={type(exc).__name__}: {exc}", flush=True)
        raise
    if is_epg_provider:
        elapsed = _request_time.monotonic() - started
        print(f"[EPG] HTTP done pid={os.getpid()} status={response.status_code} elapsed={elapsed:.1f}s", flush=True)
    return response
requests.get = _requests_get_with_timeout

# The upstream playlist builder derives its public host from the container NIC.
# Force loopback: DebridUI rewrites these URLs to its signed public proxy routes.
import utils.video as video
video.server_ip = "127.0.0.1"
video.port = int(common.get_setting("server_port"))

# Import the upstream API module first. Its import order loads xstream, then
# services, and establishes services.jobs before xstream reads it. Importing
# services directly triggers an upstream circular-import failure.
import api
import services

# Keep only EPG's independent background service. Channel DB fill and M3U8
# generation are sequenced by the management bridge to avoid SQLite writers
# racing against each other.
background = [
    Process(target=services.loop_epg, name="vxparser-epg-refresh"),
]
for process in background:
    process.start()
    print(f"[vxparser] Started {process.name} (pid={process.pid})", flush=True)

import uvicorn
port = int(common.get_setting("server_port"))
print(f"[vxparser] Starting FastAPI bridge on 127.0.0.1:{port}", flush=True)
try:
    uvicorn.run("vxparser_bridge:app", host="127.0.0.1", port=port, log_level="info", reload=False)
finally:
    for process in background:
        if process.is_alive():
            process.terminate()
        process.join(timeout=5)
        if process.is_alive():
            process.kill()
            process.join(timeout=2)
    print("[vxparser] Background refresh processes stopped", flush=True)
