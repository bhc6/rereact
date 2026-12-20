"""Batched execution: answer several sibling leaves in one model call.

This is the only lever that moves wall-clock. Harness overhead measures ~0.1ms
against a model call of several seconds -- 0.001% of the total -- so optimising
the code is worthless. Making *fewer calls* is everything.

Sibling leaves of the same node type differ only in their inputs, so one prompt
can carry all of them and one reply can answer all of them: a node with 8 field
lookups becomes 1 call instead of 8.

The catch, and why this is opt-in per domain: batching re-couples what
decomposition deliberately separated. Eight questions in one context is eight
chances to confuse them -- the exact failure the harness exists to avoid. So the
domain declares a batch size it trusts, the verifier still checks **every item
individually**, and any item that fails is re-run alone through the full policy
path. Batching changes how answers are *obtained*, never how they are *judged*.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Protocol, runtime_checkable

from .types import NodeResult, TaskNode


@dataclass(frozen=True, slots=True)
class BatchPlan:
    """How a domain wants a group of sibling leaves executed together."""

    #: Maximum leaves per call. 1 disables batching for this group.
    size: int = 1
    #: Node type allowed to share a call. Empty means "any single type".
    node_type: str = ""

    def __post_init__(self) -> None:
        if self.size < 1:
            raise ValueError("batch size must be >= 1")

    @property
    def enabled(self) -> bool:
        return self.size > 1


@runtime_checkable
class BatchingDomain(Protocol):
    """Optional domain capability. Packs without it run one leaf per call,
    which is always correct and never faster."""

    def batch_plan(self, nodes: Sequence[TaskNode], env: Any) -> BatchPlan:
        """How many of these sibling leaves may share one call."""
        ...

    def execute_batch(
        self,
        nodes: Sequence[TaskNode],
        env: Any,
        executor: Any,
        contexts: Sequence[Any],
    ) -> Sequence[NodeResult]:
        """Answer every node in one call.

        ``contexts[i]`` is the assembled context for ``nodes[i]``; the pack
        decides what is shared and what is repeated per item. Must return one
        result per node, in order -- a short or misaligned return is a domain
        bug, and the kernel re-runs the whole group individually rather than
        guessing which answer belongs to which node.
        """
        ...


def groups(nodes: Sequence[TaskNode], plan: BatchPlan) -> list[list[TaskNode]]:
    """Split sibling leaves into batches of at most ``plan.size``.

    Only consecutive nodes of the declared type are grouped, so a mixed list
    degrades to single-node batches rather than silently mixing node types.
    """
    if not plan.enabled:
        return [[n] for n in nodes]

    out: list[list[TaskNode]] = []
    current: list[TaskNode] = []
    for node in nodes:
        if plan.node_type and node.node_type != plan.node_type:
            if current:
                out.append(current)
                current = []
            out.append([node])
            continue
        current.append(node)
        if len(current) >= plan.size:
            out.append(current)
            current = []
    if current:
        out.append(current)
    return out
