"""Same-container entrypoint for the upstream VXParser project on Render.

The free Render filesystem is ephemeral. VXParser's SQLite databases and
generated files therefore live under /tmp and are rebuilt after a restart.
"""
import hmac
import multiprocessing
import os
import pathlib
import sys

SOURCE_ROOT = pathlib.Path(os.environ.get("VX_SOURCE_ROOT", "/opt/vxparser/vxparser"))
PACKAGE_DATA = SOURCE_ROOT / "data"
DATA_DIR = pathlib.Path(os.environ.get("VX_DATA_DIR", "/tmp/debridui-vxparser-data"))
DATA_DIR.mkdir(parents=True, exist_ok=True)

if not SOURCE_ROOT.is_dir():
    raise RuntimeError(f"VXParser source directory not found: {SOURCE_ROOT}")

# The free Render filesystem is ephemeral, but data survives for the lifetime
# of this running instance. Recreate only the package's data link on startup.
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

# These credentials are only used over loopback between Next.js and VXParser.
XTREAM_USER = os.environ.get("VXPARSER_INTERNAL_USERNAME", "debridui")
XTREAM_PASSWORD = os.environ.get("VXPARSER_INTERNAL_PASSWORD", "pass")
if not XTREAM_USER or not XTREAM_PASSWORD:
    raise RuntimeError("VXPARSER_INTERNAL_USERNAME and VXPARSER_INTERNAL_PASSWORD must be set.")

import utils.common as common  # noqa: E402
common.check()

import api  # noqa: E402
import services  # noqa: E402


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
        return JSONResponse(status_code=401, content={"detail": "Invalid Xtream credentials"})
    return await call_next(request)


def start_background_refreshers():
    for name, target in (("vavoo-refresh", services.loop_m3u8), ("epg-refresh", services.loop_epg)):
        process = multiprocessing.Process(name=name, target=target)
        process.start()


if __name__ == "__main__":
    import uvicorn

    start_background_refreshers()
    port = int(os.environ.get("VX_INTERNAL_PORT", "8080"))
    uvicorn.run(api.app, host="127.0.0.1", port=port, log_level="info")
