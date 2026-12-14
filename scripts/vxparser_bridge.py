"""Small loopback management extension for upstream VxParser."""
from fastapi import Body, HTTPException
from api import app
import utils.common as common
import asyncio
import services
import threading
import time
import sqlite3
import json
import os
from urllib.parse import urlsplit, parse_qsl
import api
import vxparser_persistence

# Live-TV is withheld until the initial DB fill and playlist generation both finish.
_catalog_ready = False


@app.middleware("http")
async def _require_ready_live_catalog(request, call_next):
    path = request.url.path
    action = request.query_params.get("action", "").lower()
    is_live_stream = path.startswith("/live/")
    is_live_listing = path.endswith("/player_api.php") and action in {
        "get_live_streams", "get_live_categories"
    }
    if (is_live_stream or is_live_listing) and not _catalog_ready:
        from fastapi.responses import JSONResponse
        return JSONResponse(
            status_code=503,
            content={"detail": "Live-TV-Katalog wird noch geladen. Bitte in wenigen Sekunden erneut versuchen."},
            headers={"Retry-After": "10", "Cache-Control": "no-store"},
        )
    return await call_next(request)


# Diagnose exact live-ID failures without recording credentials or source URLs.
@app.middleware("http")
async def _diagnose_live_id_request(request, call_next):
    path = request.url.path
    if not path.startswith("/live/"):
        return await call_next(request)
    parts = path.strip("/").split("/")
    stream_file = parts[-1] if parts else ""
    stream_id = stream_file.rsplit(".", 1)[0]
    row_found = False
    hls_present = False
    try:
        if stream_id.isdigit():
            connection = sqlite3.connect(common.db1, timeout=3)
            try:
                row = connection.execute(
                    "SELECT hls FROM channel WHERE id = ?", (stream_id,)
                ).fetchone()
                row_found = row is not None
                hls_present = bool(row and row[0])
            finally:
                connection.close()
        response = await call_next(request)
        print(
            f"[STREAM-ID-DIAG] id={stream_id} row_found={row_found} "
            f"hls_present={hls_present} response_status={response.status_code}",
            flush=True,
        )
        return response
    except Exception as exc:
        print(
            f"[STREAM-ID-DIAG] id={stream_id} diagnostic_error={type(exc).__name__}",
            flush=True,
        )
        raise


PROTECTED_SETTINGS = {"init", "VERSION", "server_host", "server_port"}

_refresh_lock = threading.Lock()
_refresh_runs = {}
_refresh_tasks = {}


def _set_refresh_result(run_id, status, error=None):
    _refresh_runs[run_id] = {"status": status, "error": error}
    while len(_refresh_runs) > 50:
        _refresh_runs.pop(next(iter(_refresh_runs)))


def _channel_counts_snapshot():
    """Return aggregate DB-fill progress only; never read or log stream URLs."""
    connection = None
    try:
        connection = sqlite3.connect(common.db1, timeout=1)
        total = connection.execute("SELECT COUNT(*) FROM channel").fetchone()[0]
        hls = connection.execute(
            "SELECT COUNT(*) FROM channel WHERE hls IS NOT NULL AND hls != ''"
        ).fetchone()[0]
        legacy = connection.execute(
            "SELECT COUNT(*) FROM channel WHERE url IS NOT NULL AND url != ''"
        ).fetchone()[0]
        return f"rows={total} hls={hls} legacy={legacy}"
    except Exception as exc:
        return f"db_snapshot={type(exc).__name__}"
    finally:
        if connection is not None:
            connection.close()


async def _wait_for_process(process, label, deadline):
    """Wait within the shared refresh budget and emit periodic child-process progress."""
    started = time.monotonic()
    last_heartbeat = 0
    print(
        f"[vxparser] Refresh stage started stage={label} pid={process.pid} "
        f"remaining_seconds={max(0, int(deadline - started))}",
        flush=True,
    )
    while process.is_alive():
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        await asyncio.to_thread(process.join, min(10, remaining))
        elapsed = int(time.monotonic() - started)
        if process.is_alive() and elapsed - last_heartbeat >= 30:
            last_heartbeat = elapsed
            print(
                f"[vxparser] Refresh stage still running stage={label} "
                f"elapsed_seconds={elapsed} pid={process.pid} "
                f"{_channel_counts_snapshot()}",
                flush=True,
            )
    if process.is_alive():
        print(
            f"[vxparser] Refresh stage timeout stage={label} "
            f"elapsed_seconds={int(time.monotonic() - started)} pid={process.pid}; terminating",
            flush=True,
        )
        process.terminate()
        await asyncio.to_thread(process.join, 10)
        if process.is_alive():
            print(f"[vxparser] Refresh stage requires kill stage={label} pid={process.pid}", flush=True)
            process.kill()
            await asyncio.to_thread(process.join, 5)
        raise TimeoutError(f"VxParser {label} exceeded the 20-minute total refresh limit")
    print(
        f"[vxparser] Refresh stage exited stage={label} "
        f"elapsed_seconds={int(time.monotonic() - started)} exitcode={process.exitcode} "
        f"{_channel_counts_snapshot()}",
        flush=True,
    )
    if process.exitcode != 0:
        raise RuntimeError(f"VxParser {label} exited with code {process.exitcode}")


