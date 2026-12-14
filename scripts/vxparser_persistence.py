"""Restore and checkpoint the VXParser SQLite live catalog in the test Neon database."""
import asyncio
import base64
import io
import os
import sqlite3
import tarfile
import tempfile
import time
import zlib

import requests
import utils.common as common
import services
from api import app

SNAPSHOT_URL_PATH = "/api/iptv/vxparser/catalog-snapshot"
MAX_COMPRESSED_BYTES = 36 * 1024 * 1024
_checkpoint_task = None


def _snapshot_endpoint():
    port = os.environ.get("PORT", "3000")
    return f"http://127.0.0.1:{port}{SNAPSHOT_URL_PATH}"


def _auth_headers():
    secret = os.environ.get("VXPARSER_REFRESH_SECRET")
    if not secret:
        raise RuntimeError("VXPARSER_REFRESH_SECRET is not configured")
    return {"Authorization": f"Bearer {secret}"}


def _catalog_counts(path):
    connection = sqlite3.connect(path, timeout=5)
    try:
        total = connection.execute("SELECT COUNT(*) FROM channel").fetchone()[0]
        hls = connection.execute(
            "SELECT COUNT(*) FROM channel WHERE hls IS NOT NULL AND hls != ''"
        ).fetchone()[0]
        legacy = connection.execute(
            "SELECT COUNT(*) FROM channel WHERE url IS NOT NULL AND url != ''"
        ).fetchone()[0]
        return total, hls, legacy
    finally:
        connection.close()


def _restore_snapshot():
    target = os.path.abspath(common.db1)
    response = None
    last_error = None
    for attempt in range(30):
        try:
            response = requests.get(_snapshot_endpoint(), headers=_auth_headers(), timeout=(3, 10))
            break
        except requests.RequestException as exc:
            last_error = exc
            time.sleep(2)
    if response is None:
        raise RuntimeError(f"Snapshot endpoint did not become ready: {type(last_error).__name__}")
    if response.status_code == 404:
        print("[vxparser-persistence] No saved catalog snapshot yet", flush=True)
        return False
    response.raise_for_status()
    payload = response.json()
    if not payload.get("available") or not isinstance(payload.get("snapshot"), str):
        print("[vxparser-persistence] Saved catalog snapshot unavailable", flush=True)
        return False
    compressed = base64.b64decode("".join(payload["snapshot"].split()), validate=True)
    if not compressed or len(compressed) > MAX_COMPRESSED_BYTES:
        raise ValueError("Saved catalog snapshot size is invalid")
    raw = zlib.decompress(compressed)
    temp_paths = []
    try:
        # New snapshots are a tar archive containing both VXParser databases.
        # Older snapshots contain only the channel SQLite file and remain readable.
        if raw.startswith(b"SQLite format 3"):
            fd, channel_path = tempfile.mkstemp(prefix="vxparser-restore-", suffix=".sqlite", dir="/tmp")
            temp_paths.append(channel_path)
            with os.fdopen(fd, "wb") as output:
                output.write(raw)
                output.flush()
                os.fsync(output.fileno())
            category_path = None
        else:
            with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
                members = {member.name: member for member in archive.getmembers() if member.isfile()}
                if "channels.sqlite" not in members or "categories.sqlite" not in members:
                    raise ValueError("Saved catalog archive is missing a database")
                channel_fd, channel_path = tempfile.mkstemp(prefix="vxparser-restore-channels-", suffix=".sqlite", dir="/tmp")
                category_fd, category_path = tempfile.mkstemp(prefix="vxparser-restore-categories-", suffix=".sqlite", dir="/tmp")
                temp_paths.extend([channel_path, category_path])
                for name, fd, path in (
                    ("channels.sqlite", channel_fd, channel_path),
                    ("categories.sqlite", category_fd, category_path),
                ):
                    extracted = archive.extractfile(members[name])
                    if extracted is None:
                        raise ValueError("Saved catalog archive contains an unreadable database")
                    with os.fdopen(fd, "wb") as output:
                        output.write(extracted.read())
                        output.flush()
                        os.fsync(output.fileno())

        check = sqlite3.connect(channel_path, timeout=5)
        try:
            integrity = check.execute("PRAGMA integrity_check").fetchone()[0]
            if integrity != "ok":
                raise ValueError("Saved channel database failed integrity check")
            counts = _catalog_counts(channel_path)
            if counts[0] < 1 or counts[1] < 1:
                raise ValueError("Saved SQLite snapshot has no live HLS channels")
        finally:
            check.close()

        if category_path:
            check = sqlite3.connect(category_path, timeout=5)
            try:
                integrity = check.execute("PRAGMA integrity_check").fetchone()[0]
                if integrity != "ok":
                    raise ValueError("Saved category database failed integrity check")
                category_count = check.execute(
                    "SELECT COUNT(*) FROM categories WHERE media_type='live'"
                ).fetchone()[0]
            finally:
                check.close()
            category_source = sqlite3.connect(category_path, timeout=10)
            category_destination = sqlite3.connect(os.path.abspath(common.db0), timeout=10)
            try:
                category_source.backup(category_destination, pages=1000, sleep=0.05)
                category_destination.commit()
            finally:
                category_destination.close()
                category_source.close()
        else:
            category_count = 0

        source = sqlite3.connect(channel_path, timeout=10)
        destination = sqlite3.connect(target, timeout=10)
        try:
            source.backup(destination, pages=1000, sleep=0.05)
            destination.commit()
        finally:
            destination.close()
            source.close()
        print(
            f"[vxparser-persistence] Restored catalog snapshot channels={counts[0]} "
            f"hls={counts[1]} legacy={counts[2]} live_categories={category_count}",
            flush=True,
        )
        return True
    finally:
        for temp_path in temp_paths:
            if os.path.exists(temp_path):
                os.unlink(temp_path)


