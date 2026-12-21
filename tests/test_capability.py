"""Capability estimation: priors, updates, and the conservative bound."""

from __future__ import annotations

import json

import pytest

from rereact.capability import BetaStat, CapabilityTable, Ladder, ModelTier


def test_prior_shapes_initial_estimate():
    table = CapabilityTable(prior_strength=4.0)
    table.set_prior("easy", 0.9)
    table.set_prior("hard", 0.1)
    assert table.mean("m", "easy") > table.mean("m", "hard")
    assert table.trials("m", "easy") == 0


def test_lower_bound_is_below_mean_and_tightens_with_evidence():
    table = CapabilityTable(prior_strength=0.0, z=1.0)
    for _ in range(5):
        table.record("m", "t", True)
    few = table.p_hat("m", "t")
    for _ in range(200):
        table.record("m", "t", True)
    many = table.p_hat("m", "t")
    assert few < table.mean("m", "t")
    assert many > few, "more evidence should tighten the bound upward"


def test_failures_pull_the_estimate_down():
    table = CapabilityTable()
    before = table.p_hat("m", "t")
    for _ in range(20):
        table.record("m", "t", False)
    assert table.p_hat("m", "t") < before


def test_lower_bound_stays_in_unit_interval():
    st = BetaStat(alpha=1.0, beta=1.0)
    assert 0.0 <= st.lower_bound(z=10.0) <= 1.0


def test_roundtrip_persistence(tmp_path):
    path = tmp_path / "cap.json"
    table = CapabilityTable(path)
    table.set_prior("t", 0.7)
    for ok in (True, True, False):
        table.record("m", "t", ok)
    table.save()

    reloaded = CapabilityTable(path)
    assert reloaded.trials("m", "t") == table.trials("m", "t")
    assert reloaded.mean("m", "t") == pytest.approx(table.mean("m", "t"))


def test_report_renders_without_data():
    assert "no observations" in CapabilityTable().report()


def test_ladder_sorts_by_cost_and_finds_higher_tiers():
    ladder = Ladder((ModelTier("big", 10.0), ModelTier("small", 1.0)))
    assert ladder.base.model_id == "small"
    assert [t.model_id for t in ladder.above("small")] == ["big"]
    assert ladder.above("big") == ()


def test_ladder_rejects_empty():
    with pytest.raises(ValueError):
        Ladder(())


def test_negative_cost_rejected():
    with pytest.raises(ValueError):
        ModelTier("m", -1.0)


# -- a damaged file must not brick the harness -------------------------


@pytest.mark.parametrize(
    ("content", "reason"),
    [
        ("{not json", "an interrupted or truncated write"),
        ("", "a zero-length file from a crash mid-save"),
        ("[1, 2, 3]", "valid JSON of the wrong shape"),
        ('{"entries": "nonsense"}', "entries that are not a list"),
        ('{"prior_strength": "abc"}', "a field of the wrong type"),
    ],
)
def test_a_damaged_file_starts_cold_instead_of_raising(tmp_path, content, reason):
    """This file holds learned success rates and nothing else.

    It is rewritten after every run, so an interrupted write or a full disk is
    a realistic way to end up with a damaged one. Refusing to construct the
    table would make the harness unusable until someone deleted a cache file;
    starting cold costs a few exploratory calls.
    """
    path = tmp_path / "cap.json"
    path.write_text(content, encoding="utf-8")

    table = CapabilityTable(path)
    assert list(table.items()) == [], reason


def test_one_bad_row_does_not_discard_the_good_ones(tmp_path):
    """Each row is independent evidence about one (model, node_type)."""
    path = tmp_path / "cap.json"
    path.write_text(
        json.dumps(
            {
                "entries": [
                    {"model": "m", "node_type": "field", "alpha": 3.0, "beta": 1.0},
                    {"model": "m"},  # missing everything else
                    {"model": "m", "node_type": "section", "alpha": "x", "beta": 1.0},
                    {"model": "m", "node_type": "span", "alpha": 2.0, "beta": 2.0},
                ]
            }
        ),
        encoding="utf-8",
    )

    kept = {(m, t) for m, t, *_ in CapabilityTable(path).items()}
    assert kept == {("m", "field"), ("m", "span")}


def test_a_good_file_still_round_trips(tmp_path):
    """The forgiving reader must not have become a reader that ignores data."""
    path = tmp_path / "cap.json"
    first = CapabilityTable(path)
    first.record("m", "field", True)
    first.record("m", "field", False)
    first.record("m", "span", True)
    first.save()

    second = CapabilityTable(path)
    assert second.stat("m", "field").observed == 2
    assert second.stat("m", "field").successes == 1
    assert second.stat("m", "span").observed == 1
