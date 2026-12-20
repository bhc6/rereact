"""Hierarchical context assembly.

A node's prompt is built from five projections, never from the parent's raw
transcript::

    C_v = G*  (global goal + invariants, every level sees it)
        + L_v (this node's own task)
        + P_v (constraints and bindings handed down by the parent)
        + E_v (only the evidence this node actually needs)
        + T_v (tool interfaces, injected on demand)

Keeping these separate is what lets a 2B model run a leaf of a task whose full
history would not fit in its context at all.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from .types import NodeResult, TaskNode, ToolSpec

_ELLIPSIS = "\u2026"


def _clip(text: str, limit: int) -> str:
    if limit <= 0 or len(text) <= limit:
        return text
    return text[: max(0, limit - 1)] + _ELLIPSIS


#: Splits a list-shaped objective: "Extract a, b, c from the report."
_LIST = re.compile(r"^(.*?)((?:[^,]+,\s*){3,}[^,]*?)(\s+(?:from|in|of|out of)\b.*)$")


def _summarise(text: str, limit: int) -> str:
    """Reduce an objective to something that does not grow with the task.

    A goal like "Extract a, b, c, ... and 500 more from the report" carries a
    task-sized list that every node would otherwise inherit. Truncating it
    keeps the first few names and silently drops the rest, which is worse than
    useless -- a node reads a list that looks complete but is not. Naming the
    count instead is honest and constant-size, and the node's actual share of
    the work reaches it through ``project`` as evidence.
    """
    text = text.strip()
    if len(text) <= limit:
        return text

    m = _LIST.match(text)
    if m:
        head, items, tail = m.groups()
        names = [i.strip() for i in items.split(",") if i.strip()]
        kept: list[str] = []
        used = len(head) + len(tail) + 24
        for name in names:
            if used + len(name) + 2 > limit:
                break
            kept.append(name)
            used += len(name) + 2
        rest = len(names) - len(kept)
        if kept and rest > 0:
            return f"{head}{', '.join(kept)} and {rest} more field(s){tail}"
        if kept:
            return f"{head}{', '.join(kept)}{tail}"
        return f"{head}{len(names)} field(s){tail}"

    return _clip(text, limit)


@dataclass(frozen=True, slots=True)
class GlobalGoal:
    """``G*`` -- the compressed root task, visible at every depth.

    Compressed on purpose: the root task statement may be long, but what every
    descendant needs is the objective plus the invariants that must hold no
    matter which subtree it is in.

    "Compressed" has to mean *bounded*, not merely truncated. A task statement
    that grows with the problem -- "extract a, b, c, ... and 500 more" -- fills
    whatever budget it is given, which puts a task-sized constant in front of
    every node at every depth and quietly undoes the recursion. So a long
    objective is reduced to its head and a count of what was dropped, which is
    what a descendant can actually act on: its own slice arrives as evidence.
    """

    objective: str
    invariants: tuple[str, ...] = ()
    glossary: Mapping[str, str] = field(default_factory=dict)

    def render(self, char_budget: int = 600) -> str:
        parts = [f"OVERALL GOAL: {_summarise(self.objective, char_budget // 2)}"]
        if self.invariants:
            rules = "\n".join(f"  - {i}" for i in self.invariants)
            parts.append(f"RULES THAT ALWAYS APPLY:\n{rules}")
        if self.glossary:
            terms = "; ".join(f"{k}={v}" for k, v in self.glossary.items())
            parts.append(f"TERMS: {terms}")
        return _clip("\n".join(parts), char_budget)


@dataclass(slots=True)
class NodeContext:
    """Assembled context for one node. Bounded by construction."""

    node: TaskNode
    global_goal: GlobalGoal
    parent_bindings: Mapping[str, Any] = field(default_factory=dict)
    evidence: tuple[str, ...] = ()
    tools: tuple[ToolSpec, ...] = ()
    sibling_digest: tuple[str, ...] = ()
    attempt: int = 1
    last_failure: str | None = None

    # Per-section character budgets. Tuned for small models: a 2B model with a
    # 32k window still degrades badly past a few thousand characters of prompt.
    budget_global: int = 600
    budget_local: int = 800
    budget_parent: int = 600
    budget_evidence: int = 1600
    budget_siblings: int = 600

    def render(self) -> str:
        """Render the context as a single prompt string."""
        blocks: list[str] = [self.global_goal.render(self.budget_global)]

        local = [f"YOUR TASK ({self.node.node_type}): {self.node.goal}"]
        if self.node.inputs:
            local.append(_render_mapping("INPUTS", self.node.inputs))
        blocks.append(_clip("\n".join(local), self.budget_local))

        if self.node.constraints:
            rules = "\n".join(f"  - {c}" for c in self.node.constraints)
            blocks.append(_clip(f"CONSTRAINTS:\n{rules}", self.budget_parent))

        if self.parent_bindings:
            blocks.append(
                _clip(
                    _render_mapping("FROM PARENT", self.parent_bindings),
                    self.budget_parent,
                )
            )

        if self.sibling_digest:
            lines = "\n".join(f"  - {s}" for s in self.sibling_digest)
            blocks.append(_clip(f"ALREADY DONE:\n{lines}", self.budget_siblings))

        if self.evidence:
            lines = "\n".join(f"  - {e}" for e in self.evidence)
            blocks.append(_clip(f"EVIDENCE:\n{lines}", self.budget_evidence))

        if self.last_failure:
            blocks.append(
                _clip(
                    f"THE PREVIOUS ATTEMPT FAILED: {self.last_failure}\n"
                    "Do not repeat it. Try a different approach.",
                    400,
                )
            )

        return "\n\n".join(b for b in blocks if b)

    def approx_tokens(self) -> int:
        """Rough token count. Good enough for budget accounting, not billing."""
        return max(1, len(self.render()) // 4)


def _render_mapping(title: str, data: Mapping[str, Any], per_value: int = 300) -> str:
    lines = [f"{title}:"]
    for key, value in data.items():
        lines.append(f"  {key}: {_clip(str(value), per_value)}")
    return "\n".join(lines)


def digest_siblings(results: Sequence[NodeResult], limit: int = 5) -> tuple[str, ...]:
    """Reduce finished siblings to one line each.

    A later sibling usually needs to know *that* an earlier one succeeded and
    what it produced -- not how it got there. Passing the full trajectory is
    what makes flat agents drown in their own history.
    """
    tail = results[-limit:]
    return tuple(r.summary(max_len=160) for r in tail)
