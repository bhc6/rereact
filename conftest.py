"""Make tmp_path work where the system temp directory is not writable.

Some sandboxes deny writes to %TEMP%, which makes every tmp_path test error
during setup. This runs before pytest's tmpdir plugin reads the env var, which
a plain import in conftest.py does not.
"""

from __future__ import annotations

import getpass
import os
import tempfile
from pathlib import Path

_ROOT = Path(__file__).resolve().parent


def _usable(root: Path) -> bool:
    """Can pytest actually build a numbered temp dir under ``root``?

    Writing a probe file is not enough: pytest also scandirs the shared
    ``pytest-of-<user>`` directory, and some sandboxes allow the write but
    deny the listing. Check the operation that actually fails.
    """
    try:
        root.mkdir(parents=True, exist_ok=True)
        shared = root / f"pytest-of-{getpass.getuser()}"
        shared.mkdir(exist_ok=True)
        list(os.scandir(shared))
        probe = shared / ".probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        return True
    except (OSError, KeyError):
        return False


def pytest_configure(config) -> None:  # noqa: ARG001
    if os.environ.get("PYTEST_DEBUG_TEMPROOT"):
        return
    if _usable(Path(tempfile.gettempdir())):
        return
    fallback = _ROOT / ".pytest-tmp"
    fallback.mkdir(parents=True, exist_ok=True)
    os.environ["PYTEST_DEBUG_TEMPROOT"] = str(fallback)
