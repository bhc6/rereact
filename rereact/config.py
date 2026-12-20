"""Load a ``.env`` file without adding a dependency.

Deliberately minimal: parse ``KEY=value`` lines, never log a value, and never
overwrite a variable that is already set in the environment.
"""

from __future__ import annotations

import os
from pathlib import Path


def load_dotenv(path: str | Path = ".env", *, override: bool = False) -> dict[str, str]:
    """Read ``path`` into ``os.environ``. Returns the names that were set.

    Values are not returned or logged anywhere -- only the keys, so a caller
    can report what was loaded without leaking a token into a terminal
    transcript or a CI log.
    """
    target = Path(path)
    loaded: dict[str, str] = {}
    if not target.exists():
        return loaded

    for raw in target.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if key.startswith("export "):
            key = key[len("export ") :].strip()
        if not key:
            continue
        value = value.strip().strip('"').strip("'")
        if override or key not in os.environ:
            os.environ[key] = value
        loaded[key] = "set"
    return loaded


def require(*names: str) -> None:
    """Raise if any of ``names`` is missing from the environment."""
    missing = [n for n in names if not os.environ.get(n)]
    if missing:
        raise RuntimeError(
            f"missing environment variable(s): {', '.join(missing)}. "
            "Copy .env.example to .env and fill it in."
        )
