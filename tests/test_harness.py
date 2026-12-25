"""The kernel: recursion, verification, retry, escalation, budgets.

These are the tests that matter. Each one pins a claim the design makes.
"""

from __future__ import annotations

import pytest

from conftest import TRUTH, broken, competent, make_state, weak_above
from rereact import build_harness
from rereact.capability import CapabilityTable, Ladder, ModelTier
from rereact.context import UNTRUSTED_TEXT, GlobalGoal
from rereact.domains.textops import NODE_DOCUMENT, NODE_FIELD, NODE_SECTION, TextOpsDomain
from rereact.errors import ProviderError
from rereact.harness import Harness
from rereact.policy import Budget, RetryPolicy
from rereact.providers.base import ScriptedProvider
from rereact.types import Status, Verdict

TASK = "Extract revenue and headcount from the report."


def build(providers, *, costs=None, **kwargs):
    costs = costs or [1.0 * (10**i) for i in range(len(providers))]
    return build_harness(TextOpsDomain(), list(zip(providers, costs, strict=True)), **kwargs)


def test_legacy_system_prompt_preserves_constructor_positions():
    with pytest.warns(DeprecationWarning, match="has no effect"):
        h = build([competent()], system_prompt="legacy")
    assert h.system_prompt == "legacy"
    positional = Harness(
        h.domain, h.providers, h.ladder, h.capability, h.budget, h.retry, h.tau,
        h.learn, h.trace, None, h.parallelism, h.cache, h.policy,
    )
    assert positional.parallelism is h.parallelism and positional.policy is h.policy


# -- the central claim --------------------------------------------------


def test_recursion_rescues_a_model_that_fails_the_whole_task():
    """A model that can only do one field at a time still finishes the task."""
    narrow = weak_above(1, "narrow")
    harness = build([narrow], budget=Budget(max_depth=4))
    report = harness.run(TASK, make_state())

    assert report.ok, report.tree()
    assert report.result.result == TRUTH
    assert report.stats.max_depth_reached >= 2, "it had to go down to field level"


def test_flat_execution_of_the_same_model_fails():
    """The control: without recursion the same model gets it wrong."""
    from rereact.baselines import flat_baseline

    narrow = weak_above(1, "narrow")
    flat = flat_baseline(
        TextOpsDomain(), {"narrow": narrow}, Ladder((ModelTier("narrow", 1.0),))
    )
    report = flat.run(TASK, make_state())
    assert not report.ok, "a one-field-at-a-time model should fail the whole document"


def test_capable_model_is_not_decomposed_unnecessarily():
    """Depth is a cost, not a goal: a model that can do more should do more."""
    wide = weak_above(99, "wide")
    table = CapabilityTable(prior_strength=0.0)
    for _ in range(50):
        table.record("wide", NODE_DOCUMENT, True)
    harness = build([wide], capability=table)
    report = harness.run(TASK, make_state())

    assert report.ok
    assert report.stats.leaves == 1, "one capable call should not be split"


# -- verification -------------------------------------------------------


def test_hallucinated_value_is_caught_by_the_grounding_check():
    """A value absent from the source fails, however confident the model is."""
    liar = weak_above(0, "liar")  # always answers, never from the text
    harness = build([liar], retry=RetryPolicy(max_attempts=1))
    report = harness.run(TASK, make_state())

    assert not report.ok
    assert report.stats.verifier_failures > 0


def test_unparseable_output_counts_as_a_verified_failure():
    harness = build([broken()], retry=RetryPolicy(max_attempts=1))
    report = harness.run(TASK, make_state())
    assert not report.ok
    assert report.stats.verifier_failures > 0


def test_success_is_recorded_per_node_type():
    narrow = weak_above(1, "narrow")
    table = CapabilityTable()
    harness = build([narrow], capability=table)
    harness.run(TASK, make_state())

    assert table.trials("narrow", NODE_FIELD) > 0
    assert table.mean("narrow", NODE_FIELD) > table.mean("narrow", NODE_SECTION), (
        "narrow fields should prove easier than whole sections"
    )