async def _run_refresh_pipeline(run_id):
    """Run channel DB fill, then playlist generation, never concurrently."""
    global _catalog_ready
    had_ready_catalog = _catalog_ready
    if not had_ready_catalog:
        print("[vxparser] Live-TV endpoints locked until initial catalog refresh completes", flush=True)
    try:
        # The audit writes to the same SQLite file as VxParser's DB refresh.
        # Let its current batch close cleanly before starting the DB writer.
        audit_task = _audit_task
        if audit_task is not None and not audit_task.done():
            print("[STREAM-AUDIT] waiting for active batch before catalog refresh", flush=True)
            try:
                await audit_task
            except Exception as audit_error:
                print(f"[STREAM-AUDIT] prior batch ended with {type(audit_error).__name__}", flush=True)
        # Process creation stays on the FastAPI event-loop thread; only joins
        # run in a helper thread, avoiding multiprocessing fork-from-thread hazards.
        deadline = time.monotonic() + 20 * 60
        print("[vxparser] Refresh stage dispatch stage=database_fill", flush=True)
        services.handler("db_start")
        db_process = services.proc.get("db_p")
        if db_process is None:
            raise RuntimeError("VxParser did not create the database refresh process")
        await _wait_for_process(db_process, "database refresh", deadline)

        # If Vavoo's HLS catalog is unavailable but its legacy live index
        # populated signed channel URLs, use VXParser's supported TS mode
        # rather than returning an empty live playlist.
        connection = sqlite3.connect(common.db1, timeout=5)
        try:
            hls_count = connection.execute(
                "SELECT COUNT(*) FROM channel WHERE hls IS NOT NULL AND hls != ''"
            ).fetchone()[0]
            url_count = connection.execute(
                "SELECT COUNT(*) FROM channel WHERE url IS NOT NULL AND url != ''"
            ).fetchone()[0]
        finally:
            connection.close()
        if hls_count == 0 and url_count > 0:
            common.set_setting("xtream_codec", "t")
            print(
                f"[vxparser] HLS catalog empty; falling back to signed TS URLs "
                f"for {url_count} legacy live channels",
                flush=True,
            )
        elif hls_count > 0:
            common.set_setting("xtream_codec", "h")
            print(f"[vxparser] HLS catalog ready with {hls_count} live channels", flush=True)
        else:
            raise RuntimeError("No live channels found in either HLS or legacy catalog")

        # sky_m3u8 reads and updates the same channel SQLite database as
        # sky_dbfill, so it must only start after the DB fill has completed.
        print(
            f"[vxparser] Refresh stage dispatch stage=playlist_generation "
            f"{_channel_counts_snapshot()}",
            flush=True,
        )
        services.handler("m3u8_start")
        playlist_process = services.proc.get("m3u8_p")
        if playlist_process is None:
            raise RuntimeError("VxParser did not create the playlist process")
        await _wait_for_process(playlist_process, "playlist generation", deadline)

        # Only now expose the completed catalog to Xtream clients.
        _catalog_ready = True
        print("[vxparser] Live-TV catalog ready; endpoints unlocked", flush=True)

        # Test the actual Vavoo resolver after the channel database and M3U
        # have been populated. Log only channel IDs and destination hostnames.
        await _diagnose_live_sources()

        await asyncio.to_thread(_diagnose_live_api)

        # Start the audit only after the refresh lock is released (see finally).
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
        if _catalog_ready:
            asyncio.get_running_loop().call_later(1, _schedule_live_audit, 50)

