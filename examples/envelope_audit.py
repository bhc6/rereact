"""Replay the frozen scorer with a single iterator-consumption correction."""
import sys
from pathlib import Path
from unittest.mock import patch

from examples import envelope_study as frozen

original = frozen.summary


def summary(ids):
    return original(list(ids))


if __name__ == "__main__":
    with patch.object(frozen, "summary", summary):
        frozen.score(Path(sys.argv[1]))