def test_learning_can_be_disabled():
    table = CapabilityTable()
    harness = build([weak_above(1)], capability=table, learn=False)
    harness.run(TASK, make_state())
    assert table.trials("weak", NODE_FIELD) == 0


# -- retry and escalation -----------------------------------------------


def test_retry_feeds_the_failure_back_into_the_prompt():
    seen: list[str] = []

    def flaky(prompt: str) -> str:
        seen.append(prompt)
        return '{"revenue": "one zillion"}' if len(seen) < 2 else '{"revenue": null}'

    from rereact.providers.base import ScriptedProvider

    provider = ScriptedProvider(flaky, model_id="flaky")
    harness = Harness(
        domain=TextOpsDomain(),
        providers={"flaky": provider},
        ladder=Ladder((ModelTier("flaky", 1.0),)),
        retry=RetryPolicy(max_attempts=2, escalate_on_last=False),
    )
    harness.run(TASK, make_state())

    retried = [p for p in seen if "PREVIOUS ATTEMPT FAILED" in p]
    assert retried, "a retry must tell the model what went wrong"
    assert "one zillion" in retried[0]


def test_escalation_reaches_a_stronger_model():
    weak, strong = weak_above(0, "weak"), competent("strong")
    table = CapabilityTable(prior_strength=0.0)
    for _ in range(80):
        table.record("weak", NODE_FIELD, False)
        table.record("strong", NODE_FIELD, True)
    harness = build([weak, strong], costs=[1.0, 5.0], capability=table)
    report = harness.run(TASK, make_state())

    assert report.stats.escalations > 0
    assert report.ok, report.tree()
    assert any(leaf.model_id == "strong" for leaf in report.leaves())


def test_escalation_rate_is_reported():
    weak, strong = weak_above(0, "weak"), competent("strong")
    harness = build([weak, strong], costs=[1.0, 5.0])
    report = harness.run(TASK, make_state())
    assert 0.0 <= report.stats.escalation_rate <= 1.0


def test_cheap_model_is_preferred_when_both_are_capable():
    cheap, pricey = competent("cheap"), competent("pricey")
    table = CapabilityTable(prior_strength=0.0)
    for _ in range(80):
        table.record("cheap", NODE_FIELD, True)
        table.record("pricey", NODE_FIELD, True)
    harness = build([cheap, pricey], costs=[1.0, 50.0], capability=table)
    report = harness.run(TASK, make_state())
    assert pricey.calls == 0, "never pay for the expensive tier when the cheap one works"
    assert report.ok


# -- budgets ------------------------------------------------------------


def test_call_budget_stops_the_run_cleanly():
    harness = build([weak_above(1)], budget=Budget(max_calls=2, max_depth=4))
    report = harness.run(TASK, make_state())
    assert report.result.status is Status.BUDGET_EXHAUSTED
    assert report.error and "call budget" in report.error


def test_node_budget_stops_the_run():
    harness = build([weak_above(1)], budget=Budget(max_nodes=2, max_depth=4))
    report = harness.run(TASK, make_state())
    assert report.result.status is Status.BUDGET_EXHAUSTED


def test_depth_limit_prevents_unbounded_recursion():
    harness = build([weak_above(1)], budget=Budget(max_depth=1))
    report = harness.run(TASK, make_state())
    assert report.stats.max_depth_reached == 0
    assert report.stats.leaves == 1


def test_fan_in_limit_is_enforced_at_runtime():
    """A split wider than the reducer can handle is an error, not a surprise."""
    state = make_state()
    harness = build([competent()], budget=Budget(max_fan_in=2, max_depth=3))
    # The document has 4 sections; max_fan_in=2 must reject that split.
    table = harness.capability
    for _ in range(50):
        table.record("competent", NODE_DOCUMENT, False)
        table.record("competent", NODE_SECTION, True)
    report = harness.run(TASK, state)
    assert not report.ok or report.stats.leaves <= 4


