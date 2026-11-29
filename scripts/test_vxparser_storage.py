import tempfile
import unittest
from pathlib import Path

from vxparser_storage import configure_data_directory


class ConfigureDataDirectoryTests(unittest.TestCase):
    def test_unset_path_keeps_upstream_default_untouched(self):
        with tempfile.TemporaryDirectory() as temp:
            package = Path(temp) / "site-packages" / "vxparser"
            package.mkdir(parents=True)
            original = package / "data"
            original.mkdir()
            (original / "live.db").write_text("existing")

            self.assertIsNone(configure_data_directory(package, None))
            self.assertTrue(original.is_dir())
            self.assertEqual((original / "live.db").read_text(), "existing")

    def test_moves_existing_data_and_links_package_path(self):
        with tempfile.TemporaryDirectory() as temp:
            package = Path(temp) / "site-packages" / "vxparser"
            original = package / "data"
            (original / "cache").mkdir(parents=True)
            (original / "live.db").write_text("sqlite")
            (original / "cache" / "playlist.m3u").write_text("#EXTM3U")
            target = Path(temp) / "persistent" / "vxparser"

            result = configure_data_directory(package, target)

            self.assertEqual(result, target.resolve())
            self.assertTrue(original.is_symlink())
            self.assertEqual(original.resolve(), target.resolve())
            self.assertEqual((target / "live.db").read_text(), "sqlite")
            self.assertEqual((target / "cache" / "playlist.m3u").read_text(), "#EXTM3U")

    def test_existing_persistent_files_are_not_overwritten(self):
        with tempfile.TemporaryDirectory() as temp:
            package = Path(temp) / "vxparser"
            (package / "data").mkdir(parents=True)
            (package / "data" / "live.db").write_text("old package copy")
            target = Path(temp) / "disk"
            target.mkdir()
            (target / "live.db").write_text("durable copy")

            configure_data_directory(package, target)

            self.assertEqual((target / "live.db").read_text(), "durable copy")

    def test_rejects_target_inside_package(self):
        with tempfile.TemporaryDirectory() as temp:
            package = Path(temp) / "vxparser"
            package.mkdir()
            with self.assertRaises(ValueError):
                configure_data_directory(package, package / "persistent")


if __name__ == "__main__":
    unittest.main()
