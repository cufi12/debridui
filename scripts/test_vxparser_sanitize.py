import tempfile
import unittest
from pathlib import Path

from vxparser_sanitize import sanitize_embedded_credentials


class SanitizeEmbeddedCredentialsTests(unittest.TestCase):
    def test_blanks_embedded_defaults_before_initialization(self):
        source = """settings = [
        ('serienstream_username', 'Hidden', 'embedded-user', '', '', 'text', ''),
        ('serienstream_password', 'Hidden', 'embedded-password', '', '', 'text', ''),
        ('unrelated_setting', 'Main', 'keep-me', '', '', 'text', ''),
    ]
"""
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "common.py"
            path.write_text(source, encoding="utf-8")
            sanitize_embedded_credentials(path)
            result = path.read_text(encoding="utf-8")

        self.assertIn("('serienstream_username', 'Hidden', '',", result)
        self.assertIn("('serienstream_password', 'Hidden', '',", result)
        self.assertIn("('unrelated_setting', 'Main', 'keep-me',", result)
        self.assertNotIn("embedded-user", result)
        self.assertNotIn("embedded-password", result)

    def test_fails_closed_when_expected_setting_is_missing(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "common.py"
            path.write_text(
                "settings = [\\n"
                "    ('serienstream_username', 'Hidden', '', '', '', 'text', ''),\\n"
                "]\\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "serienstream_password"):
                sanitize_embedded_credentials(path)


if __name__ == "__main__":
    unittest.main()
