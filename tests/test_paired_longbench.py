"""Blind protocol and paired scoring checks without a model endpoint."""

import json

import pytest

from examples import paired_longbench as bench
from examples.local_longbench import SerialMeter
from rereact.providers.base import Completion

SPAN = "The sensor is inside the purple box."


def record(index=0):
    return {
        "_id": str(index), "domain": "QA", "difficulty": "hard", "length": "short",
        "question": f"Where is sensor {index}?", "context": f"source{index} {SPAN}",
        "choice_A": "red", "choice_B": "blue", "choice_C": "purple", "choice_D": "green",
        "answer": "C", "secret": "NEVER_SEND_THIS",
    }


def test_holdout_removes_shared_questions_and_sources():
    rows = [record(index) for index in range(40)]
    pilot = bench.select(rows, 24)
    remaining = [row for row in rows if row not in pilot]
    remaining[0]["context"] = " " + pilot[0]["context"].upper()
    remaining[1]["question"] = pilot[1]["question"].replace(" ", "  ")
    chosen = bench.holdout(rows, 14)
    assert chosen == bench.select(remaining[2:], 14)
    with pytest.raises(ValueError):
        bench.holdout(rows, 15)


def test_online_run_only_accepts_blind_inputs(tmp_path):
    directory = tmp_path / "run"
    row = record()
    bench.prepare(directory, [row])
    path = directory / (bench.digest(bench.public(row)) + ".json")
    assert set(bench.read(path)) == set(bench.FIELDS)
    bench.save(path, row)
    with pytest.raises(ValueError, match="Unexpected input"):
        bench.run(directory, None)


def test_blind_run_keeps_grounded_quotes_and_scores_offline(tmp_path):
    directory = tmp_path / "run"
    row = record()
    prompts = []

    class Fake:
        def __init__(self, model):
            self.model = model

        def complete(self, prompt, **kwargs):
            prompts.append(prompt)
            content = ({"quotes": ["invented span", SPAN]} if prompt.startswith("Extract")
                       else {"answer": "C", "quote": SPAN if SPAN in prompt else ""})
            return Completion(text=json.dumps(content), raw={
                "model": self.model, "usage": {"prompt_tokens": 10, "completion_tokens": 5,
                                              "prompt_tokens_details": {"cached_tokens": 0}},
            })

    bench.prepare(directory, [row])
    bench.run(directory, lambda model, timeout: Fake(model))
    assert len(prompts) == 5
    assert all("NEVER_SEND_THIS" not in prompt and "invented span" not in prompt for prompt in prompts)
    assert sum(SPAN in prompt for prompt in prompts) == 4
    result = bench.score(directory, [row])
    assert result["summary"]["recursive"]["correct_with_match"] == 1
    assert result["summary"]["strict"]["correct_with_match"] == 0
    assert result["summary"]["recursive"]["recovered"] == 1
    assert result["recursive_vs"]["strict"]["matched"]["wins"] == 1
    assert "answer" not in result["trials"]["recursive"][0]
    assert bench.score(directory, [{**row, "answer": "B"}])["summary"]["flash"]["correct"] == 0


def test_paired_stats_require_aligned_inputs():
    good = [{"id": index, "correct": True, "citation": "matched", "seconds": 1} for index in range(6)]
    poor = [{**row, "citation": "invalid"} for row in good]
    result = bench.paired(good, poor)
    assert result["mcnemar_exact_two_sided"] == 1
    assert result["correct_with_match"]["mcnemar_exact_two_sided"] == 0.03125
    with pytest.raises(ValueError):
        bench.paired(good, poor[::-1])


def test_local_meter_uses_real_harness_without_network():
    import threading

    class Fake:
        model_id = "fixture"
        lock = threading.Lock()

        def complete(self, prompt, *, limit):
            assert limit == 400
            return Completion(text=json.dumps({"quotes": [SPAN]}), raw={"input": 9, "output": 3})

    meter = SerialMeter(Fake())
    source, _, _ = bench.extract(bench.public(record()), meter, False)
    assert source == SPAN
    assert meter.stats["input"] == 9
    assert meter.stats["peak"] == 1
