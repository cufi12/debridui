"""Patch VXParser's Vavoo resolver using the current MediaHubMX request contract."""
from __future__ import annotations

from pathlib import Path


def patch_vavoo_resolver(vavoo_file: Path) -> None:
    """Keep VXParser's upstream signature handshake and correct the resolve client.

    Current working Vavoo extractors use MediaHubMX/2 and clientVersion 3.0.2.
    The signature handshake is deliberately left untouched: upstream VXParser
    obtains its watched signature from lokke.app and caches it by public IP.
    """
    source = vavoo_file.read_text(encoding="utf-8")

    if "def getWatchedSig():" not in source or "\ndef callApi(" not in source:
        raise RuntimeError("Unsupported VXParser vavoo.py: watched-signature block not found")

    start = source.find("def resolve_link(link):")
    end = source.find("\ndef getLinks(", start)
    if start < 0 or end < 0:
        raise RuntimeError("Unsupported VXParser vavoo.py: resolve_link block not found")

    replacement = '''def resolve_link(link):
    signature = getWatchedSig()
    if not signature:
        Logger(1, "[VAVOO] No watched signature available for resolver")
        return None
    _headers = {
        "user-agent": "MediaHubMX/2",
        "accept": "application/json",
        "content-type": "application/json; charset=utf-8",
        "accept-encoding": "gzip",
        "mediahubmx-signature": signature,
    }
    _data = {"language": "de", "region": "AT", "url": link, "clientVersion": "3.0.2"}
    url = "https://vavoo.to/vto-cluster/mediahubmx-resolve.json"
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
            if not resolved and isinstance(result.get("data"), dict):
                resolved = result["data"].get("url")
            return resolved if isinstance(resolved, str) and resolved.startswith(("http://", "https://")) else None
        Logger(1, "[VAVOO] Resolver returned an unexpected response type")
        return None
    except requests.RequestException as exc:
        response = getattr(exc, "response", None)
        status = getattr(response, "status_code", None)
        body = " ".join((getattr(response, "text", "") or "").split())[:180]
        Logger(1, "[VAVOO] Resolver request failed (HTTP %s, %s): %s" % (
            status or "network", type(exc).__name__, body or "no response body"
        ))
        return None
    except (ValueError, TypeError, KeyError, IndexError) as exc:
        Logger(1, "[VAVOO] Resolver response could not be parsed (%s)" % type(exc).__name__)
        return None

'''
    updated = source[:start] + replacement + source[end + 1 :]
    if updated == source:
        raise RuntimeError("VXParser Vavoo resolver patch produced no change")
    if '"user-agent": "okhttp/4.11.0"' in replacement:
        raise RuntimeError("Resolver must identify as MediaHubMX/2, not okhttp")
    if '"clientVersion": "3.1.21"' in updated:
        raise RuntimeError("VXParser resolver still contains the unsupported clientVersion")
    compile(updated, str(vavoo_file), "exec")
    vavoo_file.write_text(updated, encoding="utf-8")
