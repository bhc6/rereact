"""Batched execution: several leaves per model call.

The claims under test, in order of how much damage breaking them would do:

1. a batched answer is verified exactly as a solo one is -- batching changes
   how answers are obtained, never how they are judged
2. items the batch gets wrong are re-run alone and still succeed
3. width is *earned*: it starts narrow, widens only on verified evidence, and
   collapses when a width fails
4. batching actually removes calls when the model can take it
"""

from __future__ import annotations

import json

import pytest

from conftest import _wanted_keys
from rereact import build_harness
from rereact.batching import BatchPlan, groups
from rereact.capability import CapabilityTable, Ladder, ModelTier
from rereact.domains.textops import FieldSpec, TextOpsDomain, TextOpsState
from rereact.policy import Budget, Policy, RetryPolicy, batch_key
from rereact.providers.base import ScriptedProvider
from rereact.types import TaskNode

# -- grouping -----------------------------------------------------------


def _nodes(n: int, node_type: str = "field") -> list[TaskNode]:
    return [TaskNode(node_type=node_type, goal=f"g{i}") for i in range(n)]


def test_disabled_plan_yields_one_node_per_group():
    assert [len(g) for g in groups(_nodes(5), BatchPlan(size=1))] == [1, 1, 1, 1, 1]


def test_groups_respect_the_size_cap():
    assert [len(g) for g in groups(_nodes(7), BatchPlan(size=3))] == [3, 3, 1]


def test_a_foreign_node_type_is_never_mixed_in():
    nodes = _nodes(2) + _nodes(1, "section") + _nodes(2)
    got = groups(nodes, BatchPlan(size=4, node_type="field"))
    assert [len(g) for g in got] == [2, 1, 2]
    assert all(len({n.node_type for n in g}) == 1 for g in got)


def test_a_silly_batch_size_is_refused():
    with pytest.raises(ValueError):
        BatchPlan(size=0)


# -- width policy -------------------------------------------------------


def _policy(prior: float = 0.8) -> tuple[CapabilityTable, Policy]:
    table = CapabilityTable()
    table.set_prior("field", prior)
    policy = Policy(
        ladder=Ladder((ModelTier("m", 1.0),)),
        capability=table,
        budget=Budget(),
        retry=RetryPolicy(),
    )
    return table, policy


def test_a_cold_model_explores_exactly_one_step():
    _, policy = _policy()
    assert policy.batch_width("m", "field", 8) == 2, (
        "width must be earned: a model with no batch record gets the smallest "
        "batch worth trying, not the widest the domain offered"
    )


def test_width_stays_one_when_nothing_is_offered():
    _, policy = _policy()
    assert policy.batch_width("m", "field", 1) == 1


def test_a_failed_width_collapses_batching():
    table, policy = _policy()
    for _ in range(4):
        table.record("m", batch_key("field", 2), False)
    assert policy.batch_width("m", "field", 8) == 1


def test_width_ratchets_up_on_verified_evidence():
    table, policy = _policy()
    seen = []
    for width in (2, 3, 4):
        for _ in range(8):
            table.record("m", batch_key("field", width), True)
        seen.append(policy.batch_width("m", "field", 8))
    assert seen == [3, 4, 5], "each proven width licenses exactly one step more"


def test_width_never_exceeds_what_the_domain_offered():
    table, policy = _policy()
    for width in range(2, 9):
        for _ in range(8):
            table.record("m", batch_key("field", width), True)
    assert policy.batch_width("m", "field", 3) == 3


def test_failure_at_one_width_caps_every_wider_one():
    """Monotonicity: more questions at once is never easier.

    Without this the policy rediscovers the same failure once per width.
    """
    table, policy = _policy()
    for _ in range(8):
        table.record("m", batch_key("field", 2), True)
    for _ in range(8):
        table.record("m", batch_key("field", 3), False)
    assert policy.batch_reliability("m", "field", 8) <= policy.batch_reliability(
        "m", "field", 3
    )
    assert policy.batch_width("m", "field", 8) == 2, "falls back to the proven width"


def test_batch_outcomes_do_not_contaminate_the_solo_estimate():
    """A bad batch must not make the harness think the node type is hard.

    Solo p_hat drives decomposition; if batched failures fed into it, one
    confused 8-way call would push the harness into splitting work that the
    model handles fine one at a time.
    """
    table, policy = _policy()
    before = table.p_hat("m", "field")
    for _ in range(10):
        table.record("m", batch_key("field", 4), False)
    assert table.p_hat("m", "field") == before
    assert policy.score_execute("m", "field").p_success == pytest.approx(
        policy.score_execute("m", "field").p_success
    )


