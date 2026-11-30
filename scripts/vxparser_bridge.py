"""Small loopback management extension for upstream VxParser."""
from fastapi import Body, HTTPException
from api import app
import utils.common as common
import asyncio
import os
import services
import threading
import time
import sqlite3
from urllib.parse import urlsplit
import api

PROTECTED_SETTINGS = {"init", "VERSION", "server_host", "server_port"}

_refresh_lock = threading.Lock()
_refresh_runs = {}
_refresh_tasks = {}
_LIVE_TRANSPORT_READY = False


def _set_refresh_result(run_id, status, error=None):
    _refresh_runs[run_id] = {"status": status, "error": error}
    while len(_refresh_runs) > 50:
        _refresh_runs.pop(next(iter(_refresh_runs)))


async def _wait_for_process(process, label, deadline):
    """Wait within the shared refresh budget, then stop an overdue child process."""
    await asyncio.to_thread(process.join, max(0, deadline - time.monotonic()))
    if process.is_alive():
        process.terminate()
        await asyncio.to_thread(process.join, 10)
        if process.is_alive():
            process.kill()
            await asyncio.to_thread(process.join, 5)
        raise TimeoutError(f"VxParser {label} exceeded the 20-minute total refresh limit")
    if process.exitcode != 0:
        raise RuntimeError(f"VxParser {label} exited with code {process.exitcode}")


async def _run_refresh_pipeline(run_id):
    """Run channel DB fill, then playlist generation, never concurrently."""
    global _LIVE_TRANSPORT_READY
    try:
        # Process creation stays on the FastAPI event-loop thread; only joins
        # run in a helper thread, avoiding multiprocessing fork-from-thread hazards.
        deadline = time.monotonic() + 20 * 60
        services.handler("db_start")
        db_process = services.proc.get("db_p")
        if db_process is None:
            raise RuntimeError("VxParser did not create the database refresh process")
        await _wait_for_process(db_process, "database refresh", deadline)

        # DebridUI's stream proxy and player consume HLS playlists. Never
        # advertise VXParser's legacy signed TS URLs as .m3u8 streams: that
        # produces a populated-looking playlist whose entries cannot play.
        connection = sqlite3.connect(common.db1, timeout=5)
        try:
            hls_count = connection.execute("SELECT COUNT(*) FROM channel WHERE hls IS NOT NULL AND hls != ''").fetchone()[0]
            ts_count = connection.execute("SELECT COUNT(*) FROM channel WHERE url IS NOT NULL AND url != ''").fetchone()[0]
        finally:
            connection.close()

        # Prefer native HLS; otherwise use the independently populated legacy URL feed.
        if hls_count:
            transport = "h"
            print(f"[vxparser] HLS catalog available with {hls_count} live channels", flush=True)
        elif ts_count:
            transport = "t"
            print(f"[vxparser] HLS catalog empty; using legacy live URL feed with {ts_count} candidates", flush=True)
        else:
            raise RuntimeError("Vavoo hat weder HLS- noch Legacy-Live-URLs geliefert.")
        common.set_setting("xtream_codec", transport)

        # sky_m3u8 reads and updates the same channel SQLite database as
        # sky_dbfill, so it must only start after the DB fill has completed.
        services.handler("m3u8_start")
        playlist_process = services.proc.get("m3u8_p")
        if playlist_process is None:
            raise RuntimeError("VxParser did not create the playlist process")
        await _wait_for_process(playlist_process, "playlist generation", deadline)

        # Test the actual Vavoo resolver after the channel database and M3U
        # have been populated. Log only channel IDs and destination hostnames.
        await _diagnose_live_sources()

        await asyncio.to_thread(_diagnose_live_api)
        _LIVE_TRANSPORT_READY = True

        _set_refresh_result(run_id, "succeeded")
        print("[vxparser] Sequential DB + M3U8 refresh completed", flush=True)
    except asyncio.CancelledError:
        _set_refresh_result(run_id, "failed", "Refresh worker was cancelled")
        raise
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"
        _set_refresh_result(run_id, "failed", error)
        print(f"[vxparser] Sequential refresh failed: {error}", flush=True)
    finally:
        _refresh_lock.release()