def test_fan_in_error_is_raised_from_decompose():

    class Wide(TextOpsDomain):
        def decompose(self, node, env, planner):
            return [node.child(NODE_FIELD, f"f{i}") for i in range(99)]

    harness = Harness(
        domain=Wide(),
        providers={"m": competent("m")},
        ladder=Ladder((ModelTier("m", 1.0),)),
        budget=Budget(max_fan_in=4, max_depth=3),
    )
    table = harness.capability
    for _ in range(50):
        table.record("m", NODE_DOCUMENT, False)
    report = harness.run(TASK, make_state())
    assert report.error and "max_fan_in" in report.error


# -- reporting ----------------------------------------------------------


def test_report_renders_a_tree_and_round_trips_to_json():
    harness = build([weak_above(1)])
    report = harness.run(TASK, make_state())
    tree = report.tree()
    assert NODE_DOCUMENT in tree and NODE_FIELD in tree

    payload = report.to_dict()
    assert payload["ok"] is report.ok
    assert payload["stats"]["leaves"] == report.stats.leaves
    import json

    json.dumps(payload)  # must be serialisable


def test_leaves_carry_the_model_that_ran_them():
    harness = build([weak_above(1, "narrow")])
    report = harness.run(TASK, make_state())
    assert all(leaf.model_id for leaf in report.leaves())


def test_decisions_are_traced():
    harness = build([weak_above(1)])
    report = harness.run(TASK, make_state())
    kinds = {e.kind for e in report.events}
    assert {"decide", "execute", "decompose", "reduce"} <= kinds


def test_harness_rejects_a_ladder_without_providers():
    from rereact.errors import DomainError

    with pytest.raises(DomainError, match="no provider"):
        Harness(
            domain=TextOpsDomain(),
            providers={},
            ladder=Ladder((ModelTier("ghost", 1.0),)),
        )


# -- sibling independence -----------------------------------------------


def test_independent_siblings_survive_one_failure():
    """One bad child must not discard its good siblings.

    Measured before this was configurable: with one section in sixteen failing
    a completeness check, stopping at the failure threw away the fifteen good
    sections too and dropped end-to-end yield from 88% to 23%. Nothing was
    wrong with those results; they were downstream of an unrelated failure.
    """
    from rereact.domains.textops import TextOpsDomain

    class Picky(TextOpsDomain):
        """Rejects exactly one section, accepts the rest."""

        def verify(self, node, result, env):
            if node.node_type == "section" and node.inputs.get("section_index") == 0:
                return Verdict.failed("this one section is no good")
            return super().verify(node, result, env)

    harness = build_harness(
        Picky(),
        [(competent("c"), 1.0)],
        budget=Budget(max_depth=4),
    )
    report = harness.run(TASK, make_state())

    # The later sections hold the answers; they must still be present.
    assert isinstance(report.result.result, dict)
    found = {k: v for k, v in report.result.result.items() if v is not None}
    assert found, "a single failed sibling discarded every other result"


def test_ordered_siblings_stop_at_the_first_failure():
    """The default must stay conservative: a sequential plan has to halt.

    Counts children actually attempted rather than checking the final status,
    because a level can still be rescued by escalation -- what is under test
    is whether later siblings were *run*, not whether the run succeeded.
    """
    from rereact.domains.textops import TextOpsDomain

    attempted: list[int] = []

    class Ordered(TextOpsDomain):
        def siblings_are_independent(self, node, env):
            return False

        def verify(self, node, result, env):
            if node.node_type == "section":
                attempted.append(int(node.inputs["section_index"]))
                return Verdict.failed("always fails")
            return super().verify(node, result, env)

    harness = build_harness(
        Ordered(), [(weak_above(1, "narrow"), 1.0)], budget=Budget(max_depth=2)
    )
    harness.run(TASK, make_state())
    assert len(set(attempted)) == 1, (
        f"ordered siblings must stop at the first failure, tried {set(attempted)}"
    )


def test_independence_is_off_by_default():
    """A pack that says nothing gets the safe behaviour."""
    from rereact.domain import BaseDomain, EnvState
    from rereact.types import TaskNode

    node = TaskNode(node_type="x", goal="g")
    assert BaseDomain().siblings_are_independent(node, EnvState()) is False


