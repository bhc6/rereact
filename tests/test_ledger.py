"""The ledger domain, and the difficulty knobs that make it discriminate.

A benchmark everything scores 100% on measures nothing. These tests pin the
properties that keep this suite informative -- in particular that interference
items really do shadow the quantities asked for, and that the verifier rejects
them rather than accepting any number found nearby.
"""

from __future__ import annotations

import random

import pytest

from rereact.context import UNTRUSTED_TEXT
from rereact.domains.ledger import (
    NODE_LOOKUP,
    Expr,
    LedgerDomain,
    LedgerState,
    _ask_number,
    _ask_numbers,
    make_ledger_task,
)
from rereact.providers.base import Completion
from rereact.types import NodeResult, Status, TaskNode


def _task(**kw):
    return make_ledger_task(random.Random(5), **kw)


# -- expression arithmetic ----------------------------------------------


def test_expression_evaluates_exactly():
    e = Expr("sub", args=(Expr("value", "a"), Expr("value", "b")))
    assert e.evaluate({"a": 10.0, "b": 4.0}) == 6.0


def test_depth_and_leaves_describe_the_tree():
    _, state = _task(depth=3, breadth=2)
    assert state.expression.depth == 3
    assert len(state.expression.leaves) == 4


def test_every_leaf_has_a_stated_figure():
    """A question whose answer is not in the document is unanswerable, not hard."""
    _, state = _task(depth=4, breadth=2, interference=8)
    for name in state.expression.leaves:
        assert name in state.quantities
        assert f"The {name.lower()} figure is" in state.document


# -- interference -------------------------------------------------------


def test_interference_shadows_the_quantities_actually_asked_for():
    """A distractor that shadows an unused line is free to ignore."""
    _, state = _task(depth=3, breadth=2, interference=4)
    wanted = set(state.expression.leaves)
    variants = [
        line
        for line in state.document.split("\n")
        if line.startswith("## ")
        and any(line[3:].startswith(w) and line[3:] != w for w in wanted)
    ]
    assert variants, "no interference item shadowed a requested quantity"


def test_the_canonical_line_states_the_true_value():
    """The exact line for a quantity must state its true figure.

    Matching has to be on the *whole* label: "The central revenue figure is"
    and "The central revenue, as restated figure is" share a prefix, and
    confusing them is precisely the mistake this suite exists to catch -- in
    the test as much as in the model.
    """
    _, state = _task(depth=3, breadth=2, interference=8)
    for name, value in state.quantities.items():
        line = f"The {name.lower()} figure is {value:g}."
        assert line in state.document, f"canonical line missing for {name!r}"


def test_interference_values_differ_from_the_truth():
    """A near-miss that happens to be right would not discriminate."""
    _, state = _task(depth=3, breadth=2, interference=8)
    suffixes = ("(prior year)", ", as restated", " excluding one-off items", " -- subsidiary only")
    found = 0
    for name, value in state.quantities.items():
        for suffix in suffixes:
            variant = f"{name}{'' if suffix.startswith((',', ' ')) else ' '}{suffix}"
            marker = f"The {variant.lower()} figure is "
            if marker in state.document:
                found += 1
                stated = float(
                    state.document.split(marker, 1)[1].split(".")[0].strip()
                )
                assert stated != value, f"{variant!r} duplicates the true value"
    assert found, "no interference variants were generated"


def test_zero_interference_adds_nothing():
    _, clean = _task(depth=3, breadth=2, interference=0)
    _, noisy = _task(depth=3, breadth=2, interference=6)
    assert len(noisy.document) > len(clean.document)


def test_the_document_is_actually_shuffled():
    """Regression: the generator used to shuffle a *copy* (``lines[1:]``), so
    figures appeared in exactly the order the question needed them. That made
    the suite far easier than intended."""
    orders = []
    for seed in range(6):
        _, state = make_ledger_task(random.Random(seed), depth=3, breadth=2, noise=4)
        positions = [state.document.index(f"## {n}\n") for n in state.expression.leaves]
        orders.append(positions == sorted(positions))
    assert not all(orders), "figures always appear in question order; not shuffled"


def test_the_header_stays_first():
    _, state = _task(depth=3, interference=4)
    assert state.document.startswith("# Consolidated Ledger")


# -- verification is exact ----------------------------------------------


def test_a_near_miss_value_fails_verification():
    """The whole point of interference: reading the shadowed line is wrong,
    and the verifier must say so rather than accept a number from the page."""
    domain = LedgerDomain()
    _, state = _task(depth=3, breadth=2, interference=6)
    name = state.expression.leaves[0]
    node = TaskNode(node_type=NODE_LOOKUP, goal="x", inputs={"quantity": name})

    right = NodeResult(Status.SUCCESS, "n", NODE_LOOKUP, result=state.quantities[name])
    wrong = NodeResult(Status.SUCCESS, "n", NODE_LOOKUP, result=state.quantities[name] + 1)

    assert domain.verify(node, right, state).ok
    assert not domain.verify(node, wrong, state).ok


def test_a_non_number_fails_verification():
    domain = LedgerDomain()
    _, state = _task(depth=2)
    name = state.expression.leaves[0]
    node = TaskNode(node_type=NODE_LOOKUP, goal="x", inputs={"quantity": name})
    for bad in ("12", None, True):
        result = NodeResult(Status.SUCCESS, "n", NODE_LOOKUP, result=bad)
        assert not domain.verify(node, result, state).ok, f"accepted {bad!r}"


def test_an_unknown_quantity_fails_rather_than_passing_vacuously():
    domain = LedgerDomain()
    _, state = _task(depth=2)
    node = TaskNode(
        node_type=NODE_LOOKUP, goal="x", inputs={"quantity": "Martian revenue"}
    )
    result = NodeResult(Status.SUCCESS, "n", NODE_LOOKUP, result=1.0)
    assert not domain.verify(node, result, state).ok


def test_state_answer_needs_an_expression():
    with pytest.raises(ValueError):
        _ = LedgerState(document="x").answer


def test_the_system_prompt_frames_the_document_as_data():
    seen = []

    class Provider:
        model_id = "m"

        def complete(self, prompt, *, system=None, **kw):
            seen.append(system)
            return Completion(text='{"value": 1, "q0": 1}')

    assert _ask_number(Provider(), "p", "value") == 1
    assert _ask_numbers(Provider(), "p", ["q0"]) == [1]
    assert all(UNTRUSTED_TEXT in system for system in seen)
