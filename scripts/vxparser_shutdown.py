"""Best-effort cleanup for VXParser child processes."""
from __future__ import annotations

from collections.abc import Iterable


def stop_processes(
    processes: Iterable[object],
    *,
    terminate_timeout: float = 5,
    kill_timeout: float = 2,
) -> list[str]:
    """Terminate, then kill if needed, each distinct started process.

    Returns cleanup errors instead of allowing shutdown cleanup to mask the
    exception (or normal exit) that caused the service to stop.
    """
    seen: set[int] = set()
    errors: list[str] = []

    for process in processes:
        if process is None or id(process) in seen:
            continue
        seen.add(id(process))

        try:
            if process.is_alive():
                process.terminate()
            process.join(timeout=terminate_timeout)
            if process.is_alive():
                process.kill()
                process.join(timeout=kill_timeout)
        except (AssertionError, OSError, ValueError) as exc:
            errors.append(f"{type(process).__name__}: {type(exc).__name__}: {exc}")

    return errors