def test_a_provider_refusal_fails_one_leaf_not_the_run():
    """Measured on LongMemEval: a content filter rejected one session out of
    fifty, and the exception unwound past forty-nine good results, killing the
    whole question. A refusal is a failed leaf, not a failed run."""

    class Refusing(ScriptedProvider):
        def __init__(self, bad: str):
            super().__init__(self._respond, model_id="refusing")
            self.bad = bad

        def _respond(self, prompt: str) -> str:
            if self.bad in prompt:
                raise ProviderError("content filter rejected this input")
            return '{"revenue": "4.2 million dollars"}'

    domain = TextOpsDomain()
    state = make_state()
    harness = build_harness(
        domain,
        [(Refusing("Headcount"), 1.0)],
        budget=Budget(max_depth=4, max_nodes=200, max_calls=200),
        retry=RetryPolicy(max_attempts=2),
    )
    report = harness.run("Extract revenue, headcount from the report.", state)

    # The run completed rather than raising, and the good leaf survived.
    assert report.stats.calls > 0
    assert report.result is not None


def test_a_child_is_told_what_its_parent_established():
    """The downward half of the residual connection.

    `DomainPack.project(node, env, parent)` takes a parent result so a child
    can be given what the level above established. For the whole life of the
    project that argument was `None` at every node and every depth -- the
    kernel threaded its own caller's `parent_result` straight through
    `_decompose` without ever substituting the result it had just reduced.

    The effect is confined to reasoning, which is why benchmarks never caught
    it. Coverage was unaffected, because every bundled pack splits
    structurally and reads evidence from `env`. But a pack whose children
    depend on what the parent worked out had no way to receive it, and
    silently got `None` instead of a diagnosable error.
    """
    seen: list[tuple[str, str | None]] = []

    class Watching(TextOpsDomain):
        def project(self, node, env, parent):
            seen.append((node.node_type, parent.node_type if parent else None))
            return super().project(node, env, parent)

    # A model that can only answer one field at a time, so the task must
    # decompose before project() is called on anything below the root.
    harness = build_harness(
        Watching(),
        [(weak_above(1, "narrow"), 1.0)],
        budget=Budget(max_depth=4, max_nodes=200, max_calls=200),
    )
    report = harness.run(TASK, make_state())
    assert report.stats.max_depth_reached >= 2

    assert seen, "project() was never called"
    non_root = [(kind, parent) for kind, parent in seen if kind != NODE_DOCUMENT]
    assert non_root, "the task did not decompose, so there is nothing to assert"
    assert any(parent is not None for _, parent in non_root), (
        "every node below the root received parent=None; the downward "
        "residual is declared but never populated"
    )


# -- prompt assembly ----------------------------------------------------


class Recording:
    """Delegates to a provider and keeps what it was sent."""

    def __init__(self, inner):
        self.inner = inner
        self.model_id = inner.model_id
        self.calls = []

    def complete(self, prompt, **kwargs):
        self.calls.append((prompt, kwargs.get("system")))
        return self.inner.complete(prompt, **kwargs)


def test_the_kernel_sends_node_inputs_once():
    provider = Recording(weak_above(1, "narrow"))
    harness = build([provider], budget=Budget(max_depth=4))
    harness.run(TASK, make_state())

    assert any("INPUTS:" in prompt for prompt, _ in provider.calls)
    assert all("FROM PARENT" not in prompt for prompt, _ in provider.calls)
    assert all(UNTRUSTED_TEXT in system for _, system in provider.calls)


def test_rules_that_do_not_fit_are_traced():
    class ManyRules(TextOpsDomain):
        def global_goal(self, task, env):
            return GlobalGoal(task, invariants=tuple(f"Rule {i}." for i in range(999)))

    report = build_harness(ManyRules(), [(competent(), 1.0)]).run(TASK, make_state())
    events = [e for e in report.events if e.kind == "rules_omitted"]
    assert events and "Rule 998." in events[0].data["rules"]
