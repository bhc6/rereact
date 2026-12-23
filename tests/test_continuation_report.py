import json

import pytest

from examples.continuation_report import checksum, complete, repositories, verify_run
from examples.gain_report import checks, compare_diagnostics
from examples.road_report import experience, fingerprint, totals


def test_zero_deliveries_have_no_unit_cost():
    result = totals([{"passed": False, "tokens": 5, "ms": 42}])
    assert result["ms_per_success"] is None and result["tokens_per_success"] is None


def test_experience_report_rejects_hidden_evaluation_samples(tmp_path):
    samples = [dict(id=index, split="held", reason="failed") for index in range(12)]
    rows = [dict(id=index, split="development" if index < 12 else "held", available=index % 2 == 0)
            for index in range(24)]
    results = dict(protocol=fingerprint({}), samples=fingerprint(samples), policy={}, rows=rows)
    for name, data in dict(protocol={}, experience=samples, results=results, policy={}).items():
        (tmp_path / (name + ".json")).write_text(json.dumps(data), encoding="utf8")
    with pytest.raises(ValueError, match="learning data"):
        experience(tmp_path)


def test_duplicate_counts_are_per_task_and_exclude_nonexecuted_attempts():
    events = [{"attempts": [{"candidate": "same", "execution": "fail"}, {"candidate": "same"}]}]
    data = {"rows": [{"rereact": {"reviews": events * count}} for count in (1, 2)]}
    assert checks(data) == dict(executions=3, repeated_edits=1, rows_with_repeats=1)


def test_reject_changed_diagnostic_even_when_seal_is_copied():
    common = dict(seal="same", protocol={"script": "same", "model": "same"})
    task = dict(name="task", source="source", goal="goal", tests=[1])
    with pytest.raises(ValueError, match="pairing"):
        compare_diagnostics(dict(common, rows=[task]), dict(common, rows=[dict(task, tests=[2])]))


def test_continuation_missing_or_duplicate_items_fail():
    for rows in ([{"id": 1}], [{"id": 1}, {"id": 1}]):
        with pytest.raises(ValueError):
            complete(rows, 2)


def test_continuation_invalid_controls_never_count_as_losses():
    valid = {"id": "valid", "controlsValid": True, "publicResolved": False}
    for host in ("dsh", "pi"):
        for variant in ("native", "single", "rr"):
            valid[host + "-" + variant] = dict(resolved=False, readReferenceFile=True, finished=True,
                                               tokens=10, ms=10, inferences=1, timeout=False, bytes=0)
    invalid = {"id": "invalid", "controlsValid": False, "publicResolved": True}
    result = repositories({"rows": [valid, invalid], "audit": {}, "public": "fixture"}, True)
    assert result["invalid"] == ["invalid"]
    assert result["summary"]["pi-rr"]["vs_native"]["ties"] == 1
    assert result["summary"]["dsh-native"]["tokens"] == 10


def test_continuation_rejects_changed_events(tmp_path):
    audit = {}
    for name in ("events", "protocol"):
        path = tmp_path / (name + ".json")
        path.write_text("{}", encoding="utf8")
        audit[name] = checksum(path)
    (tmp_path / "audit.json").write_text(json.dumps(audit), encoding="utf8")
    report = {"protocol": {}, "audit": audit}
    verify_run(tmp_path, report)
    (tmp_path / "events.json").write_text("[]", encoding="utf8")
    with pytest.raises(ValueError):
        verify_run(tmp_path, report)