async def _diagnose_live_sources():
    try:
        # Inspect and safely probe SKY BOX BOLLYWOOD's stored legacy TS fallback.
        connection = sqlite3.connect(common.db1, timeout=5)
        legacy_url = None
        try:
            bollywood = connection.execute(
                "SELECT id, hls, url FROM channel WHERE id = ?", (1931,)
            ).fetchone()
            if bollywood is not None:
                legacy_url = bollywood[2]
                print(
                    f"[STREAM-DIAG] id=1931 has_hls={bool(bollywood[1])} "
                    f"has_legacy_url={bool(legacy_url)}",
                    flush=True,
                )
            else:
                print("[STREAM-DIAG] id=1931 channel_row_missing", flush=True)
        finally:
            connection.close()

        if legacy_url:
            try:
                import json
                import requests
                # Use DebridUI's existing SSRF-checked proxy; never log the signed URL.
                legacy_probe_url = legacy_url.split("|", 1)[0]
                app_port = os.environ.get("PORT", "3000")
                with requests.get(
                    f"http://127.0.0.1:{app_port}/api/iptv/stream",
                    params={
                        "url": legacy_probe_url,
                        "headers": json.dumps({
                            "User-Agent": "okhttp/4.11.0",
                            "Referer": "https://vavoo.to/",
                        }),
                    },
                    stream=True,
                    timeout=(5, 18),
                ) as response:
                    first_chunk = next(response.iter_content(chunk_size=1024), b"")
                    print(
                        f"[STREAM-DIAG] id=1931 legacy_ts_probe "
                        f"status={response.status_code} "
                        f"content_type={response.headers.get('content-type', 'unknown')} "
                        f"bytes={len(first_chunk)} "
                        f"looks_hls={first_chunk.lstrip().startswith(b'#EXTM3U')}",
                        flush=True,
                    )
            except Exception as probe_error:
                print(
                    f"[STREAM-DIAG] id=1931 legacy_ts_probe_failed "
                    f"error={type(probe_error).__name__}",
                    flush=True,
                )

        connection = sqlite3.connect(common.db1, timeout=5)
        connection.row_factory = sqlite3.Row
        rows = connection.execute(
            "SELECT id FROM channel WHERE hls IS NOT NULL AND hls != '' ORDER BY id LIMIT 3"
        ).fetchall()
        connection.close()
        print(f"[STREAM] post-refresh check found {len(rows)} HLS channel(s)", flush=True)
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
                        f"http://127.0.0.1:8080/live/debridui/pass/{int(row['id'])}.m3u8",                        allow_redirects=False,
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
                        with requests.get(                            probe_url,
                            headers={"Range": "bytes=0-1023", "User-Agent": "Mozilla/5.0"},
                            stream=True,
                            timeout=(5, 15),
                        ) as response:
                            manifest = response.content[:8192]
                            probe_host = urlsplit(response.url).hostname or "unknown"
                            is_hls = manifest.lstrip().startswith(b"#EXTM3U")
                            print(
                                f"[STREAM] source probe id={row['id']} status={response.status_code} "
                                f"host={probe_host} content_type={response.headers.get('content-type', 'unknown')} "                                f"bytes={len(manifest)} hls={is_hls}",
                                flush=True,
                            )
                            if is_hls:
                                from urllib.parse import urljoin
                                segment_ref = next(
                                    (line.strip() for line in manifest.decode("utf-8", "replace").splitlines()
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
    except Exception as exc:
        print(f"[STREAM] post-refresh check unavailable error={type(exc).__name__}: {exc}", flush=True)



# Full live-playlist audit. Resolver calls stay serial; HLS fetches use a small bounded pool.
_live_audit = {"status": "idle", "total": 0, "checked": 0, "playable": 0,
               "resolve_failed": 0, "manifest_failed": 0, "segment_failed": 0,
               "errors": 0, "started_at": None, "finished_at": None}


_audit_task = None

def _schedule_live_audit(batch_size=25):
    """Schedule one bounded audit batch; never overlap refresh DB writers."""
    global _audit_task
    if _refresh_lock.locked():
        return False
    if _audit_task is not None and not _audit_task.done():
        return False
    _live_audit["status"] = "running"
    _live_audit["finished_at"] = None
    _audit_task = asyncio.create_task(
        _audit_all_live_sources(batch_size=batch_size),
        name="vxparser-live-audit-batch",
    )
    return True


async def _audit_all_live_sources(batch_size=25):
    """Resume a throttled audit from SQLite; persist each channel result before moving on."""
    from datetime import datetime, timezone
    import requests
    from urllib.parse import urljoin

    def db_connect():
        conn = sqlite3.connect(common.db1, timeout=10)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS vx_live_audit_results (
                channel_id INTEGER PRIMARY KEY,
                status TEXT NOT NULL,
                stage TEXT,
                detail TEXT,
                checked_at TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 1
            )
        """)
        columns = {row[1] for row in conn.execute("PRAGMA table_info(vx_live_audit_results)")}
        if "attempts" not in columns:
            conn.execute("ALTER TABLE vx_live_audit_results ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1")
        conn.commit()
        return conn

    def split_stream_url(value, inherited_headers=None):
        parts = str(value or "").split("|", 1)
        target_url = parts[0]
        request_headers = dict(inherited_headers or {})
        if len(parts) == 2:
            for key, val in parse_qsl(parts[1].replace("|", "&"), keep_blank_values=True):
                normalized = key.strip().lower()
                if normalized == "user-agent" and val:
                    request_headers["User-Agent"] = val
                elif normalized == "referer" and val:
                    request_headers["Referer"] = val
                elif normalized == "origin" and val:
                    request_headers["Origin"] = val
        return target_url, request_headers

    def fetch_bytes(url, byte_range, limit, request_headers=None):
        headers = {"Range": byte_range, "User-Agent": "Mozilla/5.0"}
        if request_headers:
            headers.update(request_headers)
        with requests.get(
            url,
            headers=headers,
            stream=True,
            timeout=(4, 12),
        ) as response:
            if response.status_code not in (200, 206):
                return response.status_code, b"", response.url
            chunks = []
            size = 0
            for chunk in response.iter_content(chunk_size=min(4096, limit)):
                if not chunk:                    continue
                remaining = limit - size
                chunks.append(chunk[:remaining])
                size += min(len(chunk), remaining)
                if size >= limit:
                    break
            return response.status_code, b"".join(chunks), response.url

    def persist(conn, channel_id, status, stage=None, detail=None, attempts=1):
        conn.execute(
            "INSERT OR REPLACE INTO vx_live_audit_results "
            "(channel_id,status,stage,detail,checked_at,attempts) VALUES (?,?,?,?,?,?)",
            (channel_id, status, stage, str(detail or "")[:180],
             datetime.now(timezone.utc).isoformat(), attempts),
        )
        conn.commit()

    def remote_audit_request(method, payload=None):
        secret = os.environ.get("VXPARSER_REFRESH_SECRET")
        if not secret:
            return None
        app_port = os.environ.get("PORT", "3000")
        endpoint = f"http://127.0.0.1:{app_port}/api/iptv/vxparser/audit/results"
        headers = {"Authorization": f"Bearer {secret}"}
        response = requests.request(method, endpoint, headers=headers, json=payload, timeout=(3, 15))
        response.raise_for_status()
        return response.json()

    connection = None
    try:
        connection = db_connect()
        # Audit the complete live playlist, but put German and Albanian
        # channel groups first so the requested regions are verified sooner.
        priority_predicate = """
            LOWER(COALESCE(grp, '')) LIKE '%german%'
            OR LOWER(COALESCE(grp, '')) LIKE '%deutsch%'
            OR LOWER(COALESCE(grp, '')) LIKE '%germany%'
            OR LOWER(COALESCE(grp, '')) LIKE '%austria%'
            OR LOWER(COALESCE(grp, '')) LIKE '%swiss%'
            OR LOWER(COALESCE(grp, '')) LIKE '%schweiz%'
            OR LOWER(COALESCE(grp, '')) LIKE '%österreich%'
            OR LOWER(COALESCE(grp, '')) LIKE '%alban%'
            OR LOWER(COALESCE(grp, '')) LIKE '%shqip%'            OR LOWER(COALESCE(grp, '')) LIKE '%kosov%'
            OR LOWER(COALESCE(country, '')) IN
                ('de', 'deu', 'ger', 'germany', 'deutschland',
                 'at', 'aut', 'austria', 'österreich',
                 'ch', 'che', 'switzerland', 'schweiz',
                 'al', 'alb', 'albania', 'albanien',
                 'xk', 'kosovo', 'kosova')
            OR LOWER(COALESCE(name, '')) LIKE '%shqip%'
            OR LOWER(COALESCE(name, '')) LIKE '%alban%'
            OR LOWER(COALESCE(name, '')) LIKE '%kosov%'
        """
        priority_count = connection.execute(
            "SELECT COUNT(*) FROM channel WHERE hls IS NOT NULL AND hls != '' "
            "AND (" + priority_predicate + ")"
        ).fetchone()[0]
        rows = connection.execute(
            "SELECT id FROM channel WHERE hls IS NOT NULL AND hls != '' "
            "ORDER BY CASE WHEN (" + priority_predicate + ") THEN 0 ELSE 1 END, id"
        ).fetchall()
        done_rows = connection.execute(
            "SELECT channel_id,status,stage,detail,attempts FROM vx_live_audit_results"
        ).fetchall()
        done = {row[0]: row[1:] for row in done_rows}
        remote_results = []
        try:
            remote_payload = await asyncio.to_thread(remote_audit_request, "GET")
            remote_results = remote_payload.get("results", []) if isinstance(remote_payload, dict) else []
            for item in remote_results:
                cid = int(item["channel_id"])
                remote_row = (item["status"], item.get("stage"), item.get("detail"), int(item.get("attempts", 1)))
                done[cid] = remote_row
                persist(connection, cid, *remote_row[:3], attempts=remote_row[3])
            print(f"[STREAM-AUDIT] durable store loaded rows={len(remote_results)}", flush=True)
        except Exception as remote_error:
            print(f"[STREAM-AUDIT] durable store read unavailable error={type(remote_error).__name__}", flush=True)
        totals = {"playable": 0, "resolve_failed": 0, "manifest_failed": 0,
                  "segment_failed": 0, "errors": 0}
        for _, (status, _, _, _) in done.items():
            if status in totals:
                totals[status] += 1
        # Retry non-playable results up to two additional times. This helps
        # distinguish transient CDN failures from consistently unavailable sources.
        retryable = {
            cid for cid, (status, stage, detail, attempts) in done.items()
            if status != "playable" and attempts < 3
        }
        _live_audit.update({
            "status": "running",
            "started_at": _live_audit.get("started_at") or datetime.now(timezone.utc).isoformat(),
            "finished_at": None,
            "total": len(rows),
            "checked": len(done),
            **totals,
            "failed_channels": [
                {"channel_id": cid, "stage": stage, "detail": detail}
                for cid, (status, stage, detail, attempts) in done.items()
                if status != "playable"
            ][:250],
        })
        print(
            f"[STREAM-AUDIT] resumed checked={len(done)}/{len(rows)} "
            f"remaining={len(rows)-len(done)} german_albanian_priority={priority_count} "
            f"hls_fetch_concurrency=3 resolver=serial timeout=12s retry_limit=3",
            flush=True,
        )

        pending_ids = []
        for (channel_id,) in rows:
            previous = done.get(channel_id)
            if previous is not None and channel_id not in retryable:
                continue
            if len(pending_ids) >= batch_size:
                break
            pending_ids.append(channel_id)

        processed_this_batch = 0
        batch_results = []
        flush_lock = asyncio.Lock()
        async def flush_batch_results(force=False):
            async with flush_lock:
                if not batch_results or (not force and len(batch_results) < 10):
                    return True
                chunk = list(batch_results[:50] if force else batch_results[:10])
                try:
                    saved = await asyncio.to_thread(
                        remote_audit_request, "POST", {"results": chunk}
                    )
                    del batch_results[:len(chunk)]
                    label = "saved" if force else "checkpoint saved"
                    print(f"[STREAM-AUDIT] durable store {label}={saved.get('saved', 0)}", flush=True)
                    return True
                except Exception as remote_error:
                    print(
                        f"[STREAM-AUDIT] durable store checkpoint unavailable "
                        f"error={type(remote_error).__name__}",
                        flush=True,
                    )
                    return False

        async def process_one(channel_id):
            nonlocal processed_this_batch
            previous = done.get(channel_id)
            attempt = (previous[3] + 1) if previous else 1
            status_name, stage, detail = "errors", "request", "unknown"
            try:
                # Resolver uses VXParser's shared SQLite connection and remains
                # on the event-loop thread; only independent HLS HTTP reads fan out.
                try:
                    link = await api.live("debridui", "pass", str(channel_id), "m3u8")
                except requests.Timeout as exc:
                    status_name, stage, detail = "errors", "resolver_timeout", type(exc).__name__
                    link = None
                parts = urlsplit(link or "")
                if status_name == "errors" and stage == "resolver_timeout":
                    pass
                elif not link or parts.scheme not in ("http", "https"):
                    status_name, stage, detail = "resolve_failed", "resolve", "empty or non-HTTP(S) result"
                else:
                    current_url, current_headers = split_stream_url(link)
                    finished_channel = False
                    for depth in range(4):
                        target_host = urlsplit(current_url).hostname or "unknown"
                        try:
                            code, payload, effective_url = await asyncio.to_thread(
                                fetch_bytes, current_url, "bytes=0-8191", 8192, current_headers
                            )
                        except requests.Timeout as exc:
                            status_name, stage, detail = "errors", "manifest_timeout", f"{type(exc).__name__} {target_host}"
                            finished_channel = True
                            break
                        if code not in (200, 206) or not payload.lstrip().startswith(b"#EXTM3U"):
                            manifest_host = urlsplit(effective_url).hostname or target_host
                            status_name, stage, detail = "manifest_failed", "manifest", f"HTTP {code} {manifest_host}; invalid HLS manifest"
                            finished_channel = True
                            break
                        lines = [line.strip() for line in payload.decode("utf-8", "replace").splitlines()
                                 if line.strip()]
                        uri = next((line for line in lines if not line.startswith("#")), None)
                        if not uri:
                            status_name, stage, detail = "segment_failed", "playlist", "no media or child-playlist URI"
                            finished_channel = True
                            break
                        next_url = urljoin(effective_url, uri)
                        next_url, next_headers = split_stream_url(next_url, current_headers)
                        is_master = any(line.startswith("#EXT-X-STREAM-INF") for line in lines)
                        if is_master and depth < 3:
                            current_url = next_url
                            current_headers = next_headers
                            continue
                        if is_master:
                            status_name, stage, detail = "segment_failed", "playlist", "master playlist nesting exceeds 3 levels"
                            finished_channel = True
                            break
                        segment_host = urlsplit(next_url).hostname or "unknown"
                        try:
                            seg_code, chunk, _ = await asyncio.to_thread(
                                fetch_bytes, next_url, "bytes=0-1023", 1024, next_headers
                            )
                        except requests.Timeout as exc:
                            status_name, stage, detail = "errors", "segment_timeout", f"{type(exc).__name__} {segment_host}"
                            finished_channel = True
                            break
                        if seg_code in (200, 206) and chunk:
                            status_name, stage, detail = "playable", None, None
                        else:
                            status_name, stage, detail = "segment_failed", "segment", f"HTTP {seg_code}; empty media response"
                        finished_channel = True
                        break
                    if not finished_channel:
                        status_name, stage, detail = "segment_failed", "playlist", "playlist traversal did not reach media"
            except requests.RequestException as exc:
                status_name, stage, detail = "errors", "request", type(exc).__name__
            except Exception as exc:
                status_name, stage, detail = "errors", "exception", f"{type(exc).__name__}: {exc}"

            # Keep diagnostics free of upstream URLs or arbitrary exception text.
            if status_name == "errors" and stage in ("request", "exception"):
                detail = type(detail).__name__ if not isinstance(detail, str) else str(detail).split(":", 1)[0]
            persist(connection, channel_id, status_name, stage, detail, attempt)
            batch_results.append({
                "channel_id": int(channel_id), "status": status_name,
                "stage": stage, "detail": str(detail or "")[:120], "attempts": attempt,
            })
            processed_this_batch += 1
            if previous and previous[0] in totals:
                _live_audit[previous[0]] = max(0, _live_audit[previous[0]] - 1)
            _live_audit["failed_channels"] = [
                item for item in _live_audit["failed_channels"]
                if item.get("channel_id") != channel_id
            ]
            done[channel_id] = (status_name, stage, str(detail or "")[:180], attempt)
            if previous is None:
                _live_audit["checked"] += 1
            _live_audit[status_name] += 1
            if status_name != "playable":
                item = {"channel_id": channel_id, "stage": stage, "detail": str(detail)[:180]}
                if len(_live_audit["failed_channels"]) < 250:                    _live_audit["failed_channels"].append(item)
                print(f"[STREAM-AUDIT] channel_id={channel_id} stage={stage} detail={detail}", flush=True)
            if _live_audit["checked"] % 25 == 0 or _live_audit["checked"] == _live_audit["total"]:
                print(
                    f"[STREAM-AUDIT] progress checked={_live_audit['checked']}/{_live_audit['total']} "
                    f"playable={_live_audit['playable']} resolve_failed={_live_audit['resolve_failed']} "
                    f"manifest_failed={_live_audit['manifest_failed']} "
                    f"segment_failed={_live_audit['segment_failed']} errors={_live_audit['errors']}",
                    flush=True,
                )
            if len(batch_results) >= 10:
                await flush_batch_results()
            await asyncio.sleep(0.15)

        queue = asyncio.Queue()
        for channel_id in pending_ids:
            queue.put_nowait(channel_id)

        async def audit_worker():
            while not queue.empty():
                try:
                    channel_id = queue.get_nowait()
                except asyncio.QueueEmpty:
                    return
                try:
                    await process_one(channel_id)
                finally:
                    queue.task_done()
        worker_count = min(3, len(pending_ids))
        await asyncio.gather(*(audit_worker() for _ in range(worker_count)))
        await flush_batch_results(force=True)

        pending = {
            channel_id for (channel_id,) in rows
            if channel_id not in done or (
                done[channel_id][0] != "playable" and done[channel_id][3] < 3
            )
        }
        remaining = len(pending)
        _live_audit["status"] = "completed" if remaining == 0 else "paused"
        print(f"[STREAM-AUDIT] batch finished processed={processed_this_batch} remaining={remaining}", flush=True)
    except Exception as exc:
        _live_audit["status"] = "failed"
        print(f"[STREAM-AUDIT] failed error={type(exc).__name__}: {exc}", flush=True)
    finally:
        if connection is not None:
            connection.close()
        _live_audit["finished_at"] = datetime.now(timezone.utc).isoformat()
        print(
            f"[STREAM-AUDIT] finished status={_live_audit['status']} "
            f"checked={_live_audit['checked']}/{_live_audit['total']} "
            f"playable={_live_audit['playable']} resolve_failed={_live_audit['resolve_failed']} "
            f"manifest_failed={_live_audit['manifest_failed']} "
            f"segment_failed={_live_audit['segment_failed']} errors={_live_audit['errors']}",
            flush=True,
        )

        # Continue in small, throttled batches without requiring a manual trigger.
        # call_later lets the current task finish before _schedule_live_audit checks it.
        if _live_audit.get("status") == "paused":
            asyncio.get_running_loop().call_later(1, _schedule_live_audit, 50)
            print("[STREAM-AUDIT] next batch scheduled in 3s", flush=True)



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



async def _periodic_catalog_refresh():
    """Refresh the live channel catalog every 12 hours while the service is awake."""
    interval_seconds = 12 * 60 * 60
    while True:
        await asyncio.sleep(interval_seconds)
        if not _refresh_lock.acquire(blocking=False):
            print("[vxparser] Scheduled catalog refresh skipped: another refresh is active", flush=True)
            continue
        db_process = services.proc.get("db_p")
        playlist_process = services.proc.get("m3u8_p")
        if (db_process and db_process.is_alive()) or (playlist_process and playlist_process.is_alive()):
            _refresh_lock.release()
            print("[vxparser] Scheduled catalog refresh skipped: an unmanaged VxParser process is active", flush=True)
            continue
        run_id = int(time.time())
        _set_refresh_result(run_id, "running")
        print(f"[vxparser] Scheduled automatic live catalog refresh started run_id={run_id}", flush=True)
        await _run_refresh_pipeline(run_id)


_periodic_refresh_task = None


def _sync_live_categories_from_channels():
    """Create Xtream category rows from the actual channel groups and align stream IDs."""
    categories = sqlite3.connect(common.db0, timeout=10)
    channels = sqlite3.connect(common.db1, timeout=10)
    try:
        groups = channels.execute(
            "SELECT DISTINCT TRIM(grp) FROM channel "
            "WHERE hls IS NOT NULL AND hls != '' AND grp IS NOT NULL AND TRIM(grp) != '' "
            "ORDER BY TRIM(grp)"
        ).fetchall()
        mapped = 0
        for (group_name,) in groups:
            row = categories.execute(
                "SELECT category_id FROM categories WHERE media_type='live' AND category_name=? "
                "ORDER BY category_id LIMIT 1",
                (group_name,),
            ).fetchone()
            if row:
                category_id = int(row[0])
            else:
                cursor = categories.execute(
                    "INSERT INTO categories (media_type, category_name, lid, custom) "
                    "VALUES ('live', ?, 0, '0')",
                    (group_name,),
                )
                category_id = int(cursor.lastrowid)
            channels.execute(
                "UPDATE channel SET cid=? WHERE grp=? AND hls IS NOT NULL AND hls != ''",
                (json.dumps([category_id]), group_name),
            )
            mapped += channels.execute(
                "SELECT changes()"
            ).fetchone()[0]
        categories.commit()
        channels.commit()
        category_count = categories.execute(
            "SELECT COUNT(*) FROM categories WHERE media_type='live'"
        ).fetchone()[0]
        return len(groups), int(category_count), int(mapped)
    finally:
        channels.close()
        categories.close()


@app.on_event("startup")
async def _restore_empty_channel_catalog():
    global _periodic_refresh_task
    if _periodic_refresh_task is None or _periodic_refresh_task.done():
        _periodic_refresh_task = asyncio.create_task(
            _periodic_catalog_refresh(), name="vxparser-periodic-catalog-refresh"
        )
        print("[vxparser] Automatic live catalog refresh scheduled every 12 hours", flush=True)    # Render's free web service has an ephemeral filesystem. After a restart
    # the upstream SQLite channel catalog may be empty, so rebuild it once.
    try:
        connection = sqlite3.connect(common.db1, timeout=5)
        count = connection.execute(
            "SELECT COUNT(*) FROM channel WHERE hls IS NOT NULL AND hls != ''"
        ).fetchone()[0]
        connection.close()
    except Exception as exc:
        print(f"[vxparser] Could not inspect live channel catalog: {type(exc).__name__}: {exc}", flush=True)
        return
    if count:
        global _catalog_ready
        try:
            group_count, category_count, mapped_count = _sync_live_categories_from_channels()
            print(
                f"[vxparser] Rebuilt live category index groups={group_count} "
                f"categories={category_count} mapped_channels={mapped_count}",
                flush=True,
            )
        except Exception as exc:
            print(
                f"[vxparser] Live category index rebuild failed: {type(exc).__name__}: {exc}",
                flush=True,
            )
        _catalog_ready = True
        print(f"[vxparser] Live channel catalog already contains {count} HLS channels; endpoints unlocked", flush=True)
        # Do not resume the live audit on the FastAPI event loop during startup.
        # Its resolver performs synchronous upstream HTTP calls and can block
        # player_api.php category/stream requests long enough to time out.
        # Audits remain available through the explicit authenticated audit route.
        print("[STREAM-AUDIT] startup audit deferred; live catalog endpoints prioritized", flush=True)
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


@app.get("/debridui/health")
async def debridui_health():
    return {"ok": True, "service": "vxparser"}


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


@app.get("/debridui/catalog/stats")
async def debridui_catalog_stats():
    """Read-only aggregate catalog report; never returns stream URLs, logos or credentials."""
    connection = None
    try:
        connection = sqlite3.connect(common.db1, timeout=5)
        connection.row_factory = sqlite3.Row
        columns = [row["name"] for row in connection.execute("PRAGMA table_info(channel)").fetchall()]
        by_lower = {name.lower(): name for name in columns}

        def pick(*names):
            return next((by_lower[name] for name in names if name in by_lower), None)

        def quote(name):
            return '"' + name.replace('"', '""') + '"'
        total = connection.execute("SELECT COUNT(*) FROM channel").fetchone()[0]
        hls_col = pick("hls")
        url_col = pick("url")
        epg_col = pick("epg_channel_id", "epg_id", "tvg_id", "epg")
        name_col = pick("name", "title")
        group_col = pick("grp", "group", "category", "category_name")
        country_col = pick("country")

        def populated_count(column):
            if not column:
                return None
            return connection.execute(
                "SELECT COUNT(*) FROM channel WHERE " + quote(column) +
                " IS NOT NULL AND TRIM(CAST(" + quote(column) + " AS TEXT)) != ''"
            ).fetchone()[0]

        def distribution(column):
            if not column:
                return []
            rows = connection.execute(
                "SELECT COALESCE(NULLIF(TRIM(CAST(" + quote(column) +
                " AS TEXT)), ''), '(leer)') AS label, COUNT(*) AS amount "
                "FROM channel GROUP BY label ORDER BY amount DESC, label ASC LIMIT 30"
            ).fetchall()
            return [{"name": row["label"], "count": row["amount"]} for row in rows]

        return {
            "total_channels": total,
            "with_name": populated_count(name_col),
            "with_group": populated_count(group_col),
            "with_country": populated_count(country_col),
            "with_epg_id": populated_count(epg_col),
            "with_hls": populated_count(hls_col),
            "with_legacy_url": populated_count(url_col),
            "groups": distribution(group_col),
            "countries": distribution(country_col),
        }
    except Exception as exc:
        print(f"[vxparser] Catalog stats failed: {type(exc).__name__}: {exc}", flush=True)
        raise HTTPException(status_code=503, detail="Katalogstatistik ist derzeit nicht verfügbar.")
    finally:
        if connection is not None:
            connection.close()


@app.get("/debridui/channels/eagle")
async def debridui_eagle_channels():
    """Return Eagle channel metadata only; never expose signed URLs or credentials."""
    try:
        connection = sqlite3.connect(common.db1, timeout=5)
        connection.row_factory = sqlite3.Row
        columns = [row["name"] for row in connection.execute("PRAGMA table_info(channel)").fetchall()]
        if "id" not in columns:
            raise RuntimeError("channel table has no id column")
        safe_columns = [
            name for name in columns
            if name.lower() in {
                "id", "name", "title", "category", "category_id", "group",
                "group_id", "grp", "type", "provider", "source", "country",
                "language", "logo", "hls", "url"
            }
        ]
        searchable = [
            name for name in safe_columns
            if name.lower() not in {"id", "hls", "url", "logo"}
        ]
        if not searchable:
            searchable = [name for name in safe_columns if name.lower() != "id"]
        if searchable:
            predicate = " OR ".join('LOWER(COALESCE(CAST("' + name.replace('"', '""') + '" AS TEXT), \'\')) LIKE ?' for name in searchable)
            rows = connection.execute(
                "SELECT " + ", ".join('"' + name.replace('"', '""') + '"' for name in safe_columns) +
                " FROM channel WHERE " + predicate + " ORDER BY id LIMIT 5000",
                tuple("%eagle%" for _ in searchable),
            ).fetchall()
        else:
            rows = []
        total = connection.execute("SELECT COUNT(*) FROM channel").fetchone()[0]
        result = []
        for row in rows:
            item = {}
            for name in safe_columns:
                if name.lower() in {"hls", "url"}:
                    item["has_hls" if name.lower() == "hls" else "has_legacy_url"] = bool(row[name])
                elif name.lower() != "logo":
                    item[name] = row[name]
            result.append(item)
        connection.close()
        return {"total_channels": total, "eagle_matches": len(result), "channels": result}
    except Exception as exc:
        print(f"[vxparser] Eagle catalog read failed: {type(exc).__name__}: {exc}", flush=True)
        raise HTTPException(status_code=503, detail="Eagle-Kanalkatalog ist derzeit nicht lesbar.")



@app.post("/debridui/audit/run")
async def debridui_live_audit_run(payload: dict = Body(default={})):
    """Run one bounded, sequential batch; intended for the authenticated DebridUI automation route."""
    batch_size = payload.get("batchSize", 50)
    if type(batch_size) is not int or batch_size < 1 or batch_size > 50:
        raise HTTPException(status_code=400, detail="batchSize must be between 1 and 50")
    if _live_audit.get("status") == "completed":
        return {"success": True, "status": "completed", "checked": _live_audit.get("checked", 0)}
    scheduled = _schedule_live_audit(batch_size)
    return {"success": True, "status": "running" if scheduled else "already_running",
            "batchSize": batch_size}

@app.get("/debridui/audit/status")
async def debridui_live_audit_status():
    """Return aggregate progress only; never expose stream URLs or credentials."""
    return dict(_live_audit)

@app.get("/debridui/audit/unplayable")
async def debridui_live_audit_unplayable():
    """Return channel IDs confirmed unavailable after all three audit attempts."""
    try:
        connection = sqlite3.connect(common.db1, timeout=5)
        try:
            rows = connection.execute(                "SELECT channel_id FROM vx_live_audit_results "
                "WHERE attempts >= 3 AND ("
                "status IN ('resolve_failed', 'manifest_failed', 'segment_failed') "
                "OR stage IN ('resolver_timeout', 'manifest_timeout', 'segment_timeout')) "
                "ORDER BY channel_id"
            ).fetchall()
        finally:
            connection.close()
        return {"channel_ids": [int(row[0]) for row in rows]}
    except sqlite3.OperationalError as exc:
        if "no such table" in str(exc).lower():
            return {"channel_ids": []}
        raise HTTPException(status_code=503, detail="Stream-Prüfergebnisse sind nicht verfügbar.")
    except Exception as exc:
        print(f"[STREAM-AUDIT] unplayable list unavailable error={type(exc).__name__}", flush=True)
        raise HTTPException(status_code=503, detail="Stream-Prüfergebnisse sind nicht verfügbar.")