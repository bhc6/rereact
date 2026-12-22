import json
import subprocess
import sys
from pathlib import Path

import pytest

pytest.importorskip("duckdb")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "examples"))
from swe_generalization import RUNNER, count_cases


def test_identity_and_outcome_must_be_unique():
    node = "example.py::test_ok"
    for entries, outcomes in [([], ["passed"]), ([node, node], ["passed"]),
                              ([node], ["passed", "failed"]), ([node], ["skipped"])]:
        result = {"collected": {"test_ok": entries}, "outcomes": {node: outcomes}}
        assert count_cases(result, ["test_ok"], "passed") == 0


def test_select_only_requested_tests_and_reject_ambiguous_names(tmp_path):
    for filename in ("one.py", "two.py"):
        (tmp_path / filename).write_text("def test_same(): pass\ndef test_bad(): assert False\n"
                                         "def test_other(): assert False\n", encoding="utf8")
    cases = ["test_same", "two.py::test_bad"]
    (tmp_path / "input.json").write_text(json.dumps(cases), encoding="utf8")
    result = subprocess.run([sys.executable, "-c", RUNNER, "input.json", "out.json", "one.py", "two.py"], cwd=tmp_path)
    assert result.returncode == 1
    observed = json.loads((tmp_path / "out.json").read_bytes())
    assert count_cases(observed, cases, "passed") == 0
    assert count_cases(observed, cases, "failed") == 1
    assert len(observed["outcomes"]) == 3
