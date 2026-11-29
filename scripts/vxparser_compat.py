"""Patch the pinned upstream VxParser catalog iterator defensively."""
from __future__ import annotations

from pathlib import Path


_OLD = "        r = requests.post(\"https://vavoo.to/mediahubmx-catalog.json\", data=json.dumps(_data), headers=_headers).json()\n        nextCursor = r.get(\"nextCursor\")\n        items = r.get(\"items\")\n        for item in items:\n            if filter !=0 and \"LUXEMBOURG\" in item[\"name\"]: continue\n            channels.append(item)\n"
_NEW = "        r = None\n        last_error = \"catalog response did not contain an items list\"\n        for attempt in range(3):\n            try:\n                response = requests.post(\n                    \"https://vavoo.to/mediahubmx-catalog.json\",\n                    data=json.dumps(_data),\n                    headers=_headers,\n                    timeout=(5, 20),\n                )\n                response.raise_for_status()\n                payload = response.json()\n            except (requests.RequestException, ValueError) as exc:\n                last_error = f\"{type(exc).__name__}: {exc}\"\n            else:\n                if isinstance(payload, dict) and isinstance(payload.get(\"items\"), list):\n                    r = payload\n                    break\n                last_error = f\"unexpected catalog payload (HTTP {response.status_code})\"\n            if attempt < 2:\n                time.sleep(attempt + 1)\n        if r is None:\n            print(\n                f\"[vxparser] Vavoo catalog unavailable for group={group!r}; \"\n                f\"skipping this group after 3 attempts: {last_error}\",\n                flush=True,\n            )\n            return\n        nextCursor = r.get(\"nextCursor\")\n        items = r[\"items\"]\n        for item in items:\n            if filter !=0 and \"LUXEMBOURG\" in item[\"name\"]: continue\n            channels.append(item)\n"
def patch_vavoo_catalog(vavoo_file: str | Path) -> None:
    """Retry transient catalog errors and skip malformed groups, never iterate None."""
    path = Path(vavoo_file)
    source = path.read_text(encoding="utf-8")
    if _NEW in source:
        return
    count = source.count(_OLD)
    if count != 1:
        raise RuntimeError(
            f"Unsupported VXParser vavoo.py: expected exactly one catalog iterator, found {count}"
        )
    path.write_text(source.replace(_OLD, _NEW, 1), encoding="utf-8")
