"""The routing policy: does it pick the cheapest option that clears the bar?"""

from __future__ import annotations

import pytest

from rereact.capability import CapabilityTable, Ladder, ModelTier
from rereact.policy import Budget, Policy, RetryPolicy, expected_attempts, retry_success
from rereact.types import Decision, DecompositionSignature


@pytest.fixture
def policy():
    table = CapabilityTable(prior_strength=0.0)
    ladder = Ladder((ModelTier("small", 1.0), ModelTier("big", 20.0)))
    return Policy(
        ladder=ladder,
        capability=table,
        budget=Budget(max_depth=4, max_fan_in=8),
        retry=RetryPolicy(max_attempts=3),
        tau=0.85,
    )


def teach(policy, model, node_type, successes, failures=0):
    for _ in range(successes):
        policy.capability.record(model, node_type, True)
    for _ in range(failures):
        policy.capability.record(model, node_type, False)


# -- the retry arithmetic the design rests on ---------------------------


def test_retry_math_matches_the_worked_example():
    # p=0.8 with 3 attempts -> 0.992 effective; 20 such leaves -> ~85%.
    assert retry_success(0.8, 3) == pytest.approx(0.992)
    assert retry_success(0.8, 3) ** 20 == pytest.approx(0.852, abs=0.01)
    # Without retries the same 20 leaves collapse to ~1%.
    assert pytest.approx(0.0115, abs=0.001) == 0.8**20


def test_expected_attempts_rises_as_reliability_falls():
    assert expected_attempts(1.0, 3) == pytest.approx(1.0)
    assert expected_attempts(0.5, 3) == pytest.approx(1.75)
    assert expected_attempts(0.0, 3) == pytest.approx(3.0)


# -- option scoring -----------------------------------------------------


def test_reliable_node_is_executed_not_decomposed(policy):
    teach(policy, "small", "leaf", successes=200)
    sig = DecompositionSignature(children=(("leaf", 3),))
    choice = policy.choose("small", "leaf", depth=0, signature=sig)
    assert choice.decision is Decision.EXECUTE
    assert choice.model_id == "small"


def test_unreliable_node_decomposes_when_children_are_reliable(policy):
    teach(policy, "small", "hard", successes=2, failures=60)
    teach(policy, "small", "easy", successes=200)
    sig = DecompositionSignature(children=(("easy", 3),))
    choice = policy.choose("small", "hard", depth=0, signature=sig)
    assert choice.decision is Decision.DECOMPOSE


def test_escalates_when_no_decomposition_is_available(policy):
    teach(policy, "small", "hard", successes=1, failures=80)
    teach(policy, "big", "hard", successes=200)
    choice = policy.choose("small", "hard", depth=0, signature=None)
    assert choice.decision is Decision.ESCALATE
    assert choice.model_id == "big"


def test_decomposition_preferred_over_escalation_when_cheaper(policy):
    teach(policy, "small", "hard", successes=1, failures=80)
    teach(policy, "small", "easy", successes=400)
    teach(policy, "big", "hard", successes=400)
    sig = DecompositionSignature(children=(("easy", 2),), plan_cost=0.0)
    choice = policy.choose("small", "hard", depth=0, signature=sig)
    assert choice.decision is Decision.DECOMPOSE, (
        "two cheap leaves should beat one call to a 20x model"
    )


def test_depth_limit_blocks_decomposition(policy):
    teach(policy, "small", "hard", successes=1, failures=80)
    teach(policy, "small", "easy", successes=400)
    sig = DecompositionSignature(children=(("easy", 2),))
    assert policy.score_decompose("small", sig, depth=3) is None


def test_fan_in_limit_blocks_wide_decomposition(policy):
    teach(policy, "small", "easy", successes=400)
    wide = DecompositionSignature(children=(("easy", 50),))
    assert policy.score_decompose("small", wide, depth=0) is None, (
        "a 50-way split cannot be reduced inside a small model's context"
    )


def test_model_reduction_costs_probability(policy):
    teach(policy, "small", "easy", successes=400)
    code = DecompositionSignature(children=(("easy", 2),), reduce_is_deterministic=True)
    model = DecompositionSignature(children=(("easy", 2),), reduce_is_deterministic=False)
    assert (
        policy.score_decompose("small", code, depth=0).p_success
        > policy.score_decompose("small", model, depth=0).p_success
    )


def test_hopeless_node_fails_without_spending(policy):
    ladder = Ladder((ModelTier("only", 1.0),))
    lonely = Policy(
        ladder=ladder,
        capability=CapabilityTable(prior_strength=0.0),
        tau=0.99,
    )
    for _ in range(500):
        lonely.capability.record("only", "impossible", False)
    choice = lonely.choose("only", "impossible", depth=0, signature=None)
    assert choice.decision is Decision.FAIL
    assert choice.expected_cost == 0.0


def test_best_effort_when_nothing_clears_tau(policy):
    teach(policy, "small", "meh", successes=10, failures=10)
    teach(policy, "big", "meh", successes=10, failures=10)
    choice = policy.choose("small", "meh", depth=0, signature=None)
    assert choice.decision is not Decision.FAIL
    assert "below tau" in choice.detail


def test_budget_validation():
    with pytest.raises(ValueError):
        Budget(max_depth=0)
    with pytest.raises(ValueError):
        Budget(max_fan_in=1)
    with pytest.raises(ValueError):
        RetryPolicy(max_attempts=0)
