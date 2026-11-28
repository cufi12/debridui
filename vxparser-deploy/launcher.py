"""Railway entrypoint for the upstream VXParser project.

The upstream project stores its SQLite databases and generated files under
vxparser/data. Railway's persistent volume is mounted at /data and linked
there before importing VXParser modules.
"""
import hmac
import multiprocessing
import os
import pathlib
import sys
from urllib.parse import urlparse

SOURCE_ROOT = pathlib.Path("/opt/vxparser/vxparser")
PACKAGE_DATA = SOURCE_ROOT / "data"
DATA_DIR = pathlib.Path(os.environ.get("VX_DATA_DIR", "/data"))
DATA_DIR.mkdir(parents=True, exist_ok=True)

# Keep SQLite databases, generated M3U and XMLTV files across deployments.
if PACKAGE_DATA.is_symlink() or PACKAGE_DATA.exists():
    if PACKAGE_DATA.is_symlink():
        PACKAGE_DATA.unlink()
    elif PACKAGE_DATA.is_dir():
        import shutil
        shutil.rmtree(PACKAGE_DATA)
    else:
        PACKAGE_DATA.unlink()
PACKAGE_DATA.symlink_to(DATA_DIR, target_is_directory=True)

sys.path.insert(0, str(SOURCE_ROOT))

# Require credentials: upstream VXParser intentionally accepts arbitrary
# Xtream usernames/passwords, which is unsafe on a public internet service.
XTREAM_USER = os.environ.get("VX_XTREAM_USERNAME", "")
XTREAM_PASSWORD = os.environ.get("VX_XTREAM_PASSWORD", "")
if not XTREAM_USER or not XTREAM_PASSWORD:
    raise RuntimeError(
        "Set VX_XTREAM_USERNAME and VX_XTREAM_PASSWORD in the Railway service variables."
    )

import utils.common as common  # noqa: E402
common.check()

import api  # noqa: E402
import services  # noqa: E402
import utils.video as video  # noqa: E402

public_base = os.environ.get("VX_PUBLIC_BASE_URL", "").strip()
if not public_base:
    railway_domain = os.environ.get("RAILWAY_PUBLIC_DOMAIN", "").strip()
    if railway_domain:
        public_base = "https://" + railway_domain
if public_base:
    parsed = urlparse(public_base)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise RuntimeError("VX_PUBLIC_BASE_URL must be a complete http(s) URL.")
    public_base = public_base.rstrip("/")
    public_host = parsed.hostname
    public_port = parsed.port or (443 if parsed.scheme == "https" else 80)

    # Xtream clients use these values to construct /live/<user>/<pass>/... URLs.
    original_server_info = common.server_info

    def railway_server_info():
        info = original_server_info()
        info.update({
            "url": public_host,
            "port": str(public_port),
            "server_protocol": parsed.scheme,
        })
        return info

    common.server_info = railway_server_info
    video.server_ip = public_host
    video.port = public_port

    # The upstream M3U generator hardcodes http://host:port. Rewrite only
    # its own generated service URLs to the public Railway HTTPS origin.
    original_get_m3u8 = video.get_m3u8

    def railway_get_m3u8(username, password, output, playlist_type, output_file):
        result = original_get_m3u8(username, password, output, playlist_type, output_file)
        try:
            path = pathlib.Path(output_file)
            content = path.read_text(encoding="utf-8")
            content = content.replace(
                f"http://{public_host}:{public_port}/",
                public_base + "/",
            )
            path.write_text(content, encoding="utf-8")
        except Exception as exc:
            common.Logger(1, f"Could not rewrite public playlist URLs: {exc}")
        return result

    video.get_m3u8 = railway_get_m3u8

# Enforce the configured Xtream credentials for playlist, EPG, API and stream
# endpoints. The root endpoint remains available for Railway's health check.
@api.app.middleware("http")
async def xtream_auth_middleware(request, call_next):
    path = request.url.path
    if path == "/":
        return await call_next(request)

    supplied_user = request.query_params.get("username")
    supplied_password = request.query_params.get("password")
    parts = path.strip("/").split("/")
    if len(parts) >= 4 and parts[0] in ("live", "movie", "series"):
        supplied_user, supplied_password = parts[1], parts[2]

    valid = (
        supplied_user is not None
        and supplied_password is not None
        and hmac.compare_digest(supplied_user, XTREAM_USER)
        and hmac.compare_digest(supplied_password, XTREAM_PASSWORD)
    )
    if not valid:
        from fastapi.responses import JSONResponse
        return JSONResponse(
            status_code=401,
            content={"detail": "Invalid Xtream credentials"},
            headers={"WWW-Authenticate": "Basic"},
        )
    return await call_next(request)


def start_background_refreshers():
    # VXParser's own loops perform the initial VAVOO channel import and EPG
    # generation because their timestamps start at zero in a fresh volume.
    for name, target in (
        ("vavoo-refresh", services.loop_m3u8),
        ("epg-refresh", services.loop_epg),
    ):
        process = multiprocessing.Process(name=name, target=target, daemon=True)
        process.start()


if __name__ == "__main__":
    import uvicorn

    start_background_refreshers()
    port = int(os.environ.get("PORT", "8000"))
    uvicorn.run(api.app, host="0.0.0.0", port=port, log_level="info")
