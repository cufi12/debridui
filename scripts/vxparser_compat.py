"""Patch the pinned upstream VxParser catalog iterator defensively."""
from __future__ import annotations

from pathlib import Path


_OLD = """        r = requests.post("https://vavoo.to/vto-cluster/mediahubmx-catalog.json", data=json.dumps(_data), headers=_headers).json()
        nextCursor = r.get("nextCursor")
        items = r.get("items")
        for item in items:
            if filter !=0 and "LUXEMBOURG" in item["name"]: continue
            channels.append(item)
        if nextCursor: _getchannels(group, filter, nextCursor)
"""
_NEW = """        payload = None
        last_error = "catalog response did not contain an items list"
        for attempt in range(3):
            try:
                response = requests.post(
                    "https://vavoo.to/vto-cluster/mediahubmx-catalog.json",
                    data=json.dumps(_data),
                    headers=_headers,
                    timeout=(5, 20),
                )
                response.raise_for_status()
                candidate = response.json()
                if isinstance(candidate, dict) and isinstance(candidate.get("items"), list):
                    payload = candidate
                    break
                last_error = f"unexpected catalog payload (HTTP {response.status_code})"
            except (requests.RequestException, ValueError) as exc:
                last_error = f"{type(exc).__name__}: {exc}"
            if attempt < 2:
                time.sleep(attempt + 1)
        if payload is None:
            print(
                f"[vxparser] Vavoo catalog unavailable for group={group!r}; "
                f"skipping this group after 3 attempts: {last_error}",
                flush=True,
            )
            return
        nextCursor = payload.get("nextCursor")
        items = payload["items"]
        for item in items:
            if filter !=0 and "LUXEMBOURG" in item["name"]: continue
            channels.append(item)
        if nextCursor: _getchannels(group, filter, nextCursor)
"""


def patch_vavoo_catalog(vavoo_file: str | Path) -> None:
    """Retry transient catalog errors and skip malformed groups, never iterate None."""
    path = Path(vavoo_file)
    source = path.read_text(encoding="utf-8")
    if _NEW in source:
        return
    count = source.count(_OLD)
    if count != 1:
        raise RuntimeError(
            f"Unsupported VXParser vavoo.py: expected exactly one vto catalog iterator, found {count}"
        )
    path.write_text(source.replace(_OLD, _NEW, 1), encoding="utf-8")
