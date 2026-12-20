"""Capability estimation: priors, updates, and the conservative bound."""

from __future__ import annotations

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
