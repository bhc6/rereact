import shutil
from pathlib import Path

import pytest

from examples.repo_dependency_audit import audit

PARSER = Path(__file__).resolve().parents[1] / "native/node_modules/@lezer/python"


@pytest.mark.skipif(not shutil.which("node") or not PARSER.is_dir(),
                    reason="Node and the native npm packages are required for the Python parser")
def test_remote_import_is_visible_only_with_binding(tmp_path):
    (tmp_path / "caller.py").write_text(
        "from .convert import encode\n" + "\n" * 120
        + "def render(value):\n    return encode(value)\n", encoding="utf8")
    (tmp_path / "convert.py").write_text(
        "raise AssertionError('do not import this file')\n"
        "def encode(data: str, flag=False) -> bytes:\n    return data.encode()\n", encoding="utf8")
    stats = audit(tmp_path)
    assert stats["direct_calls"] == stats["parsed_headers"] == stats["simple_calls"] == 1
    assert stats["definition_only"] == stats["same_96_line_window_possible"] == 0
    assert stats["with_import"] == 1