async def _diagnose_live_sources():
    verified_segments = 0
    try:
        connection = sqlite3.connect(common.db1, timeout=5)
        connection.row_factory = sqlite3.Row
        transport = str(common.get_setting("xtream_codec"))
        column = "url" if transport == "t" else "hls"
        rows = connection.execute(
            f"SELECT id FROM channel WHERE {column} IS NOT NULL AND {column} != '' ORDER BY id LIMIT 3"
        ).fetchall()
        connection.close()
        print(f"[STREAM] post-refresh check found {len(rows)} stream(s) source={'legacy_url' if transport == 't' else 'hls'}", flush=True)
        for row in rows:
            try:
                # Invoke the actual FastAPI live endpoint function on the
                # server thread so its SQLite connection remains thread-safe.
                link = await api.live("debridui", "pass", str(row["id"]), "m3u8")
                host = urlsplit(link).hostname if link else None
                scheme = urlsplit(link).scheme if link else None
                print(
                    f"[STREAM] live endpoint id={row['id']} resolved={bool(link)} "
                    f"scheme={scheme or 'none'} host={host or 'none'} "
                    f"has_user_agent_directive={bool(link and '|User-Agent=' in link)}",
                    flush=True,
                )
                import requests
                def _request_local_live():
                    with requests.get(
                        f"http://127.0.0.1:8080/live/debridui/pass/{int(row['id'])}.m3u8",
                        allow_redirects=False,
                        stream=True,
                        timeout=(5, 20),
                    ) as local_live:
                        local_location = local_live.headers.get("location", "")
                        local_host = urlsplit(local_location).hostname if local_location else None
                        return local_live.status_code, local_host, "|User-Agent=" in local_location
                try:
                    local_status, local_host, has_user_agent_directive = await asyncio.to_thread(_request_local_live)
                    print(
                        f"[STREAM] local live route id={row['id']} status={local_status} "
                        f"target_host={local_host or 'none'} "
                        f"has_user_agent_directive={has_user_agent_directive}",
                        flush=True,
                    )
                except Exception as local_error:
                    print(
                        f"[STREAM] local live route id={row['id']} failed "
                        f"error={type(local_error).__name__}: {local_error}",
                        flush=True,
                    )
                if link and scheme in ("http", "https"):
                    # Probe only the first kilobyte of the resolved HLS source.
                    # This verifies upstream delivery without logging signed URLs
                    # or downloading an entire live stream.
                    import requests
                    probe_url = link.split("|", 1)[0]
                    try:
                        with requests.get(
                            probe_url,
                            headers={"Range": "bytes=0-1023", "User-Agent": "Mozilla/5.0"},
                            stream=True,
                            timeout=(5, 15),
                        ) as response:
                            probe_chunk = next(response.iter_content(chunk_size=1024), b"")
                            probe_host = urlsplit(response.url).hostname or "unknown"
                            is_hls = probe_chunk.lstrip().startswith(b"#EXTM3U")
                            is_ts = response.status_code in (200, 206) and len(probe_chunk) > 0 and (
                                response.headers.get("content-type", "").lower().startswith("video/") or
                                any(probe_chunk[offset] == 0x47 for offset in (0, 188, 376) if offset < len(probe_chunk))
                            )
                            print(
                                f"[STREAM] source probe id={row['id']} status={response.status_code} "
                                f"host={probe_host} content_type={response.headers.get('content-type', 'unknown')} "
                                f"bytes={len(probe_chunk)} hls={is_hls} ts={is_ts}",
                                flush=True,
                            )
                            if is_hls:
                                manifest = probe_chunk.decode("utf-8", "replace")
                                from urllib.parse import urljoin
                                segment_ref = next(
                                    (line.strip() for line in manifest.splitlines()
                                     if line.strip() and not line.lstrip().startswith("#")),
                                    None,
                                )
                                if segment_ref:
                                    segment_url = urljoin(response.url, segment_ref)
                                    with requests.get(
                                        segment_url,
                                        headers={"Range": "bytes=0-1023", "User-Agent": "Mozilla/5.0"},
                                        stream=True,
                                        timeout=(5, 15),
                                    ) as segment:
                                        segment_chunk = next(segment.iter_content(chunk_size=1024), b"")
                                        print(
                                            f"[STREAM] segment probe id={row['id']} status={segment.status_code} "
                                            f"host={urlsplit(segment.url).hostname or 'unknown'} "
                                            f"content_type={segment.headers.get('content-type', 'unknown')} "
                                            f"bytes={len(segment_chunk)}",
                                            flush=True,
                                        )
                                        if segment.status_code in (200, 206) and len(segment_chunk) > 0 and not segment_chunk.lstrip().startswith(b"#EXTM3U"):
                                            verified_segments += 1
                                else:
                                    print(f"[STREAM] segment probe id={row['id']} no media URI in manifest", flush=True)
                    except Exception as probe_error:
                        print(
                            f"[STREAM] source probe id={row['id']} failed "
                            f"error={type(probe_error).__name__}: {probe_error}",
                            flush=True,
                        )
            except Exception as exc:
                print(f"[STREAM] live endpoint id={row['id']} failed error={type(exc).__name__}: {exc}", flush=True)
        if verified_segments == 0:
            raise RuntimeError("Kein geprüfter Vavoo-HLS-Medienabschnitt war abrufbar.")
        print(f"[STREAM] verified playable HLS segments={verified_segments}", flush=True)
    except Exception as exc:
        print(f"[STREAM] post-refresh check unavailable error={type(exc).__name__}: {exc}", flush=True)
        raise


