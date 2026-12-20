"""Ledger: multi-hop arithmetic over a document.

TextOps measures extraction, which modern small models are already good at.
This pack measures the thing recursion is actually for: a task whose
difficulty comes from **composition depth**, not from reading.

A task looks like "what was total Q3 revenue net of returns, across the
European offices?" -- which needs several extractions, a filter, a sum and a
subtraction. Each step is trivial. Doing them all in one pass is not.

Why this is the right test domain:

* **splittable** -- the computation is a declared expression tree, so children
  come from structure rather than from a model's planning
* **verifiable** -- arithmetic is checked by evaluating it, exactly, in code
* **reducible** -- combining children means applying one operator

The verifier here is total: an answer is right or it is not. There is no room
for a plausible-looking wrong number to pass, which is what made the extraction
suite stop discriminating.
"""

from __future__ import annotations

import random
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from ..context import GlobalGoal
from ..domain import BaseDomain, EnvState
from ..errors import ProviderError
from ..providers.base import Provider, parse_json_loose
from ..types import (
    DecompositionSignature,
    NodeResult,
    Status,
    TaskNode,
    ToolSpec,
    Verdict,
)

#: Node types.
NODE_QUERY = "query"  # the whole question
NODE_COMPUTE = "compute"  # apply one operator to resolved operands
NODE_LOOKUP = "lookup"  # read one number out of the document

_NUM = re.compile(r"-?\d+(?:\.\d+)?")


@dataclass(frozen=True, slots=True)
class Expr:
    """An arithmetic expression over named quantities in the document."""

    op: str  # "value" | "add" | "sub" | "mul" | "sum"
    name: str = ""
    args: tuple[Expr, ...] = ()

    @property
    def depth(self) -> int:
        return 1 + max((a.depth for a in self.args), default=0)

    @property
    def leaves(self) -> tuple[str, ...]:
        if self.op == "value":
            return (self.name,)
        return tuple(n for a in self.args for n in a.leaves)

    def evaluate(self, values: Mapping[str, float]) -> float:
        if self.op == "value":
            return float(values[self.name])
        parts = [a.evaluate(values) for a in self.args]
        if self.op == "add":
            return sum(parts)
        if self.op == "sum":
            return sum(parts)
        if self.op == "sub":
            return parts[0] - sum(parts[1:])
        if self.op == "mul":
            result = 1.0
            for p in parts:
                result *= p
            return result
        raise ValueError(f"unknown operator {self.op!r}")

    def describe(self) -> str:
        if self.op == "value":
            return self.name
        joiner = {"add": " + ", "sum": " + ", "sub": " - ", "mul": " x "}[self.op]
        return "(" + joiner.join(a.describe() for a in self.args) + ")"


@dataclass(slots=True)
class LedgerState(EnvState):
    """Environment: a document, the quantities in it, and the question."""

    document: str = ""
    #: Name -> the number stated in the document. Ground truth for lookups.
    quantities: dict[str, float] = field(default_factory=dict)
    expression: Expr | None = None
    tolerance: float = 1e-6
    resolved: dict[str, float] = field(default_factory=dict)

    @property
    def answer(self) -> float:
        if self.expression is None:
            raise ValueError("no expression set")
        return self.expression.evaluate(self.quantities)


_SYSTEM = (
    "You answer with a single JSON object and nothing else. "
    "No explanation, no markdown fences, no units."
)


