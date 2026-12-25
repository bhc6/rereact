import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "examples"))
from repo_score import ARMS, compare_nodes, progress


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


def test_missing_pi_search_dependency_invalidates_the_comparison(tmp_path):
    path = tmp_path / "pi.jsonl"
    result = {"content": [{"type": "text", "text": "ripgrep (rg) is not available and could not be downloaded"}]}
    event = dict(type="tool_execution_end", toolName="grep", toolCallId="1", isError=True, result=result)
    path.write_text(json.dumps(event), encoding="utf8")
    with pytest.raises(RuntimeError, match="ripgrep unavailable"):
        progress(path, True, tmp_path, set())


def test_node_comparison_separates_participation_from_paired_gains():
    def report(enabled):
        rows = []
        for index in range(3):
            item = dict(resolved=index == 0 or enabled and index == 1, bytes=1, tokens=8,
                        openedPeer=enabled and index != 1, revisitedPeer=enabled and index == 2)
            rows.append(dict(id=str(index), baseline={}, reference={}, **dict.fromkeys(ARMS, item)))
        return dict(protocol={"liveNodes": {"calls": 32}} if enabled else {}, rows=rows,
                    scorer="score", validator="validate")

    control, treatment = report(False), report(True)
    result = compare_nodes(control, treatment)["pi-rr"]
    assert (result["wins"], result["losses"]) == (1, 0)
    assert result["on"] == dict(tasks=3, resolved=2, incorrectPatches=1, opened=2,
                                revisited=1, resolvedAfterOpen=1, tokens=24)
    with pytest.raises(ValueError, match="protocols"):
        compare_nodes(control, dict(treatment, protocol={**treatment["protocol"], "timeout": 999}))
    with pytest.raises(ValueError, match="unique"):
        compare_nodes(dict(control, rows=control["rows"] * 2), dict(treatment, rows=treatment["rows"] * 2))
    with pytest.raises(ValueError, match="Mismatched"):
        compare_nodes(control, dict(treatment, rows=treatment["rows"][::-1]))
