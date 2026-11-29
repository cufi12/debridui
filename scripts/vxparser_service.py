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

# Vavoo's live resolver uses requests.post without timeouts. Bound those calls
# too, and log only destination hosts/status (never signed URLs or headers).
_original_requests_post = requests.post
def _requests_post_with_timeout(*args, **kwargs):
    kwargs.setdefault("timeout", (5, 30))
    url = str(args[0]) if args else str(kwargs.get("url", ""))
    is_stream_resolver = "dezor.net" in url or "kool.to" in url
    started = _request_time.monotonic()
    try:
        response = _original_requests_post(*args, **kwargs)
    except Exception as exc:
        if is_stream_resolver:
            elapsed = _request_time.monotonic() - started
            from urllib.parse import urlsplit
            print(f"[STREAM] resolver request failed host={urlsplit(url).hostname} elapsed={elapsed:.1f}s error={type(exc).__name__}: {exc}", flush=True)
        raise
    if is_stream_resolver:
        elapsed = _request_time.monotonic() - started
        from urllib.parse import urlsplit
        print(f"[STREAM] resolver response host={urlsplit(url).hostname} status={response.status_code} elapsed={elapsed:.1f}s", flush=True)
    return response
requests.post = _requests_post_with_timeout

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
import utils.vavoo as vavoo
from urllib.parse import urlsplit

# Log the status of Xtream playlist/live requests without recording credentials
# or full upstream URLs.
@api.app.middleware("http")
async def _debridui_stream_request_log(request, call_next):
    path = request.url.path
    if path == "/get.php" or path.startswith("/live/"):
        response = await call_next(request)
        if path.startswith("/live/"):
            parts = path.strip("/").split("/")
            stream_id = parts[-1].rsplit(".", 1)[0] if parts else "unknown"
            location = response.headers.get("location", "")
            target_host = urlsplit(location).hostname if location else None
            print(f"[STREAM] live response id={stream_id} status={response.status_code} target_host={target_host or 'none'}", flush=True)
        else:
            print(f"[STREAM] playlist response status={response.status_code}", flush=True)
        return response
    return await call_next(request)

# Run a small, read-only startup smoke test against the first two stored HLS
# channels. This exercises the same Vavoo resolver used by /live without
# exposing the resulting signed playback URLs.
def _diagnose_live_sources():
    import sqlite3
    try:
        connection = sqlite3.connect(common.db1, timeout=5)
        connection.row_factory = sqlite3.Row
        rows = connection.execute(
            "SELECT id, hls FROM channel WHERE hls IS NOT NULL AND hls != '' ORDER BY id LIMIT 2"
        ).fetchall()
        connection.close()
        print(f"[STREAM] startup check found {len(rows)} HLS channel(s)", flush=True)
        for row in rows:
            try:
                link = vavoo.resolve_link(row["hls"])
                host = urlsplit(link).hostname if link else None
                scheme = urlsplit(link).scheme if link else None
                print(f"[STREAM] startup check id={row['id']} resolved={bool(link)} scheme={scheme or 'none'} host={host or 'none'}", flush=True)
            except Exception as exc:
                print(f"[STREAM] startup check id={row['id']} failed error={type(exc).__name__}: {exc}", flush=True)
    except Exception as exc:
        print(f"[STREAM] startup check unavailable error={type(exc).__name__}: {exc}", flush=True)

stream_diagnostic = Process(target=_diagnose_live_sources, name="vxparser-stream-diagnostic")
stream_diagnostic.start()
print(f"[vxparser] Started stream diagnostic (pid={stream_diagnostic.pid})", flush=True)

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
