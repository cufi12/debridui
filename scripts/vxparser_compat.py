"""Patch the pinned upstream VxParser catalog iterator defensively."""
from __future__ import annotations

from pathlib import Path
import re


_OLD = """        r = requests.post("https://vavoo.to/vto-cluster/mediahubmx-catalog.json", data=json.dumps(_data), headers=_headers).json()
        nextCursor = r.get("nextCursor")
        items = r.get("items")
        for item in items:
            if filter !=0 and "LUXEMBOURG" in item["name"]: continue
            channels.append(item)
        if nextCursor: _getchannels(group, filter, nextCursor)
"""
_NEW = """        _legacy_feed_count = cur1.execute("SELECT COUNT(*) AS n FROM channel WHERE url IS NOT NULL AND url != ''").fetchone()["n"]
        if _legacy_feed_count:
            print(f"[vxparser] Legacy live feed has {_legacy_feed_count} entries; skipping failing HLS catalog requests", flush=True)
            return
        payload = None
        last_error = "catalog response did not contain an items list"
        # VXParser 1.4.8 used the vto-cluster catalog, while current upstream
        # has returned to the legacy IPTV catalog. Try both API generations;
        # never turn an HTTP error page into an empty/invalid playlist.
        catalog_requests = [
            ("https://vavoo.to/vto-cluster/mediahubmx-catalog.json", _data),
            ("https://vavoo.to/mediahubmx-catalog.json", {
                **_data, "catalogId": "iptv", "id": "iptv"
            }),
        ]
        for endpoint, catalog_data in catalog_requests:
            for attempt in range(3):
                try:
                    response = requests.post(
                        endpoint,
                        data=json.dumps(catalog_data),
                        headers=_headers,
                        timeout=(5, 20),
                    )
                    from urllib.parse import urlsplit
                    print(
                        f"[vxparser] Vavoo catalog request host={urlsplit(endpoint).hostname} "
                        f"path={urlsplit(endpoint).path} group={group!r} attempt={attempt + 1} "
                        f"catalogId={catalog_data.get('catalogId')!r} id={catalog_data.get('id')!r} "
                        f"language={catalog_data.get('language')!r} region={catalog_data.get('region')!r} "
                        f"cursor_type={type(catalog_data.get('cursor')).__name__} "
                        f"payload_keys={sorted(catalog_data.keys())}",
                        flush=True,
                    )
                    _safe_error = ""
                    if response.status_code >= 400:
                        try:
                            _error_json = response.json()
                            if isinstance(_error_json, dict):
                                _parts = []
                                for _key in ("code", "error", "message"):
                                    _value = _error_json.get(_key)
                                    if isinstance(_value, (str, int)) and re.fullmatch(r"[A-Za-z0-9 _.-]{1,80}", str(_value)):
                                        _parts.append(f"{_key}={str(_value)!r}")
                                _safe_error = " ".join(_parts)
                        except ValueError:
                            pass
                    print(
                        f"[vxparser] Vavoo catalog response status={response.status_code} "
                        f"content_type={response.headers.get('content-type', '')!r} "
                        f"content_length={response.headers.get('content-length', '')!r} "
                        f"server={response.headers.get('server', '')!r} "
                        f"cf_ray={response.headers.get('cf-ray', '')!r} "
                        f"safe_error={_safe_error!r}",
                        flush=True,
                    )
                    response.raise_for_status()
                    candidate = response.json()
                    if isinstance(candidate, dict) and isinstance(candidate.get("items"), list):
                        payload = candidate
                        print(
                            f"[vxparser] Vavoo catalog ok group={group!r} "
                            f"endpoint={endpoint.rsplit('/', 1)[-1]} items={len(candidate['items'])}",
                            flush=True,
                        )
                        break
                    last_error = f"unexpected catalog payload (HTTP {response.status_code})"
                except (requests.RequestException, ValueError) as exc:
                    last_error = f"{type(exc).__name__}: {exc}"
                if attempt < 2:
                    time.sleep(attempt + 1)
            if payload is not None:
                break
            print(
                f"[vxparser] Vavoo catalog endpoint failed group={group!r} "
                f"endpoint={endpoint.rsplit('/', 1)[-1]}: {last_error}",
                flush=True,
            )
        if payload is None:
            print(
                f"[vxparser] Vavoo catalog unavailable for group={group!r}; "
                f"skipping this group after both API generations: {last_error}",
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


_AUTH_PATTERN = re.compile(
    r'    _data = \{"token":.*?\n'
    r"    req = requests\.post\('https://www\.vavoo\.tv/api/app/ping', "
    r'json=_data, headers=_headers\)\.json\(\)',
    re.DOTALL,
)
_AUTH_REPLACEMENT = '''    _data = {"token":"","reason":"boot","locale":"de","theme":"dark","metadata":{"device":{"type":"desktop","uniqueId":""},"os":{"name":"win32","version":"Windows 10 Education","abis":["x64"],"host":"DESKTOP-JN65HTI"},"app":{"platform":"electron"},"version":{"package":"app.lokke.main","binary":"1.0.19","js":"1.0.19"}},"appFocusTime":173,"playerActive":False,"playDuration":0,"devMode":True,"hasAddon":True,"castConnected":False,"package":"app.lokke.main","version":"1.0.19","process":"app","firstAppStart":1770751158625,"lastAppStart":1770751158625,"ipLocation":0,"adblockEnabled":True,"proxy":{"supported":["ss"],"engine":"cu","enabled":False,"autoServer":True,"id":0},"iap":{"supported":False}}
    _auth_response = requests.post('https://www.lokke.app/api/app/ping', json=_data, headers=_headers, timeout=(5, 20))
    try:
        _auth_payload = _auth_response.json()
    except ValueError:
        _auth_payload = {}
    print(
        f"[vxparser] Vavoo auth handshake host=lokke.app status={_auth_response.status_code} "
        f"json_keys={sorted(_auth_payload.keys()) if isinstance(_auth_payload, dict) else []} "
        f"addonSig_present={bool(_auth_payload.get('addonSig')) if isinstance(_auth_payload, dict) else False}",
        flush=True,
    )
    req = _auth_payload'''


def patch_vavoo_auth(vavoo_file: str | Path) -> None:
    """Use the current Vavoo/Lokke watched-signature handshake for catalog and stream requests."""
    path = Path(vavoo_file)
    source = path.read_text(encoding="utf-8")
    if "https://www.lokke.app/api/app/ping" in source and '"app.lokke.main"' in source:
        return
    matches = list(_AUTH_PATTERN.finditer(source))
    if len(matches) != 1:
        raise RuntimeError(
            f"Unsupported VXParser vavoo.py: expected exactly one legacy watched-signature handshake, found {len(matches)}"
        )
    path.write_text(_AUTH_PATTERN.sub(_AUTH_REPLACEMENT, source, count=1), encoding="utf-8")


_LEGACY_FEED_OLD = "    channel = json.loads(content)\n"
_LEGACY_FEED_NEW = """    channel = json.loads(content)
    _feed_count = len(channel) if isinstance(channel, list) else 0
    _feed_url_count = sum(1 for _item in channel if isinstance(_item, dict) and _item.get("url")) if isinstance(channel, list) else 0
    _feed_groups = sorted({str(_item.get("group", "")) for _item in channel if isinstance(_item, dict) and _item.get("group")}) if isinstance(channel, list) else []
    print(
        f"[vxparser] Vavoo legacy live feed items={_feed_count} urls={_feed_url_count} groups={len(_feed_groups)}",
        flush=True,
    )
"""


def patch_vavoo_legacy_feed(vavoo_file: str | Path) -> None:
    """Log only aggregate counts from the legacy live feed, never channel URLs."""
    path = Path(vavoo_file)
    source = path.read_text(encoding="utf-8")
    if "[vxparser] Vavoo legacy live feed items=" in source:
        return
    count = source.count(_LEGACY_FEED_OLD)
    if count != 1:
        raise RuntimeError(
            f"Unsupported VXParser vavoo.py: expected exactly one legacy live feed parser, found {count}"
        )
    path.write_text(source.replace(_LEGACY_FEED_OLD, _LEGACY_FEED_NEW, 1), encoding="utf-8")
