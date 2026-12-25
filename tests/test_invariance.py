import re

import pytest

from examples.invariance_data import corpus


def test_counterfactuals_have_distinct_answers_and_equal_length_notes():
    items = list(corpus())
    assert len(items) == 528
    for (a, la), (b, lb) in zip(items[::2], items[1::2], strict=True):
        assert a["rows"] == b["rows"] and a["table"] == b["table"]
        assert a["ask"] != b["ask"] and la["value"] != lb["value"]
        assert list(map(len, a["rows"])) == list(map(len, a["filler"]))
        for task, label in ((a, la), (b, lb)):
            assert re.search(rf"^{label['key']} = {label['value']}$", task["table"], re.M)
            if task["id"].startswith("updates"):
                name = task["ask"].split()[-1].rstrip("?")
                rows = [s for s in task["rows"] if name in s]
                latest = max(rows, key=lambda s: int(re.findall(r"\d+", s)[-1]))
                assert latest.endswith(label["key"] + ".")


def test_invariance_selection_and_renaming():
    pytest.importorskip("scipy")
    from examples.invariance_score import decode, matched, paired, transfer_row

    assert decode("A", [0, 2, 1], True) == 1
    assert decode("AA", [1, 0]) is None
    assert decode("", [1, 0]) is None
    calls = {k: {"reply": "B" if k in ("both", "rename", "rich") else "A"}
             for k in ("flat", "flip", "rename", "both", "rich", "sample")}
    stable = transfer_row({"id": "bfcl/0"}, [1, 0], calls, {1})
    assert stable["hit"]["all_four"] and stable["hit"]["gate"]
    calls["flip"]["reply"] = "B"
    unstable = transfer_row({"id": "bfcl/1"}, [1, 0], calls, {0})
    assert unstable["hit"]["gate"] and not unstable["hit"]["valid"]
    assert matched([stable, unstable], "flat", "rich") == 1
    assert paired([True]*6, [False]*6)["p"] == 0.03125


def test_synthetic_gate_uses_observations_only():
    pytest.importorskip("scipy")
    from examples.invariance_score import synthetic_row

    task, label = next(corpus())
    calls = {k: dict(reply="A", chars=9, stop="stop") for k in
             ["flat", "split", "key", "flip", "permuted", "sample"]}
    calls["flat"]["reply"] = label["value"]
    first = synthetic_row(task, label, calls)
    assert first["agree"] and not first["hit"]["gate"]
    calls["flip"]["reply"] = "B"
    second = synthetic_row(task, label, calls)
    assert second["legal"] and second["hit"]["gate"] and not second["hit"]["valid"]
    changed = synthetic_row(task, dict(value="0000", key="C"), calls)
    assert changed["features"] == second["features"]
