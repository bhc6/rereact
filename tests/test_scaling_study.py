import json

import pytest

from examples.paired_audit import measure, stages
from examples.repo_ranges import changed_lines, sealed_ranges
from examples.scaling_queue import groups, validate
from examples.scaling_score import select
from examples.scaling_study import ARMS, sha, summarize


def test_postscore_coverage_tracks_original_lines_and_refuses_changed_inputs(tmp_path):
    patch = "--- a/lib.py\n+++ b/lib.py\n@@ -9,2 +9,3 @@\n context\n-old\n+new\n+extra\n"
    assert changed_lines(patch) == {("lib.py", 10)}
    pytest.importorskip("duckdb")
    (tmp_path / "seal.json").write_text("{}")
    (tmp_path / "summary.json").write_text(json.dumps({"seal": "different"}))
    with pytest.raises(ValueError, match="Sealed inputs"):
        sealed_ranges(tmp_path)


@pytest.mark.parametrize("pi", [False, True])
def test_output_limit_is_not_a_host_crash_or_an_empty_answer(tmp_path, pi):
    transcript = tmp_path / "trace.jsonl"
    terminal = (dict(type="message_end", message=dict(role="assistant", stopReason="length")) if pi
                else dict(type="final", reason=dict(kind="max-tokens")))
    transcript.write_text(json.dumps(terminal))
    row = dict(arm="pi-rr" if pi else "dsh-rr", cap=dict(tokens=100, tools=5, ms=2000), tokens=90,
               actions=0, ms=100, delivered=False, changed=[], reviews=[], status=0 if pi else 1, timeout=False)
    counts = measure(row, transcript)
    assert counts["stop_output_limit"] == 1
    assert counts["stop_host_error"] == counts["stop_no_patch"] == 0
    assert measure(dict(row, exhausted="tokens"), transcript)["stop_tokens"] == 1
    assert measure(dict(row, timeout=True), transcript)["stop_timeout"] == 1
    transcript.write_text(json.dumps(terminal) + "\n" + json.dumps(
        dict(type="message_end", message=dict(role="assistant", stopReason="stop")) if pi
        else dict(type="final", reason=dict(kind="error"))))
    assert measure(row, transcript)["stop_no_patch" if pi else "stop_host_error"] == 1


@pytest.mark.parametrize("pi", [False, True])
def test_read_errors_are_partitioned_without_treating_source_text_as_errors(tmp_path, pi):
    path = tmp_path / "events.jsonl"
    messages = ["Outside trial scope", "File not found", "Error: invalid arguments: limit must be less than or equal to 9",
                "EISDIR", "Unknown failure", "File not found"]
    records = []
    for index, message in enumerate(messages):
        failed = index < len(messages) - 1
        if pi:
            records.extend([dict(type="tool_execution_start", toolName="read", toolCallId=index),
                            dict(type="tool_execution_end", toolCallId=index, isError=failed,
                                 result=dict(content=[dict(text=message)]))])
        else:
            records.extend([dict(type="tool_call", tool="read", callId=index),
                            dict(type="tool_result", callId=index, status="error" if failed else "completed",
                                 result=message)])
    path.write_text("\n".join(map(json.dumps, records)))
    counts = stages(path, pi)
    assert counts["failed_read"] == 5
    for category in ["scope", "missing", "limit", "directory", "other"]:
        assert counts["read_failure_" + category] == 1


def test_budget_repeated_trials_have_same_aggregate_caps():
    samples = {"hosts": ["pi"], "arms": ARMS, "ceilings": {"pi": dict(tokens=100, tools=3, ms=1000)}}
    for multiplier in [1, 2, 4, 8]:
        first = groups(samples, multiplier, 0)
        assert first["pi-repeat"]["tools"] * multiplier == first["pi-rr"]["tools"]
        assert first["pi-repeat"]["tokens"] * multiplier == first["pi-rr"]["tokens"]
        assert first["pi-repeat"]["ms"] * multiplier == first["pi-rr"]["ms"]
        assert list(groups(samples, multiplier, 1)) == ["pi-repeat"]


def test_majority_does_not_use_hidden_verdicts():
    items = [dict(patch=patch, delivered=True, tokens=8, actions=1, ms=20) for patch in ["a", "b", "b"]]
    result = select(items)
    assert result["patch"] == "b"
    assert result["tokens"] == 24 and result["ms"] == 60
    items[-1]["delivered"] = False
    assert select(items)["patch"] == "a"


def test_paired_summary_rejects_duplicates_and_counts_incorrect_delivery():
    rows = [dict(id="task", rr=dict(passed=True, delivered=True, tokens=7, ms=1),
                 native=dict(passed=False, delivered=True, tokens=2, ms=1))]
    report = summarize(rows, ["rr", "native"])
    assert report["arms"]["native"]["wrong_delivery"] == 1
    assert report["arms"]["native"]["tokens_per_success"] is None
    assert report["comparisons"]["native"]["paired_bootstrap_95_pp"] == [100, 100]
    with pytest.raises(ValueError):
        summarize(rows * 2, ["rr", "native"])


def test_frozen_inputs_cannot_change(tmp_path):
    public = tmp_path / "public.json"
    public.write_text("[]")
    (tmp_path / "registration.json").write_text(json.dumps(dict(input=sha(public), files={})))
    validate(tmp_path)
    public.write_text("[{}]")
    with pytest.raises(ValueError):
        validate(tmp_path)
