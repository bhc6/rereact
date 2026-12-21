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
from .errors import DomainError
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

    def fits(self, node: TaskNode, env: EnvState) -> bool:
        """Can this node's input be put in front of a model at all?

        A node can be beyond reach for two different reasons, and the harness
        must not confuse them. The model may be *bad at the task* -- that is
        what ``p_hat`` measures, and the answer is to retry, escalate or split.
        Or the node's input may simply be **too large to assemble**, which no
        amount of retrying fixes and which escalating only fixes by buying a
        bigger window.

        Returning ``False`` tells the policy not to price EXECUTE at all, so
        the node is split instead. This is what keeps "recursion replaces
        compression" true in practice: an oversized prompt is never built, so
        nothing has to be summarised away to make it fit.
        """
        ...

    def siblings_are_independent(self, node: TaskNode, env: EnvState) -> bool:
        """May a failed child be skipped rather than ending the whole level?

        ``False`` (the default) stops at the first failure, which is right for
        ordered plans. ``True`` collects what succeeded, which is right for
        map-style fan-out -- and worth a lot: stopping early on independent
        children cost 65 points of yield in measurement.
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

    **Dispatch by node type.** Every pack ends up branching on
    ``node.node_type`` in ``execute``, ``decompose`` and ``verify``. Rather
    than three if/elif chains per pack, name the methods
    ``execute_<type>`` / ``decompose_<type>`` / ``verify_<type>`` and the
    default implementations here route to them. An unknown type then fails
    loudly at the dispatch point instead of falling through a chain.
    """

    name: str = "base"

    def cache_inputs(self, node: TaskNode, env: EnvState) -> Any:
        """Return JSON-serializable prompt or verifier inputs absent from the context."""
        return None

    def _dispatch(self, verb: str, node: TaskNode):
        handler = getattr(self, f"{verb}_{node.node_type}", None)
        if handler is None:
            raise DomainError(
                f"{type(self).__name__} has no {verb}_{node.node_type}(); "
                f"either add it or stop emitting {node.node_type!r} nodes"
            )
        return handler

    def execute(
        self, node: TaskNode, env: EnvState, executor: Any, context: Any
    ) -> NodeResult:
        return self._dispatch("execute", node)(node, env, executor, context)

    def decompose(
        self, node: TaskNode, env: EnvState, planner: Any
    ) -> Sequence[TaskNode]:
        return self._dispatch("decompose", node)(node, env, planner)

    def verify(self, node: TaskNode, result: NodeResult, env: EnvState) -> Verdict:
        return self._dispatch("verify", node)(node, result, env)

    def leaf(
        self,
        node: TaskNode,
        result: Any,
        evidence: Sequence[str] = (),
        **kw: Any,
    ) -> NodeResult:
        """Build a successful leaf result. Saves five lines per node type.

        ``Status.SUCCESS`` here only means "the executor produced something" --
        ``verify`` still decides whether it counts.
        """
        return NodeResult(
            status=Status.SUCCESS,
            node_id=node.node_id,
            node_type=node.node_type,
            result=result,
            evidence=tuple(evidence),
            **kw,
        )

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

    def fits(self, node: TaskNode, env: EnvState) -> bool:
        """Default: every node is assumed to fit.

        Packs whose nodes carry text should override this -- it is what stops
        the harness from building a prompt no model could read.
        """
        return True

    def siblings_are_independent(self, node: TaskNode, env: EnvState) -> bool:
        """May a failed child be skipped over rather than ending the level?

        The kernel stops at the first failed sibling by default, because in a
        sequential plan ("open the file, then edit it, then save it") later
        steps are meaningless once an earlier one fails, and running them burns
        budget to produce garbage.

        That default is actively harmful when children are **independent**.
        Measured: with one section in sixteen failing a completeness check,
        stopping at the failure threw away the fifteen good sections too and
        dropped end-to-end yield from 88% to 23%. Nothing was wrong with those
        fifteen results; they were discarded for being downstream of an
        unrelated failure.

        Returning ``True`` says this node's children do not depend on each
        other, so the level collects what succeeded and reports the rest as
        unresolved. Extraction, map-style fan-out and independent lookups all
        want ``True``; anything with ordering or shared state wants ``False``.
        """
        return False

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
