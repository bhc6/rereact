import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "examples"))
from repo_score import progress


@pytest.mark.parametrize("pi,hit", [(False, "Found 1 match\n\npkg/src.rs\nLine 3: item"),
                                     (True, "src.rs:3: item")])
@pytest.mark.parametrize("outcome", ["empty", "error", "match"])
def test_completed_search_and_search_evidence_are_distinct(tmp_path, pi, hit, outcome):
    output = "No matches found" if outcome == "empty" else hit
    failed = outcome == "error"
    if pi:
        events = [
            dict(type="tool_execution_start", toolName="grep", toolCallId="1", args={}),
            dict(type="tool_execution_end", toolName="grep", toolCallId="1", isError=failed,
                 result={"content": [{"type": "text", "text": output}]}),
        ]
    else:
        events = [
            dict(type="tool_call", tool="grep", callId="1", input={}),
            dict(type="tool_result", callId="1", status="error" if failed else "completed", result=output),
        ]
    path = tmp_path / "log.jsonl"
    path.write_text("\n".join(map(json.dumps, events)), encoding="utf8")
    result = progress(path, pi, tmp_path, set())
    assert result["searchHit"] == (outcome == "match")
    assert result["completed"] == ([] if failed else ["grep"])
