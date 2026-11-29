"""Redirect VXParser's package-local data directory to durable storage when configured."""
from __future__ import annotations

import os
import shutil
from pathlib import Path


def configure_data_directory(package_dir: str | Path, data_dir: str | Path | None) -> Path | None:
    """Move existing package data once, then link package_dir/data to data_dir.

    When data_dir is unset, leave upstream VXParser defaults untouched.
    Existing files at the destination always win over files in the package.
    """
    if not data_dir:
        return None

    package_root = Path(package_dir).resolve()
    package_data = package_root / "data"
    target = Path(data_dir).expanduser().resolve()

    if target == package_root or package_root in target.parents:
        raise ValueError("VX_PARSER_DATA_DIR must be outside the VXParser package directory")
    if target == package_data:
        raise ValueError("VX_PARSER_DATA_DIR cannot point to VXParser's package data directory")

    target.mkdir(parents=True, exist_ok=True)

    if package_data.is_symlink():
        current_target = package_data.resolve()
        if current_target != target:
            raise RuntimeError(
                f"VXParser data directory already links to {current_target}, not configured path {target}"
            )
        return target

    if package_data.exists():
        if not package_data.is_dir():
            raise RuntimeError(f"Expected VXParser data directory to be a directory: {package_data}")
        # Merge without overwriting durable state already present on the disk.
        shutil.copytree(
            package_data,
            target,
            dirs_exist_ok=True,
            copy_function=lambda src, dst: dst if Path(dst).exists() else shutil.copy2(src, dst),
        )
        shutil.rmtree(package_data)

    package_data.symlink_to(target, target_is_directory=True)
    return target


def configure_from_environment(package_dir: str | Path) -> Path | None:
    return configure_data_directory(package_dir, os.getenv("VX_PARSER_DATA_DIR"))
