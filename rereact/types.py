"""Core data types for the ReReAct harness.

Everything that crosses a node boundary is defined here. The rule that keeps
the harness honest: a child never hands its parent prose, it hands back a
:class:`NodeResult`.
"""

from __future__ import annotations

import enum
import time
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any


class Decision(enum.Enum):
    """What the policy chose to do with a node."""

    EXECUTE = "execute"
    DECOMPOSE = "decompose"
    ESCALATE = "escalate"
    FAIL = "fail"


class Status(enum.Enum):
    """Terminal state of a node."""

    SUCCESS = "success"
    FAILURE = "failure"
    PARTIAL = "partial"
    BUDGET_EXHAUSTED = "budget_exhausted"


@dataclass(frozen=True, slots=True)
class ToolSpec:
    """Declaration of one atomic action a leaf may invoke."""

    name: str
    description: str
    parameters: Mapping[str, Any] = field(default_factory=dict)

    def to_openai_tool(self) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": dict(self.parameters)
                or {"type": "object", "properties": {}},
            },
        }


@dataclass(slots=True)
class TaskNode:
    """One node of the execution tree.

    ``node_type`` is the unit the capability estimator keys on, so it must be a
    small closed vocabulary supplied by the domain pack -- not free text.
    """

    node_type: str
    goal: str
    inputs: Mapping[str, Any] = field(default_factory=dict)
    constraints: tuple[str, ...] = ()
    depth: int = 0
    node_id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    parent_id: str | None = None
    created_at: float = field(default_factory=time.time)

    def child(
        self,
        node_type: str,
        goal: str,
        inputs: Mapping[str, Any] | None = None,
        constraints: Sequence[str] | None = None,
    ) -> TaskNode:
        """Build a child node, inheriting depth and this node's constraints."""
        merged = tuple(self.constraints) + tuple(constraints or ())
        return TaskNode(
            node_type=node_type,
            goal=goal,
            inputs=dict(inputs or {}),
            constraints=tuple(dict.fromkeys(merged)),  # dedupe, keep order
            depth=self.depth + 1,
            parent_id=self.node_id,
        )


@dataclass(slots=True)
class Verdict:
    """Outcome of checking a leaf's work against the environment.

    ``ok`` must come from a check the harness can run itself. A model saying
    "task completed" is evidence, never a verdict.
    """

    ok: bool
    detail: str = ""
    evidence: tuple[str, ...] = ()
    checked_by: str = "verifier"

    @classmethod
    def passed(cls, detail: str = "", evidence: Sequence[str] = ()) -> Verdict:
        return cls(True, detail, tuple(evidence))

    @classmethod
    def failed(cls, detail: str, evidence: Sequence[str] = ()) -> Verdict:
        return cls(False, detail, tuple(evidence))


@dataclass(slots=True)
class NodeResult:
    """The structured value a node returns to its parent."""

    status: Status
    node_id: str
    node_type: str
    result: Any = None
    evidence: tuple[str, ...] = ()
    state_delta: Mapping[str, Any] = field(default_factory=dict)
    unresolved: tuple[str, ...] = ()
    decision: Decision | None = None
    model_id: str | None = None
    attempts: int = 0
    children: tuple[NodeResult, ...] = ()
    detail: str = ""

    @property
    def ok(self) -> bool:
        return self.status is Status.SUCCESS

    def summary(self, max_len: int = 240) -> str:
        """One-line projection for injection into a parent's context."""
        body = "" if self.result is None else str(self.result)
        if len(body) > max_len:
            body = body[: max_len - 1] + "\u2026"
        return f"[{self.node_type}:{self.status.value}] {body}"

    def walk(self):
        """Yield this result and every descendant, depth-first."""
        yield self
        for c in self.children:
            yield from c.walk()


@dataclass(frozen=True, slots=True)
class DecompositionSignature:
    """Static estimate of what decomposing a node would produce.

    The policy needs to compare *decompose* against *execute* before any
    planning has happened, so the domain pack declares the shape of the split
    up front: which child node types, and how many of each.
    """

    children: tuple[tuple[str, int], ...]
    plan_cost: float = 1.0
    reduce_cost: float = 0.0
    reduce_is_deterministic: bool = True

    @property
    def fan_out(self) -> int:
        return sum(n for _, n in self.children)
