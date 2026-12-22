import hashlib
import json
from pathlib import Path

import pytest

from examples import recovery_report, score_review
from examples import runtime_longbench as bench
from examples import score_bfcl as bfcl
from examples.runtime_metrics import compare, interval, read_events


def question(**changes):
    return dict({"context": "Original material", "question": "Which one?", "answer": "B",
                 "domain": "test", "choice_A": "first", "choice_B": "second",
                 "choice_C": "third", "choice_D": "last"}, **changes)


def test_answer_and_metadata_cannot_change_any_blind_input():
    template = "$DOC$ $Q$ $C_A$ $C_B$ $C_C$ $C_D$"
    control = "$Q$ $C_A$ $C_B$ $C_C$ $C_D$"
    injected = question(answer="D", explanation="SECRET", domain="SECRET", difficulty="SECRET")
    for split in ("pilot", "short", "control"):
        original = bench.inputs([question()], template, control, split)
        assert bench.inputs([injected], template, control, split) == original
        assert "SECRET" not in json.dumps(original)
        if split == "control":
            assert "Original material" not in json.dumps(original)
    with pytest.raises(ValueError, match="Duplicate"):
        bench.inputs([question(), injected], template)


def test_official_parser_does_not_rescue_guesses():
    assert bench.prediction("**The correct answer is (B)**.") == "B"
    assert bench.prediction("The correct answer is A.") == "A"
    assert bench.prediction("B") is None
    assert bench.prediction("the correct answer is (B)") is None
    assert bench.prediction("The correct answer is A. The correct answer is (C)") == "C"


@pytest.mark.parametrize("experiment", ["review", "depth", "sources"])
def test_review_order_and_token_accounting_are_checked_before_scoring(experiment):
    previous = {str(index): "A" for index in range(63)}
    modes = score_review.MODES[experiment]
    events = []
    for index, identifier in enumerate(previous):
        offset = index % len(modes)
        for mode in modes[offset:] + modes[:offset]:
            events.append({"mode": mode, "id": identifier, "reviews": 0, "passages": 0,
                           "leaves": 4, "quotes": 0, "calls": [{"text": "The correct answer is A", "ms": 10,
                            "usage": {"total_tokens": 10, "prompt_tokens": 6, "completion_tokens": 4}}]})
    result = score_review.evaluate(events, previous, previous, experiment)
    assert result["off"]["original_choices_reproduced"] == 63
    assert result[modes[-1]]["vs_off"]["ties"] == 63
    with pytest.raises(ValueError, match="order"):
        score_review.evaluate(events[::-1], previous, previous, experiment)
    with pytest.raises(ValueError, match="groups"):
        score_review.evaluate(events[:-1], previous, previous, experiment)
    events[0]["calls"][0]["usage"]["total_tokens"] = 9
    with pytest.raises(ValueError, match="usage"):
        score_review.evaluate(events, previous, previous, experiment)


def test_follow_up_report_retains_failures_and_pairing():
    path = Path(__file__).resolve().parents[1] / "docs" / "recovery-benchmarks.json"
    summary = json.loads(path.read_bytes())
    for kind, modes in score_review.MODES.items():
        trial = summary["frozen_short"][kind]
        assert trial["audit"]["verified"] == 63 * len(modes)
        scores = trial["scores"]
        assert scores["off"]["original_choices_reproduced"] == 63
        for mode in modes[1:]:
            pairs = zip(scores[mode]["verdicts"], scores["off"]["verdicts"], strict=True)
            assert scores[mode]["vs_off"] == compare([(left == "1", right == "1") for left, right in pairs])
    for trial in summary["tool_fixtures"].values():
        assert trial["audit"]["verified"] == 64
        for row in trial["scores"].values():
            for measure in ("strict", "contains"):
                assert len(row[measure + "_verdicts"]) == 32
                assert row[measure + "_verdicts"].count("1") == row[measure]
                assert sum(group[measure] for group in row["groups"].values()) == row[measure]
    confirmation = summary["medium_confirmation"]
    assert confirmation["audit"]["requests"] == 96
    assert not confirmation["excluded"]
    verdicts = confirmation["verdicts"]
    paired = zip(verdicts["sources"], verdicts["rereact"], strict=True)
    assert compare([(left == "1", right == "1") for left, right in paired]) == confirmation["paired_vs_rereact"]


def test_overlap_audit_ignores_case_and_detects_containment():
    material = " ".join(f"record{index}" for index in range(9000))
    rows = [question(question=" WHICH  one? ", context="new"),
            question(question="different", context=material.upper()),
            question(question="changed", context="prefix " + material + " suffix"),
            question(question="other", context="A different source")]
    assert bench.overlap_flags(rows, [question(context=material)]) == [
        "question", "source", "similar_source", None
    ]


