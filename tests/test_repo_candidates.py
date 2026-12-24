import json

import pytest

from examples.repo_candidates import materialize, sealed
from examples.swe_flask import digest


def test_candidate_reconstruction_preserves_doc_and_does_not_reapply_signature_filter():
    before = '    def method(self, arg):\n        """original"""\n        return arg'
    source = "class Worker:\n" + before + "\n"
    candidate = "def method(self, value):\n    return value.strip()"
    entry = {"before": before, "function": candidate, "line": 2, "path": "src/worker.py"}
    expected = source.replace("arg", "value").replace("return value", "return value.strip()")
    assert materialize(source, entry) == expected
    assert materialize(source, dict(entry, line=1)) is None
    assert materialize(source + source, entry) is None
    for invalid in [candidate + "\nother()", candidate.replace("method", "other"), "@other\n" + candidate,
                    "def method(", "NONE"]:
        assert materialize(source, dict(entry, function=invalid)) is None


def test_modified_generation_never_reaches_scoring(tmp_path):
    runs = tmp_path / "runs"
    runs.mkdir()
    protocol = runs / "protocol.json"
    protocol.write_text("{}")
    events = runs / "events.json"
    events.write_text("[]")
    (runs / "audit.json").write_text(json.dumps({"events": digest(events), "protocol": digest(protocol)}))
    events.write_text("[{}]")
    with pytest.raises(AssertionError):
        sealed(tmp_path)