def _create_consistent_snapshot():
    temp_paths = []
    try:
        database_files = (
            ("channels.sqlite", os.path.abspath(common.db1)),
            ("categories.sqlite", os.path.abspath(common.db0)),
        )
        archive_buffer = io.BytesIO()
        counts = None
        category_count = 0
        with tarfile.open(fileobj=archive_buffer, mode="w:") as archive:
            for archive_name, source_path in database_files:
                fd, temp_path = tempfile.mkstemp(prefix="vxparser-save-", suffix=".sqlite", dir="/tmp")
                temp_paths.append(temp_path)
                os.close(fd)
                source = sqlite3.connect(source_path, timeout=10)
                destination = sqlite3.connect(temp_path, timeout=10)
                try:
                    source.backup(destination, pages=1000, sleep=0.05)
                    destination.commit()
                finally:
                    destination.close()
                    source.close()
                if archive_name == "channels.sqlite":
                    counts = _catalog_counts(temp_path)
                else:
                    check = sqlite3.connect(temp_path, timeout=5)
                    try:
                        category_count = check.execute(
                            "SELECT COUNT(*) FROM categories WHERE media_type='live'"
                        ).fetchone()[0]
                    finally:
                        check.close()
                archive.add(temp_path, arcname=archive_name, recursive=False)
        if counts is None or counts[0] < 1 or counts[1] < 1:
            raise ValueError("Refusing to persist an empty live catalog")
        if category_count < 1:
            raise ValueError("Refusing to persist a catalog without live categories")
        compressed = zlib.compress(archive_buffer.getvalue(), level=6)
        if len(compressed) > MAX_COMPRESSED_BYTES:
            raise ValueError("Compressed catalog snapshot exceeds safe upload limit")
        return base64.b64encode(compressed).decode("ascii"), counts, len(compressed)
    finally:
        for temp_path in temp_paths:
            if os.path.exists(temp_path):
                os.unlink(temp_path)


def _save_snapshot():
    snapshot, counts, compressed_bytes = _create_consistent_snapshot()
    response = requests.post(
        _snapshot_endpoint(),
        headers=_auth_headers(),
        json={
            "snapshot": snapshot,
            "channel_count": counts[0],
            "hls_count": counts[1],
            "legacy_count": counts[2],
        },
        timeout=(5, 60),
    )
    response.raise_for_status()
    print(
        f"[vxparser-persistence] Saved catalog snapshot channels={counts[0]} "
        f"hls={counts[1]} compressed_bytes={compressed_bytes}",
        flush=True,
    )


def _refresh_process_active():
    for key in ("db_p", "m3u8_p"):
        process = services.proc.get(key)
        if process is not None and process.is_alive():
            return True
    return False


async def _checkpoint_loop():
    last_saved_signature = None
    stable_signature = None
    stable_since = None
    last_checkpoint = 0.0
    while True:
        await asyncio.sleep(15)
        try:
            if _refresh_process_active():
                stable_signature = None
                stable_since = None
                continue
            counts = _catalog_counts(common.db1)
            if counts[0] < 1 or counts[1] < 1:
                continue
            signature = counts
            now = time.monotonic()
            if signature != stable_signature:
                stable_signature = signature
                stable_since = now
                continue
            if stable_since is None or now - stable_since < 45:
                continue
            if signature == last_saved_signature and now - last_checkpoint < 900:
                continue
            await asyncio.to_thread(_save_snapshot)
            last_saved_signature = signature
            last_checkpoint = time.monotonic()
        except Exception as exc:
            print(
                f"[vxparser-persistence] Checkpoint unavailable error={type(exc).__name__}",
                flush=True,
            )


@app.on_event("startup")
async def _restore_vxparser_catalog_snapshot():
    global _checkpoint_task
    try:
        restored = await asyncio.to_thread(_restore_snapshot)
        if restored:
            print("[vxparser-persistence] Local catalog hydrated before VXParser startup", flush=True)
    except Exception as exc:
        print(
            f"[vxparser-persistence] Restore unavailable; upstream refresh will be used "
            f"error={type(exc).__name__}",
            flush=True,
        )
    if _checkpoint_task is None or _checkpoint_task.done():
        _checkpoint_task = asyncio.create_task(
            _checkpoint_loop(), name="vxparser-catalog-persistence"
        )