def _diagnose_live_api():
    """Verify the compact Xtream live-stream API used by DebridUI."""
    import requests
    base = "http://127.0.0.1:8080/player_api.php?username=debridui&password=pass&action="
    try:
        streams_response = requests.get(base + "get_live_streams", timeout=(5, 20))
        categories_response = requests.get(base + "get_live_categories", timeout=(5, 20))
        streams = streams_response.json() if streams_response.ok else []
        categories = categories_response.json() if categories_response.ok else []
        stream_count = len(streams) if isinstance(streams, list) else 0
        category_count = len(categories) if isinstance(categories, list) else 0
        print(
            f"[STREAM] live API probe streams_status={streams_response.status_code} "
            f"categories_status={categories_response.status_code} "
            f"live_channels={stream_count} categories={category_count}",
            flush=True,
        )
        if streams_response.status_code != 200 or stream_count == 0:
            print("[STREAM] live API probe returned no playable channels", flush=True)
    except Exception as exc:
        print(f"[STREAM] live API probe failed error={type(exc).__name__}: {exc}", flush=True)



@app.on_event("startup")
async def _restore_empty_channel_catalog():
    # Render's free web service has an ephemeral filesystem. After a restart
    # the upstream SQLite channel catalog may be empty, so rebuild it once.
    try:
        connection = sqlite3.connect(common.db1, timeout=5)
        hls_count = connection.execute(
            "SELECT COUNT(*) FROM channel WHERE hls IS NOT NULL AND hls != ''"
        ).fetchone()[0]
        ts_count = connection.execute(
            "SELECT COUNT(*) FROM channel WHERE url IS NOT NULL AND url != ''"
        ).fetchone()[0]
        connection.close()
    except Exception as exc:
        print(f"[vxparser] Could not inspect live channel catalog: {type(exc).__name__}: {exc}", flush=True)
        return
    if hls_count or ts_count:
        global _LIVE_TRANSPORT_READY
        _LIVE_TRANSPORT_READY = True
        transport = "HLS" if hls_count else "legacy TS"
        count = hls_count if hls_count else ts_count
        print(f"[vxparser] Live channel catalog already contains {count} {transport} channels", flush=True)
        return
    if not _refresh_lock.acquire(blocking=False):
        print("[vxparser] Initial channel catalog refresh skipped: another refresh is active", flush=True)
        return
    run_id = -1
    _set_refresh_result(run_id, "running")
    task = asyncio.create_task(_run_refresh_pipeline(run_id), name="vxparser-initial-channel-refresh")
    _refresh_tasks[run_id] = task
    task.add_done_callback(lambda _task: _refresh_tasks.pop(run_id, None))
    print("[vxparser] Empty live catalog detected; initial channel refresh started", flush=True)



async def _run_epg_refresh():
    """Run XMLTV refresh in the background without holding up FastAPI startup."""
    try:
        if str(common.get_setting("epg_service")) != "1":
            print("[EPG] EPG service disabled; startup refresh skipped", flush=True)
            return
        common.set_setting("epg_provider", "m")
        print("[EPG] Background XMLTV refresh started provider=magenta", flush=True)
        existing = services.proc.get("epg_p")
        if existing is not None and existing.is_alive():
            print("[EPG] Existing EPG worker is already running", flush=True)
            return
        services.handler("epg_start")
        process = services.proc.get("epg_p")
        if process is None:
            raise RuntimeError("VXParser did not create the EPG worker")
        await asyncio.to_thread(process.join, 15 * 60)
        if process.is_alive():
            process.terminate()
            await asyncio.to_thread(process.join, 10)
            if process.is_alive():
                process.kill()
                await asyncio.to_thread(process.join, 5)
            raise TimeoutError("XMLTV refresh exceeded 15 minutes")
        if process.exitcode != 0:
            raise RuntimeError(f"XMLTV worker exited with code {process.exitcode}")
        xmltv_path = os.path.join(common.cp, "xmltv.xml")
        if not os.path.isfile(xmltv_path):
            raise RuntimeError("XMLTV worker finished without creating xmltv.xml")
        import xml.etree.ElementTree as ET
        root = ET.parse(xmltv_path).getroot()
        channel_count = len(root.findall("channel"))
        programme_count = len(root.findall("programme"))
        file_size = os.path.getsize(xmltv_path)
        print(
            f"[EPG] XMLTV refresh complete channels={channel_count} "
            f"programmes={programme_count} bytes={file_size}",
            flush=True,
        )
        if channel_count == 0 or programme_count == 0:
            raise RuntimeError(
                f"XMLTV output is empty or incomplete (channels={channel_count}, programmes={programme_count})"
            )
        common.set_setting("epg", str(int(time.time())))
    except Exception as exc:
        print(f"[EPG] Background XMLTV refresh failed: {type(exc).__name__}: {exc}", flush=True)