def test_completion_trials_keep_the_search_format_and_independent_check_separate():
    path = Path(__file__).resolve().parents[1] / "docs/recovery-benchmarks.json"
    summary = json.loads(path.read_bytes())
    assert set(summary["completion"]) == {"english", "chinese", "novel"}
    for run in summary["completion"].values():
        assert run["audit"]["modes"] == recovery_report.COMPLETION
        assert run["audit"]["verified"] == 128
        assert run["scores"]["off"]["extra"] == 0
        for name, row in run["scores"].items():
            assert row["strict"] <= row["contains"] <= row["observed"] <= 32
            for metric in ("strict", "contains", "observed"):
                bits = row[metric + "_verdicts"]
                assert len(bits) == 32 and bits.count("1") == row[metric]
                assert row[metric + "_rate"] == bits.count("1") / 32
                assert row[metric] == sum(group[metric] for group in row["groups"].values())
                if name != "auto":
                    active = run["scores"]["auto"]
                    pairs = zip(active[metric + "_verdicts"], bits, strict=True)
                    assert compare([(first == "1", second == "1") for first, second in pairs]) == (
                        active["vs_" + name][metric])
    assert summary["bfcl_retest"]["audit"]["requests"] == 880
    for run in summary["host"].values():
        assert run["audit"]["verified"] == 36
        for baseline in ("native", "control"):
            for metric in ("strict", "contains", "observed"):
                first = run["scores"]["auto"][metric + "_verdicts"]
                second = run["scores"][baseline][metric + "_verdicts"]
                assert len(first) == len(second) == 12
                assert compare([(left == "1", right == "1") for left, right in zip(first, second, strict=True)]) == (
                    run["auto_vs"][baseline][metric])


def test_recovery_scorer_rejects_extra_baseline_inference_and_unobserved_answers(tmp_path, monkeypatch):
    fixtures = [{"kind": "missing", "value": f"{index:012x}"} for index in range(32)]
    raw = json.dumps(fixtures).encode()
    (tmp_path / "fixtures.json").write_bytes(raw)
    audit = {"fixtures": hashlib.sha256(raw).hexdigest(), "modes": recovery_report.COMPLETION,
             "suite": "english", "weights": recovery_report.WEIGHTS}
    call = {"request": "same", "ms": 4, "tokens": 5}
    entry = {"mode": "off", "recovery": "off", "index": 0, "steps": [{"actions": [], "calls": 2}],
             "calls": [call, call], "answer": fixtures[0]["value"], "observed": False}
    monkeypatch.setattr(recovery_report, "read_run", lambda *_: (audit, [entry]))
    with pytest.raises(ValueError, match="budget"):
        recovery_report.tools(tmp_path, "english")
    entry["calls"].pop()
    entry["steps"][0]["calls"] = 1
    with pytest.raises(ValueError, match="evidence"):
        recovery_report.tools(tmp_path, "english")
    entry["observed"] = True
    entry["recovery"] = "targeted"
    with pytest.raises(ValueError, match="recovery"):
        recovery_report.tools(tmp_path, "english")


def test_all_items_remain_in_denominator_and_pairs_are_bound_to_prompts():
    plan = {"ids": ["task"], "controls": ["text"], "arms": ["none", "ends", "rereact"]}
    records = [{"id": "task", "arm": arm, "input": "text", "promptTokens": 45000,
                "ms": 5, "leaves": 0, "merges": 0, "status": "stop", "response": "B"}
               for arm in plan["arms"]]
    records[1].update(status="length", response="The correct answer is (B)")
    records[2].update(status="error", response="")
    result = bench.score([question()], plan, records)
    assert result["all"]["paired_vs_ends"]["losses"] == 1
    assert result["over_window"]["n"] == 1
    assert result["all"]["none"]["correct"] == 0
    for broken in (records[1:], records[::-1], [*records[:2], records[1]]):
        with pytest.raises(ValueError):
            bench.score([question()], plan, broken)
    records[0]["input"] = "context substituted"
    with pytest.raises(ValueError, match="no-context"):
        bench.score([question()], plan, records)