class LedgerDomain(BaseDomain):
    """Answer an arithmetic question about a document."""

    name = "ledger"

    def node_types(self) -> Mapping[str, float]:
        return {NODE_QUERY: 0.25, NODE_COMPUTE: 0.60, NODE_LOOKUP: 0.85}

    def root(self, task: str, env: EnvState) -> TaskNode:
        state = _state(env)
        return TaskNode(
            node_type=NODE_QUERY,
            goal=task,
            inputs={"expression": state.expression.describe() if state.expression else ""},
            constraints=(
                "Use only numbers stated in the document.",
                "Answer with a number, not a sentence.",
            ),
        )

    def global_goal(self, task: str, env: EnvState) -> GlobalGoal:
        return GlobalGoal(
            objective=task,
            invariants=(
                "Every number must come from the document.",
                "Report the number only -- no units, no words.",
            ),
        )

    def tools_for(self, node: TaskNode, env: EnvState) -> Sequence[ToolSpec]:
        return ()

    # -- decomposition --------------------------------------------------

    def signature(self, node: TaskNode, env: EnvState) -> DecompositionSignature | None:
        expr = self._expr_for(node, env)
        if expr is None or expr.op == "value":
            return None
        children = tuple(
            (NODE_LOOKUP if a.op == "value" else NODE_COMPUTE, 1) for a in expr.args
        )
        return DecompositionSignature(
            children=children,
            plan_cost=0.0,  # the expression tree is declared, not planned
            reduce_cost=0.0,
            reduce_is_deterministic=True,  # applying an operator is arithmetic
        )

    def signature_for_type(
        self, node_type: str, env: EnvState
    ) -> DecompositionSignature | None:
        if node_type == NODE_LOOKUP:
            return None
        # A compute node typically has two operands, at least one of which is
        # itself a lookup. Enough for the policy to see one level further.
        return DecompositionSignature(
            children=((NODE_LOOKUP, 2),), plan_cost=0.0, reduce_cost=0.0
        )

    def decompose(
        self, node: TaskNode, env: EnvState, planner: Provider
    ) -> Sequence[TaskNode]:
        expr = self._expr_for(node, env)
        if expr is None or expr.op == "value":
            raise ValueError(f"{node.node_type} is atomic")

        children: list[TaskNode] = []
        for i, arg in enumerate(expr.args):
            if arg.op == "value":
                children.append(
                    node.child(
                        NODE_LOOKUP,
                        f"Find the value of '{arg.name}' in the document",
                        inputs={"quantity": arg.name, "slot": i},
                    )
                )
            else:
                children.append(
                    node.child(
                        NODE_COMPUTE,
                        f"Compute {arg.describe()}",
                        inputs={"expression": arg.describe(), "slot": i, "_expr": arg},
                    )
                )
        return children

    # -- execution ------------------------------------------------------

    def execute(
        self, node: TaskNode, env: EnvState, executor: Provider, context: Any
    ) -> NodeResult:
        state = _state(env)

        if node.node_type == NODE_LOOKUP:
            name = str(node.inputs["quantity"])
            prompt = (
                f"{context.render()}\n\nDOCUMENT:\n{state.document}\n\n"
                f'Reply with exactly: {{"value": <number>}}'
            )
            value = _ask_number(executor, prompt, "value")
            return NodeResult(
                status=Status.SUCCESS,
                node_id=node.node_id,
                node_type=node.node_type,
                result=value,
                evidence=(f"{name} read from the document",),
                state_delta={f"lookup:{name}": value} if value is not None else {},
            )

        expr = self._expr_for(node, env)
        prompt = (
            f"{context.render()}\n\nDOCUMENT:\n{state.document}\n\n"
            f"Compute: {expr.describe() if expr else node.goal}\n"
            f'Reply with exactly: {{"value": <number>}}'
        )
        value = _ask_number(executor, prompt, "value")
        return NodeResult(
            status=Status.SUCCESS,
            node_id=node.node_id,
            node_type=node.node_type,
            result=value,
            evidence=(f"computed {expr.describe() if expr else node.goal}",),
        )

    # -- verification ---------------------------------------------------

    def verify(self, node: TaskNode, result: NodeResult, env: EnvState) -> Verdict:
        state = _state(env)
        value = result.result
        if value is None:
            return Verdict.failed("no number produced")
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            return Verdict.failed(f"expected a number, got {type(value).__name__}")

        if node.node_type == NODE_LOOKUP:
            name = str(node.inputs["quantity"])
            expected = state.quantities.get(name)
            if expected is None:
                return Verdict.failed(f"no quantity named {name!r} in this document")
            if abs(value - expected) > state.tolerance:
                return Verdict.failed(f"{name}: read {value:g}, document says {expected:g}")
            return Verdict.passed(f"{name} = {value:g}", evidence=(f"{name}={value:g}",))

        expr = self._expr_for(node, env)
        if expr is None:
            return Verdict.failed("no expression to check against")
        expected = expr.evaluate(state.quantities)
        if abs(value - expected) > max(state.tolerance, abs(expected) * 1e-9):
            return Verdict.failed(
                f"{expr.describe()} = {expected:g}, but got {value:g}"
            )
        return Verdict.passed(
            f"{expr.describe()} = {value:g}", evidence=(f"{expr.describe()}={value:g}",)
        )

    # -- reduction ------------------------------------------------------

    def reduce(
        self, node: TaskNode, children: Sequence[NodeResult], env: EnvState
    ) -> NodeResult:
        """Apply this node's operator to the children's numbers, in code.

        No model is involved, so the reduction step cannot be the thing a small
        model gets wrong.
        """
        expr = self._expr_for(node, env)
        values = [c.result for c in children]
        evidence = tuple(e for c in children for e in c.evidence)[:16]

        if any(not c.ok for c in children) or any(
            not isinstance(v, (int, float)) or isinstance(v, bool) for v in values
        ):
            return NodeResult(
                status=Status.PARTIAL,
                node_id=node.node_id,
                node_type=node.node_type,
                result=None,
                evidence=evidence,
                children=tuple(children),
                unresolved=tuple(
                    f"{c.node_type}: {c.detail or 'no value'}"
                    for c in children
                    if not c.ok
                ),
                detail="an operand is missing",
            )

        if expr is None:
            return NodeResult(
                status=Status.PARTIAL,
                node_id=node.node_id,
                node_type=node.node_type,
                result=None,
                children=tuple(children),
                detail="no expression to reduce with",
            )

        numbers = [float(v) for v in values]
        if expr.op in ("add", "sum"):
            total = sum(numbers)
        elif expr.op == "sub":
            total = numbers[0] - sum(numbers[1:])
        elif expr.op == "mul":
            total = 1.0
            for nmb in numbers:
                total *= nmb
        else:
            raise ValueError(f"unknown operator {expr.op!r}")

        return NodeResult(
            status=Status.SUCCESS,
            node_id=node.node_id,
            node_type=node.node_type,
            result=total,
            evidence=evidence,
            children=tuple(children),
            detail=f"{expr.describe()} = {total:g}",
        )

    def project(
        self, node: TaskNode, env: EnvState, parent: NodeResult | None
    ) -> Sequence[str]:
        if node.node_type == NODE_LOOKUP:
            return (f"You need exactly one number: {node.inputs['quantity']}.",)
        return ()

    # -- helpers --------------------------------------------------------

    def _expr_for(self, node: TaskNode, env: EnvState) -> Expr | None:
        if "_expr" in node.inputs:
            return node.inputs["_expr"]  # type: ignore[return-value]
        if node.node_type == NODE_QUERY:
            return _state(env).expression
        return None