@app.on_event("startup")
async def _start_epg_refresh():
    """Schedule EPG work and return immediately so HTTP can start serving."""
    task = asyncio.create_task(_run_epg_refresh(), name="vxparser-background-epg-refresh")
    _refresh_tasks["epg"] = task
    task.add_done_callback(lambda _task: _refresh_tasks.pop("epg", None))
    print("[EPG] Background refresh scheduled; API startup will continue", flush=True)

@app.get("/debridui/health")
async def debridui_health():
    transport = str(common.get_setting("xtream_codec") or "").strip().lower()
    live_transport = "hls" if transport == "h" else "ts" if transport == "t" else None
    return {
        "ok": True,
        "service": "vxparser",
        "liveTransport": live_transport,
        "liveReady": _LIVE_TRANSPORT_READY,
    }


@app.get("/debridui/config")
async def debridui_get_config():
    cur = common.con0.cursor()
    cur.execute('SELECT name, grp, value, info, "default", type, "values" FROM settings ORDER BY grp, name')
    rows = cur.fetchall()
    return {"settings": [{
        "name": row["name"], "group": row["grp"], "value": row["value"],
        "info": row["info"], "default": row["default"], "type": row["type"],
        "values": row["values"],
        "sensitive": any(word in row["name"].lower() for word in ("password", "token", "apikey", "api_key", "secret")),
        "readOnly": row["name"] in PROTECTED_SETTINGS,
    } for row in rows]}


@app.put("/debridui/config")
async def debridui_update_config(payload: dict = Body(...)):
    updates = payload.get("settings")
    if not isinstance(updates, dict) or len(updates) > 200:
        raise HTTPException(status_code=400, detail="Ungültige Einstellungen.")
    cur = common.con0.cursor()
    cur.execute('SELECT name FROM settings')
    allowed = {row["name"] for row in cur.fetchall()} - PROTECTED_SETTINGS
    for name, value in updates.items():
        if name not in allowed or not isinstance(value, (str, int, float, bool)):
            raise HTTPException(status_code=400, detail="Unbekannte oder ungültige Einstellung: " + str(name))
        if len(str(value)) > 4096:
            raise HTTPException(status_code=400, detail="Einstellungswert ist zu lang.")
    for name, value in updates.items():
        common.set_setting(name, str(value))
    return {"success": True, "updated": len(updates)}


@app.get("/debridui/refresh/status")
async def debridui_refresh_status(runId: int):
    result = _refresh_runs.get(runId)
    if result is None:
        return {"success": True, "runId": runId, "status": "idle", "error": None}
    return {"success": True, "runId": runId, **result}


@app.post("/debridui/refresh")
async def debridui_refresh(payload: dict = Body(...)):
    run_id = payload.get("runId")
    if type(run_id) is not int or run_id <= 0:
        raise HTTPException(status_code=400, detail="Eine gültige Refresh-ID ist erforderlich.")
    # A repeated request for the same Neon run must never start a second worker.
    existing = _refresh_runs.get(run_id)
    if existing is not None:
        return {"success": True, "runId": run_id, **existing}
    if not _refresh_lock.acquire(blocking=False):
        raise HTTPException(status_code=409, detail="Ein VXParser-Refresh läuft bereits.")
    db_process = services.proc.get("db_p")
    playlist_process = services.proc.get("m3u8_p")
    if (db_process and db_process.is_alive()) or (playlist_process and playlist_process.is_alive()):
        _refresh_lock.release()
        raise HTTPException(status_code=409, detail="Ein nicht verwalteter VXParser-Prozess läuft bereits.")
    _set_refresh_result(run_id, "running")
    try:
        task = asyncio.create_task(_run_refresh_pipeline(run_id), name=f"vxparser-refresh-{run_id}")
        _refresh_tasks[run_id] = task
        task.add_done_callback(lambda _task: _refresh_tasks.pop(run_id, None))
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"
        _set_refresh_result(run_id, "failed", error)
        _refresh_lock.release()
        print(f"[vxparser] Could not start refresh worker: {error}", flush=True)
        raise HTTPException(status_code=500, detail="Refresh worker could not be started.") from exc
    return {"success": True, "runId": run_id, "status": "started"}