def test_post_run_log_and_tree_tampering(tmp_path):
    plan = {"split": "short"}
    trace = tmp_path / "task.trace.json"
    trace.write_bytes(b"tree")
    event = {"id": "task", "ms": 1, "status": "stop", "trace": "root", "leaves": 2, "merges": 1,
             "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}}
    raw = json.dumps(event) + "\n"
    path = tmp_path / "events.jsonl"
    path.write_bytes(raw.encode())
    audit = {"events": bench.fingerprint(raw), "requests": 1, "traces": 1, "leaves": 2, "merges": 1,
             "manifest": bench.fingerprint(json.dumps(plan)),
             "trace_digest": bench.fingerprint(bench.fingerprint("tree"))}
    (tmp_path / "audit.json").write_text(json.dumps(audit), encoding="utf8")
    assert bench.audited_events(tmp_path, plan) == (audit, [event])
    trace.write_bytes(b"other")
    with pytest.raises(ValueError, match="Trace changed"):
        bench.audited_events(tmp_path, plan)
    path.write_bytes((raw + raw).encode())
    with pytest.raises(ValueError, match="Audit"):
        bench.audited_events(tmp_path, plan)
    path.write_bytes(b'{"ms":1,"ms":2}\n')
    with pytest.raises(ValueError, match="Duplicate"):
        read_events(tmp_path)
    event["usage"]["total_tokens"] = 6
    path.write_bytes((json.dumps(event) + "\n").encode())
    with pytest.raises(ValueError, match="token"):
        read_events(tmp_path)


def test_bfcl_rejects_injected_answers_and_separates_completion_from_abstention(tmp_path, monkeypatch):
    task = {"id": "hash", "messages": [{"role": "user", "content": "question"}], "tools": []}
    tasks = {"hash": ("irrelevance", [], None, True)}
    monkeypatch.setattr(bfcl, "INPUTS", {"irrelevance": ""})
    events = [{"id": "hash", "model": arm, "ms": 5, "request": bfcl.request_digest(task, arm),
               "usage": {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3},
               "calls": [], "content": "incomplete", "status": "length"} for arm in bfcl.ARMS]
    path = tmp_path / "events.jsonl"
    path.write_bytes(b"".join((json.dumps(row) + "\n").encode() for row in events))

    def blind(item):
        raw = (json.dumps(item) + "\n").encode()
        (tmp_path / "blind.jsonl").write_bytes(raw)
        monkeypatch.setattr(bfcl, "BLIND", hashlib.sha256(raw).hexdigest())

    blind(task)
    result = bfcl.evaluate(tmp_path, tasks, None)["scores"]["irrelevance"]
    assert result["correct"]["rereact"] == 1
    assert result["strict_completed_correct"]["rereact"] == 0
    blind({**task, "ground_truth": "SECRET"})
    with pytest.raises(ValueError, match="blind field"):
        bfcl.evaluate(tmp_path, tasks, None)
    blind({**task, "messages": [{"role": "user", "content": "substitution"}]})
    with pytest.raises(ValueError, match="Mismatched"):
        bfcl.evaluate(tmp_path, tasks, None)


def test_exact_paired_test_and_interval():
    assert compare([(True, False)] * 4 + [(False, False)] * 28)["mcnemar_exact_two_sided"] == 0.125
    assert compare([(False, False)])["mcnemar_exact_two_sided"] == 1
    assert interval(0, 0) is None
    assert interval(5, 10) == [0.236593, 0.763407]


def test_published_statistics_reproduce_from_blind_verdicts():
    path = Path(__file__).resolve().parents[1] / "docs/runtime-benchmarks.json"
    report = json.loads(path.read_bytes())
    short = report["longbench"]["short"]
    assert short["audit"]["requests"] == 540
    assert short["audit"]["traces"] == short["recursive_mask"].count("1")
    assert short["audit"]["leaves"] == short["audit"]["merges"] + short["audit"]["traces"]
    masks = {"all": "1" * 180, "over_window": short["over_window_mask"],
             "filtered": short["filtered_mask"], "recursive": short["recursive_mask"]}
    for group, mask in masks.items():
        assert len(mask) == 180 and set(mask) <= {"0", "1"}
        assert short[group]["n"] == mask.count("1")
        filtered = {}
        for arm, bits in short["verdicts"].items():
            assert len(bits) == 180 and set(bits) <= {"0", "1"}
            filtered[arm] = [bit == "1" for bit, keep in zip(bits, mask, strict=True) if keep == "1"]
            assert sum(filtered[arm]) == short[group][arm]["correct"]
        for baseline in ("none", "ends"):
            pairs = list(zip(filtered["rereact"], filtered[baseline], strict=True))
            assert compare(pairs) == short[group]["paired_vs_" + baseline]
    assert report["bfcl"]["audit"]["requests"] == 880
    for category, size in (("multiple", 200), ("irrelevance", 240)):
        scores = report["bfcl"]["scores"][category]
        verdicts = scores["verdicts"]
        for name, total in scores["correct"].items():
            assert len(verdicts[name]) == size and verdicts[name].count("1") == total
        for name, total in scores["strict_completed_correct"].items():
            assert verdicts[name + "_strict"].count("1") == total
        for baseline, comparison in scores["paired"].items():
            pairs = zip(verdicts["rereact"], verdicts[baseline], strict=True)
            recomputed = compare([(first == "1", second == "1") for first, second in pairs])
            assert all(comparison[key] == value for key, value in recomputed.items())