def _state(env: EnvState) -> LedgerState:
    if not isinstance(env, LedgerState):
        raise TypeError("LedgerDomain needs a LedgerState environment")
    return env


def _ask_number(provider: Provider, prompt: str, key: str) -> float | None:
    """Call the model and pull a number out of the reply.

    Returns ``None`` on anything unparseable so the verifier -- not an
    exception -- decides the node failed, keeping the capability statistics
    consistent.
    """
    try:
        completion = provider.complete(prompt, system=_SYSTEM, temperature=0.0)
    except ProviderError:
        return None

    try:
        data = parse_json_loose(completion.text)
    except (ProviderError, ValueError):
        match = _NUM.search(completion.text or "")
        return float(match.group()) if match else None

    value = data.get(key) if isinstance(data, Mapping) else data
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        match = _NUM.search(value)
        return float(match.group()) if match else None
    return None


def make_ledger_task(
    rng: random.Random, *, depth: int = 2, breadth: int = 2, noise: int = 4
) -> tuple[str, LedgerState]:
    """Generate one arithmetic task of a given composition depth.

    ``depth`` is the knob that matters: it controls how many operations must be
    composed, which is what separates "can read" from "can reason".
    """
    regions = ["Northern", "Southern", "Eastern", "Western", "Central"]
    kinds = ["revenue", "returns", "costs", "grants"]
    quantities: dict[str, float] = {}
    lines: list[str] = ["# Consolidated Ledger\n"]

    def new_quantity() -> str:
        for _ in range(50):
            name = f"{rng.choice(regions)} {rng.choice(kinds)}"
            if name not in quantities:
                break
        else:
            name = f"line item {len(quantities) + 1}"
        value = float(rng.randint(10, 999))
        quantities[name] = value
        lines.append(f"## {name}\nThe {name.lower()} figure is {value:g}.\n")
        return name

    def build(d: int) -> Expr:
        if d <= 1:
            return Expr("value", new_quantity())
        op = rng.choice(["add", "sub"])
        return Expr(op, args=tuple(build(d - 1) for _ in range(breadth)))

    expression = build(depth)

    for i in range(noise):
        name = f"{rng.choice(regions)} note {i + 1}"
        lines.append(f"## {name}\nNo figure is reported for this line.\n")

    rng.shuffle(lines[1:])
    document = "\n".join(lines)
    state = LedgerState(
        document=document, quantities=quantities, expression=expression
    )
    question = f"Compute {expression.describe()} using the ledger."
    return question, state
