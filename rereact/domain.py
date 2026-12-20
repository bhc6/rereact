"""The domain pack protocol.

The kernel knows nothing about any task. Everything task-specific arrives
through a :class:`DomainPack`:

* **actions**    -- the atomic operations a leaf may call
* **decompose**  -- templates that split a node, given environment structure
* **verify**     -- the success check, run by code against the environment
* **reduce**     -- how children's results combine (deterministic by default)
* **project**    -- which evidence enters a node's context

Templates matter more than they look. For a 2B model, "pick a template and
fill the slots" is a reliable operation; "plan this task" is not. The pack is
where that constraint gets enforced.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable

from .context import GlobalGoal
from .types import (
    DecompositionSignature,
    NodeResult,
    Status,
    TaskNode,
    ToolSpec,
    Verdict,
)


@dataclass(slots=True)
class EnvState:
    """Mutable world state shared by a run.

    Domain packs subclass this or just use ``data`` as a bag. The harness only
    requires that ``apply_delta`` is how state changes become visible, so a
    failed subtree's writes can be reasoned about.
    """

    data: dict[str, Any] = field(default_factory=dict)

    def apply_delta(self, delta: Mapping[str, Any]) -> None:
        self.data.update(delta)

    def snapshot(self) -> dict[str, Any]:
        return dict(self.data)


@runtime_checkable
class DomainPack(Protocol):
    """What a domain must provide for the kernel to run it."""

    name: str

    def node_types(self) -> Mapping[str, float]:
        """Node type -> prior success rate for the base model.

        The closed vocabulary of node types. Capability statistics are keyed on
        these, so they must be stable across runs.
        """
        ...

    def root(self, task: str, env: EnvState) -> TaskNode:
        """Build the root node for a task statement."""
        ...

    def global_goal(self, task: str, env: EnvState) -> GlobalGoal:
        """Compress the task into ``G*``: objective plus invariants."""
        ...

    def tools_for(self, node: TaskNode, env: EnvState) -> Sequence[ToolSpec]:
        """Tool interfaces to inject for this node (``T_v``). Usually few."""
        ...

    def signature(
        self, node: TaskNode, env: EnvState
    ) -> DecompositionSignature | None:
        """Declared shape of decomposing this node, or ``None`` if atomic.

        Called *before* planning so the policy can price decomposition without
        paying for it.
        """
        ...

    def signature_for_type(
        self, node_type: str, env: EnvState
    ) -> DecompositionSignature | None:
        """Typical split for a node *type*, with no specific node in hand.

        The policy needs this to price a grandchild: a child that looks too
        hard to execute may still be cheap to split further. Returning ``None``
        makes the policy treat that type as atomic, which under-values depth.
        """
        ...

    def decompose(
        self, node: TaskNode, env: EnvState, planner: Any
    ) -> Sequence[TaskNode]:
        """Split the node into children.

        ``planner`` is an :class:`~rereact.providers.base.Provider` the pack may
        call if the split genuinely needs a model. Structural splits should not
        call it at all.
        """
        ...

    def execute(
        self, node: TaskNode, env: EnvState, executor: Any, context: Any
    ) -> NodeResult:
        """Run an atomic node and return a structured result."""
        ...

    def verify(self, node: TaskNode, result: NodeResult, env: EnvState) -> Verdict:
        """Check the result against the environment. Code, not vibes."""
        ...

    def reduce(
        self, node: TaskNode, children: Sequence[NodeResult], env: EnvState
    ) -> NodeResult:
        """Combine children's results into this node's result."""
        ...

    def project(
        self, node: TaskNode, env: EnvState, parent: NodeResult | None
    ) -> Sequence[str]:
        """Evidence (``E_v``) this node needs. Keep it short."""
        ...


class BaseDomain:
    """Convenience base with sane defaults for the optional hooks.

    Subclasses must still provide ``node_types``, ``root``, ``signature``,
    ``decompose``, ``execute`` and ``verify``.
    """

    name: str = "base"

    def global_goal(self, task: str, env: EnvState) -> GlobalGoal:
        return GlobalGoal(objective=task)

    def tools_for(self, node: TaskNode, env: EnvState) -> Sequence[ToolSpec]:
        return ()

    def signature_for_type(
        self, node_type: str, env: EnvState
    ) -> DecompositionSignature | None:
        """Default: nothing is known about a bare node type.

        Override this whenever a type can be split -- otherwise the policy
        cannot see past one level and will under-use depth.
        """
        return None

    def project(
        self, node: TaskNode, env: EnvState, parent: NodeResult | None
    ) -> Sequence[str]:
        return ()

    def reduce(
        self, node: TaskNode, children: Sequence[NodeResult], env: EnvState
    ) -> NodeResult:
        """Default reduction: succeed iff every child succeeded.

        Deterministic on purpose. Reduction is where small models fail hardest
        on non-coding tasks, so the default never calls one.
        """
        ok = all(c.ok for c in children)
        evidence: list[str] = []
        unresolved: list[str] = []
        delta: dict[str, Any] = {}
        for c in children:
            evidence.extend(c.evidence)
            unresolved.extend(c.unresolved)
            delta.update(c.state_delta)
        return NodeResult(
            status=Status.SUCCESS if ok else Status.PARTIAL,
            node_id=node.node_id,
            node_type=node.node_type,
            result=[c.result for c in children],
            evidence=tuple(evidence[:24]),
            state_delta=delta,
            unresolved=tuple(unresolved),
            children=tuple(children),
            detail="all children succeeded" if ok else "one or more children failed",
        )
