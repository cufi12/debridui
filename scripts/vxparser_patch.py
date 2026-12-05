"""Patch VXParser's Vavoo resolver for current HTTP request semantics."""
from __future__ import annotations

import re
from pathlib import Path


def patch_vavoo_resolver(vavoo_file: Path) -> None:
    """Remove the stale fixed Content-Length and validate resolver responses.

    VXParser 1.5.0 hard-codes Content-Length: 115 even though the JSON body
    contains a variable-length channel URL. Proxies/CDNs can reject the
    truncated request with HTTP 400; indexing the error response at [0]
    then raises KeyError: 0. Let requests calculate Content-Length and handle
    list/dict/error responses without crashing the FastAPI live endpoint.
    """
    source = vavoo_file.read_text(encoding="utf-8")
    start = source.find("def resolve_link(link):")
    end = source.find("\ndef getLinks(", start)
    if start < 0 or end < 0:
        raise RuntimeError("Unsupported VXParser vavoo.py: resolve_link block not found")

    replacement = '''def resolve_link(link):
    _headers = {
        "user-agent": "MediaHubMX/2",
        "accept": "application/json",
        "content-type": "application/json; charset=utf-8",
        "accept-encoding": "gzip",
        "mediahubmx-signature": getWatchedSig(),
    }
    _data = {"language": "de", "region": "AT", "url": link, "clientVersion": "3.0.2"}
    url = "https://vavoo.to/mediahubmx-resolve.json"
    try:
        response = requests.post(
            url,
            data=json.dumps(_data),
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
