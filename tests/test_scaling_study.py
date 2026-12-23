import json

import pytest

from examples.scaling_queue import groups, validate
from examples.scaling_score import select
from examples.scaling_study import ARMS, sha, summarize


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
