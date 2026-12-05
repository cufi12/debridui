"""Patch VXParser's Vavoo resolver for current HTTP request semantics."""
from __future__ import annotations

from pathlib import Path


def patch_vavoo_resolver(vavoo_file: Path) -> None:
    """Use the current Vavoo Android client identity and robust response handling.

    VXParser 1.5.0 ships an older MediaHubMX client identity/version. The
    current resolver expects the Android okhttp client identity and app
    version 3.1.21. requests calculates Content-Length from the actual JSON.
    """
    source = vavoo_file.read_text(encoding="utf-8")

    # Replace the obsolete desktop signature handshake with the current Android app ping.
    signature_marker = "def getWatchedSig():"
    signature_start = source.find(signature_marker)
    signature_end = source.find("\\ndef callApi(", signature_start)
    if signature_start < 0 or signature_end < 0:
        raise RuntimeError("Unsupported VXParser vavoo.py: watched-signature block not found")
    signature_replacement = '''def getWatchedSig():
    key = com.get_setting("wsignkey")
    if key:
        try:
            public_ip = com.get_public_ip()
            now = int(time.time() * 1000)
            cached = json.loads(json.loads(base64.b64decode(key.encode("utf-8")).decode("utf-8"))["data"])
            key_ip = cached.get("ips", [None])[0]
            key_ok = cached.get("app", {}).get("ok")
            valid = int(cached.get("validUntil", 0))
            if public_ip == key_ip and key_ok is True and valid > now:
                return key
        except Exception:
            pass

    current_time = int(time.time() * 1000)
    app_version = "3.1.21"
    unique_id = os.urandom(8).hex()
    headers = {
        "user-agent": "okhttp/4.11.0",
        "accept": "application/json",
        "content-type": "application/json; charset=utf-8",
        "accept-encoding": "gzip",
    }
    payload = {
        "token": "",
        "reason": "app-blur",
        "locale": "de",
        "theme": "dark",
        "metadata": {
            "device": {
                "type": "Handset",
                "brand": "google",
                "model": "Pixel",
                "name": "sdk_gphone64_arm64",
                "uniqueId": unique_id,
            },
            "os": {
                "name": "android",
                "version": "13",
                "abis": ["arm64-v8a", "armeabi-v7a", "armeabi"],
                "host": "android",
            },
            "app": {"platform": "android", "version": app_version},
            "version": {
                "package": "tv.vavoo.app",
                "binary": app_version,
                "js": app_version,
            },
        },
        "appFocusTime": 0,
        "playerActive": False,
        "playDuration": 0,
        "devMode": False,
        "hasAddon": True,
        "castConnected": False,
        "package": "tv.vavoo.app",
        "version": app_version,
        "process": "app",
        "firstAppStart": current_time,
        "lastAppStart": current_time,
        "ipLocation": "",
        "adblockEnabled": True,
        "proxy": {
            "supported": ["ss", "openvpn"],
            "engine": "ss",
            "ssVersion": 1,
            "enabled": True,
            "autoServer": True,
            "id": "de-fra",
        },
        "iap": {"supported": False},
    }
    try:
        response = requests.post(
            "https://www.vavoo.tv/api/app/ping",
            json=payload,
            headers=headers,
            timeout=(5, 15),
        )
        response.raise_for_status()
        result = response.json()
        signature = result.get("addonSig") if isinstance(result, dict) else None
        if isinstance(signature, str) and signature:
            com.set_setting("wsignkey", signature)
            return signature
        Logger(1, "[VAVOO] Android signature endpoint returned no addonSig")
    except (requests.RequestException, ValueError, TypeError) as exc:
        Logger(1, "[VAVOO] Android signature request failed (%s)" % type(exc).__name__)
    return None

'''
    if "https://www.vavoo.tv/api/app/ping" not in source:
        source = source[:signature_start] + signature_replacement + source[signature_end + 1 :]

    start = source.find("def resolve_link(link):")
    end = source.find("\ndef getLinks(", start)
    if start < 0 or end < 0:
        raise RuntimeError("Unsupported VXParser vavoo.py: resolve_link block not found")

    replacement = '''def resolve_link(link):
    _headers = {
        "user-agent": "okhttp/4.11.0",
        "accept": "application/json",
        "content-type": "application/json; charset=utf-8",
        "accept-encoding": "gzip",
        "mediahubmx-signature": getWatchedSig(),
    }
    _data = {"language": "de", "region": "AT", "url": link, "clientVersion": "3.1.21"}
    url = "https://vavoo.to/mediahubmx-resolve.json"
    try:
        response = requests.post(
            url,
            json=_data,
            headers=_headers,
            timeout=(5, 15),
        )
        response.raise_for_status()
        result = response.json()
        if isinstance(result, list) and result and isinstance(result[0], dict):
            resolved = result[0].get("url")
            return resolved if isinstance(resolved, str) and resolved.startswith(("http://", "https://")) else None
        if isinstance(result, dict):
            resolved = result.get("url")
            return resolved if isinstance(resolved, str) and resolved.startswith(("http://", "https://")) else None
        Logger(1, "[VAVOO] Resolver returned an unexpected response type")
        return None
    except requests.RequestException as exc:
        status = getattr(getattr(exc, "response", None), "status_code", None)
        Logger(1, "[VAVOO] Resolver request failed (HTTP %s, %s)" % (status or "network", type(exc).__name__))
        return None
    except (ValueError, TypeError, KeyError, IndexError) as exc:
        Logger(1, "[VAVOO] Resolver response could not be parsed (%s)" % type(exc).__name__)
        return None

'''
    updated = source[:start] + replacement + source[end + 1 :]
    if updated == source:
        raise RuntimeError("VXParser Vavoo resolver patch produced no change")
    if '"content-length": "115"' in updated:
        raise RuntimeError("VXParser Vavoo resolver still contains the stale fixed Content-Length")
    compile(updated, str(vavoo_file), "exec")
    vavoo_file.write_text(updated, encoding="utf-8")
