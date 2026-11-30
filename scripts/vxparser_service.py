"""Headless VxParser startup with DebridUI's loopback management bridge."""
import importlib.util
import os
import sys
from pathlib import Path
from vxparser_shutdown import stop_processes

# Locate the package without importing its __init__.py. This lets us sanitize
# common.py before any upstream package module is executed.
_vxparser_spec = importlib.util.find_spec("vxparser")
if not _vxparser_spec or not _vxparser_spec.submodule_search_locations:
    raise RuntimeError("VXParser package could not be located")
package_dir = str(Path(next(iter(_vxparser_spec.submodule_search_locations))).resolve())
sys.path.insert(0, package_dir)

# Redirect VXParser's package-local SQLite/cache/list files before importing common.py.
from vxparser_storage import configure_from_environment
_data_dir = configure_from_environment(package_dir)
if _data_dir:
    print(f"[vxparser] Using configured data directory: {_data_dir}", flush=True)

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

# Remove upstream hard-coded account defaults from the installed source before
# common.check() can insert them into its SQLite settings database.
from vxparser_sanitize import sanitize_embedded_credentials
_common_file = Path(package_dir) / "utils" / "common.py"
sanitize_embedded_credentials(_common_file)

# Guard the upstream catalog parser against transient Vavoo error payloads.
from vxparser_compat import patch_vavoo_auth, patch_vavoo_catalog, patch_vavoo_legacy_feed
_vavoo_file = Path(package_dir) / "utils" / "vavoo.py"
patch_vavoo_auth(_vavoo_file)
patch_vavoo_catalog(_vavoo_file)
patch_vavoo_legacy_feed(_vavoo_file)
print("[vxparser] Applied current Vavoo watched-signature compatibility patch", flush=True)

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

# VXParser's Vavoo client uses requests.Session.request directly, bypassing
# the module-level get/post wrappers above. Bound those requests as well.
_original_session_request = requests.sessions.Session.request
def _session_request_with_timeout(self, method, url, **kwargs):
    kwargs.setdefault("timeout", (5, 30))
    target = str(url)
    from urllib.parse import urlsplit
    host = urlsplit(target).hostname or "unknown"
    is_vavoo_request = any(domain in host for domain in ("vavoo.to", "kool.to", "dezor.net", "oha.to", "rokkr.net"))
    started = _request_time.monotonic()
    try:
        response = _original_session_request(self, method, url, **kwargs)
    except Exception as exc:
        if is_vavoo_request:
            elapsed = _request_time.monotonic() - started
            print(f"[STREAM] session request failed host={host} path={urlsplit(target).path} method={method} elapsed={elapsed:.1f}s error={type(exc).__name__}: {exc}", flush=True)
        raise
    if is_vavoo_request:
        elapsed = _request_time.monotonic() - started
        print(f"[STREAM] session response host={host} path={urlsplit(target).path} method={method} status={response.status_code} elapsed={elapsed:.1f}s", flush=True)
    return response
requests.sessions.Session.request = _session_request_with_timeout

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

import uvicorn
port = int(common.get_setting("server_port"))
print(f"[vxparser] Starting FastAPI bridge on 127.0.0.1:{port}", flush=True)
try:
    uvicorn.run("vxparser_bridge:app", host="127.0.0.1", port=port, log_level="info", reload=False)
finally:
    # VXParser owns child processes in services.proc and utils.xstream.jobs.
    # Clean both registries; the old local "background" name was undefined.
    _cleanup_errors = stop_processes(
        [*services.proc.values(), *services.jobs]
    )
    if _cleanup_errors:
        for _error in _cleanup_errors:
            print(f"[vxparser] Child-process cleanup warning: {_error}", flush=True)
    else:
        print("[vxparser] Background refresh processes stopped", flush=True)
