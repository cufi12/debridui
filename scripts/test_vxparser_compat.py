import tempfile
import unittest
from pathlib import Path

from vxparser_compat import patch_vavoo_catalog
from vxparser_patch import patch_vavoo_resolver


class PatchVavooCatalogTests(unittest.TestCase):
    def test_patches_catalog_iteration_with_retry_and_validation(self):
        source = '''import requests, time, json
class Auth:
    def getAuthSignature(self, vec):
        req = requests.post('https://www.vavoo.tv/api/box/ping2', data=vec).json()
def sky_dbfill():
    def _getchannels(group, filter, cursor=0):
        r = requests.post("https://vavoo.to/mediahubmx-catalog.json", data=json.dumps(_data), headers=_headers).json()
        nextCursor = r.get("nextCursor")
        items = r.get("items")
        for item in items:
            if filter !=0 and "LUXEMBOURG" in item["name"]: continue
            channels.append(item)
'''
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "vavoo.py"
            path.write_text(source, encoding="utf-8")
            patch_vavoo_catalog(path)
            patched = path.read_text(encoding="utf-8")
            self.assertIn("for attempt in range(3):", patched)
            self.assertIn('isinstance(payload.get("items"), list)', patched)
            self.assertIn("skipping this group after 3 attempts", patched)
            self.assertIn("Vavoo signature endpoint status=", patched)
            self.assertIn("timeout=(5, 20)", patched)
            patch_vavoo_catalog(path)
            self.assertEqual(path.read_text(encoding="utf-8"), patched)

    def test_keeps_upstream_signature_and_uses_current_resolver_contract(self):
        source = """import requests
def getWatchedSig():
    return "upstream-lokke-signature"
def callApi(action, params):
    return None
def resolve_link(link):
    return "legacy"
def getLinks(action, params):
    return []
"""
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "vavoo.py"
            path.write_text(source, encoding="utf-8")
            patch_vavoo_resolver(path)
            patched = path.read_text(encoding="utf-8")
            self.assertIn("upstream-lokke-signature", patched)
            self.assertIn('"user-agent": "MediaHubMX/2"', patched)
            self.assertIn('"clientVersion": "3.0.2"', patched)
            self.assertIn('https://vavoo.to/vto-cluster/mediahubmx-resolve.json', patched)
            self.assertNotIn('https://vavoo.to/mediahubmx-resolve.json', patched)
            self.assertNotIn('"clientVersion": "3.1.21"', patched)
            self.assertIn('getattr(response, "text", "")', patched)
            compile(patched, str(path), "exec")

    def test_fails_closed_on_unrecognized_upstream_source(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "vavoo.py"
            path.write_text("def sky_dbfill(): pass\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected exactly one"):
                patch_vavoo_catalog(path)


if __name__ == "__main__":
    unittest.main()