# -- end to end ---------------------------------------------------------

# A document with four fields in one section. Four matters: it is more than
# the model below can hold at once, so the document and section nodes both
# fail and the harness reaches the field level -- which is where batching
# applies. With two fields a "batch of both" is indistinguishable from just
# executing the section, and the test would prove nothing.
BATCH_DOC = """# Acme Q3 Report

## Summary
Total revenue for the quarter was 4.2 million dollars.
The company employed 312 people at the end of September.
The head office remains in Oslo.
Operating costs came to 1.8 million dollars.
"""

BATCH_TRUTH = {
    "revenue": "4.2 million dollars",
    "headcount": "312",
    "city": "Oslo",
    "costs": "1.8 million dollars",
}

BATCH_FIELDS = [
    FieldSpec("revenue", "total revenue figure"),
    FieldSpec("headcount", "number of employees"),
    FieldSpec("city", "location of the head office"),
    FieldSpec("costs", "operating costs"),
]

BATCH_TASK = "Extract revenue, headcount, city and costs from the report."


def _batch_state() -> TextOpsState:
    return TextOpsState(document=BATCH_DOC, fields=list(BATCH_FIELDS))


def _batching_model(limit: int, model_id: str = "batcher") -> ScriptedProvider:
    """Answers correctly while asked for at most ``limit`` fields at once.

    Beyond the limit it returns a plausible-looking value that is not in the
    source, which the grounding check rejects -- the stand-in for accuracy
    falling as the number of simultaneous questions rises.
    """

    def respond(prompt: str) -> str:
        keys = _wanted_keys(prompt)
        body = prompt.split("TEXT:", 1)[-1]
        if len(keys) > limit:
            return json.dumps({k: "a vague amount" for k in keys})
        return json.dumps(
            {k: (BATCH_TRUTH[k] if BATCH_TRUTH.get(k, "") in body else None) for k in keys}
        )

    return ScriptedProvider(respond, model_id=model_id)


def _harness(provider, *, max_batch: int, **kwargs):
    return build_harness(
        TextOpsDomain(max_batch=max_batch),
        [(provider, 1.0)],
        budget=Budget(max_depth=4),
        **kwargs,
    )


def test_batching_off_and_on_agree_on_the_answer():
    """The headline safety property: grouping calls must not change results."""
    solo = _harness(_batching_model(2), max_batch=1).run(BATCH_TASK, _batch_state())
    batched = _harness(_batching_model(2), max_batch=8).run(BATCH_TASK, _batch_state())

    assert solo.ok and batched.ok
    assert batched.result.result == solo.result.result == BATCH_TRUTH


def test_a_model_that_cannot_batch_still_gets_the_right_answer():
    """One wasted exploratory call, then every item re-run alone."""
    report = _harness(_batching_model(1), max_batch=8).run(BATCH_TASK, _batch_state())

    assert report.ok, "failed batch items must fall back to solo execution"
    assert report.result.result == BATCH_TRUTH
    assert report.stats.batch_fallbacks > 0


def test_batching_removes_calls_when_the_model_can_take_it():
    solo = _harness(_batching_model(2), max_batch=1).run(BATCH_TASK, _batch_state())
    batched = _harness(_batching_model(2), max_batch=8).run(BATCH_TASK, _batch_state())

    assert batched.ok and solo.ok
    assert batched.stats.batched_calls > 0
    assert batched.stats.calls < solo.stats.calls, (
        f"batched {batched.stats.calls} calls vs solo {solo.stats.calls}"
    )
    assert batched.stats.calls_saved > 0


def test_batch_efficiency_is_zero_when_batching_is_off():
    report = _harness(_batching_model(2), max_batch=1).run(BATCH_TASK, _batch_state())
    assert report.stats.batched_calls == 0
    assert report.stats.batch_efficiency == 0.0


def test_a_misaligned_batch_is_discarded_rather_than_guessed():
    """If we cannot tell which answer is whose, we must not guess.

    A domain returning the wrong number of results is a bug; silently pairing
    them up positionally would attach right answers to wrong nodes.
    """

    class Misaligned(TextOpsDomain):
        def execute_batch(self, nodes, env, executor, contexts):
            return super().execute_batch(nodes, env, executor, contexts)[:-1]

    harness = build_harness(
        Misaligned(max_batch=8),
        [(_batching_model(2), 1.0)],
        budget=Budget(max_depth=4),
    )
    report = harness.run(BATCH_TASK, _batch_state())

    assert report.ok, "a misaligned batch must fall back, not corrupt the run"
    assert report.result.result == BATCH_TRUTH
    assert report.stats.batch_fallbacks > 0
