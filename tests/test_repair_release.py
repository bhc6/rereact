import hashlib
import json

import pytest

from examples.paired_stability import cell, roots
from examples.repair_release import DOC, MB, check
from examples.repair_snapshot import restore


@pytest.mark.parametrize("ends", ["all", [1, 3], []])
def test_snapshot_checks_normalized_and_sealed_bytes(ends):
    lf = b"one\ntwo\nthree\nlast"
    raw = b"".join(
        line.replace(b"\n", b"\r\n") if ends == "all" or i in ends else line
        for i, line in enumerate(lf.splitlines(True), 1)
    )
    info = dict(
        lf=hashlib.sha256(lf).hexdigest(), original=hashlib.sha256(raw).hexdigest(), crlf=ends
    )
    assert restore(lf, info) == restore(lf.replace(b"\n", b"\r\n"), info) == raw
    with pytest.raises(ValueError, match="normalized"):
        restore(lf + b"changed", info)
    with pytest.raises(ValueError, match="sealed"):
        restore(lf, dict(info, original="0" * 64))


def test_inconsistent_delivery_and_route_counts():
    report = json.loads((DOC / MB).read_bytes())["report"]
    report["original"]["delivered"]["det"] = 0
    with pytest.raises(AssertionError):
        check(report)
    report = json.loads((DOC / MB).read_bytes())["report"]
    report["twin"]["routes"] += 1
    with pytest.raises(AssertionError):
        check(report)


def test_published_decision():
    report = json.loads((DOC / MB).read_bytes())["report"]
    check(report)
    report["passed"] = True
    with pytest.raises(AssertionError):
        check(report)


@pytest.mark.parametrize("field", ["wins", "losses", "p", "delta", "n"])
def test_corrupt_pair(field):
    report = json.loads((DOC / MB).read_bytes())["report"]
    report["twin"]["comparisons"]["det"][field] += 1
    with pytest.raises(AssertionError):
        check(report)


def test_false_is_not_abstention():
    assert cell(False, None, True) == "miss_absent"
    assert cell(None, False, True) == "absent_miss"
    assert cell("P001", "P002", "P002") == "miss_hit"


def test_reject_entire_block_on_wrong_membership_or_truncation():
    rows = [f"Receipt: P{i:03} arrived but P999 is pending." for i in range(16)]
    calls = {
        f"sr{i}": dict(
            stop="stop", reply=" ".join(f"P{j:03}" for j in range(4 * i, 4 * i + 4))
        )
        for i in range(4)
    }
    calls["sr0"]["stop"] = "length"
    calls["sr1"]["reply"] = "P004 P005 P006 P000"
    calls["sr2"]["reply"] = "P008 P009"
    assert roots(rows, calls, "s") == {rows[j]: f"P{j:03}" for j in range(12, 16)}
