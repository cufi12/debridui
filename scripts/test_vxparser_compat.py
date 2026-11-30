import tempfile
import unittest
from pathlib import Path

from vxparser_compat import patch_vavoo_auth, patch_vavoo_catalog, patch_vavoo_legacy_feed


class PatchVavooCatalogTests(unittest.TestCase):
    def test_patches_catalog_iteration_with_retry_and_validation(self):
        source = '''import requests, time, json
def sky_dbfill():
    def _getchannels(group, filter, cursor=0):
        r = requests.post("https://vavoo.to/vto-cluster/mediahubmx-catalog.json", data=json.dumps(_data), headers=_headers).json()
        nextCursor = r.get("nextCursor")
        items = r.get("items")
        for item in items:
            if filter !=0 and "LUXEMBOURG" in item["name"]: continue
            channels.append(item)
        if nextCursor: _getchannels(group, filter, nextCursor)
'''
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "vavoo.py"
            path.write_text(source, encoding="utf-8")
            patch_vavoo_catalog(path)
            patched = path.read_text(encoding="utf-8")
            self.assertIn("for attempt in range(3):", patched)
            self.assertIn('isinstance(candidate.get("items"), list)', patched)
            self.assertIn("skipping this group after both API generations", patched)
            self.assertIn("https://vavoo.to/mediahubmx-catalog.json", patched)
            self.assertIn("\"catalogId\": \"iptv\"", patched)
            self.assertIn("vto-cluster/mediahubmx-catalog.json", patched)
            patch_vavoo_catalog(path)
            self.assertEqual(path.read_text(encoding="utf-8"), patched)


    def test_patches_legacy_watched_signature_handshake(self):
        source = '''import requests
def getWatchedSig():
    _headers = {}
    _data = {"token":"legacy","reason":"player.enter"}
    req = requests.post('https://www.vavoo.tv/api/app/ping', json=_data, headers=_headers).json()
    sig = req.get("addonSig")
    return sig
'''
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "vavoo.py"
            path.write_text(source, encoding="utf-8")
            patch_vavoo_auth(path)
            patched = path.read_text(encoding="utf-8")
            self.assertIn("https://www.lokke.app/api/app/ping", patched)
            self.assertIn("addonSig_present=", patched)
            self.assertIn("json_keys=", patched)
            self.assertIn('"app.lokke.main"', patched)
            self.assertNotIn('"token":"legacy"', patched)
            patch_vavoo_auth(path)
            self.assertEqual(path.read_text(encoding="utf-8"), patched)

    def test_fails_closed_on_unknown_watched_signature_source(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "vavoo.py"
            path.write_text("def getWatchedSig(): return None\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "legacy watched-signature handshake"):
                patch_vavoo_auth(path)

    def test_fails_closed_on_unrecognized_upstream_source(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "vavoo.py"
            path.write_text("def sky_dbfill(): pass\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected exactly one"):
                patch_vavoo_catalog(path)


    def test_logs_only_aggregate_legacy_feed_counts(self):
        source = '''import json
def sky_dbfill():
    channel = json.loads(content)
'''
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "vavoo.py"
            path.write_text(source, encoding="utf-8")
            patch_vavoo_legacy_feed(path)
            patched = path.read_text(encoding="utf-8")
            self.assertIn("Vavoo legacy live feed items=", patched)
            self.assertNotIn("item['url']", patched)
            patch_vavoo_legacy_feed(path)
            self.assertEqual(path.read_text(encoding="utf-8"), patched)


if __name__ == "__main__":
    unittest.main()
