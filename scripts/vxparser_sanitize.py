"""Remove upstream embedded account defaults before VXParser initialization."""
from __future__ import annotations

import re
from pathlib import Path


_SETTING_NAMES = ("serienstream_username", "serienstream_password")


def sanitize_embedded_credentials(common_file: Path) -> None:
    """Blank embedded s.to defaults before upstream check() can persist them.

    Fail closed if the expected settings rows are absent or ambiguous. This
    avoids silently starting an unreviewed upstream variant unchanged.
    """
    source = common_file.read_text(encoding="utf-8")
    updated = source

    for name in _SETTING_NAMES:
        pattern = re.compile(
            rf"(?m)^(\s*\('{re.escape(name)}',\s*'Hidden',\s*)'[^']*'(\s*,)"
        )
        updated, count = pattern.subn(r"\1''\2", updated)
        if count != 1:
            raise RuntimeError(
                f"Unsupported VXParser common.py: expected one {name} default, found {count}"
            )

    if updated != source:
        common_file.write_text(updated, encoding="utf-8")
