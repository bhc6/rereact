"""Baselines, expressed as the kernel with its policy replaced.

A baseline is not a different algorithm. It is the same recursion under a
*fixed* decision rule instead of a priced one:

* **flat** -- always EXECUTE, never split, never escalate
* **fixed-depth-k** -- always DECOMPOSE while depth < k, then always EXECUTE

Writing them as policies rather than as separate schedulers removes ~200 lines
of copied kernel logic, and removes the real hazard behind it: a baseline that
drifts from the kernel stops being a control. Retry semantics, verification,
budget accounting and tracing are now provably identical, because they are the
same code.
"""

from __future__ import annotations

from dataclasses import dataclass

from ..capability import Ladder
from ..policy import Option, Policy
from ..types import Decision, DecompositionSignature


@dataclass(slots=True)
class FlatPolicy(Policy):
    """Always execute on the base tier. The "just ask the model" control."""

    force_flat = True

    #: No as-needed fallback: a flat baseline that silently decomposes on
    #: failure is not flat, and stops being a control.
    adaptive: bool = False

    def batch_width(self, model_id: str, node_type: str, offered: int) -> int:
        """Never batch. A flat baseline makes one call for the whole task, so
        there are no siblings to group; batching here would measure the
        batching mechanism rather than control for it."""
        return 1

    def choose(
        self,
        model_id: str,
        node_type: str,
        *,
        depth: int,
        signature: DecompositionSignature | None,
        can_decompose: bool = True,
        lookahead=None,
    ) -> Option:
        opt = self.score_execute(model_id, node_type)
        return Option(
            decision=Decision.EXECUTE,
            model_id=model_id,
            p_success=opt.p_success,
            expected_cost=opt.expected_cost,
            detail="flat baseline: execute only",
        )


@dataclass(slots=True)
class FixedDepthPolicy(Policy):
    """Always decompose down to ``depth_limit``, then execute. Never adapts.

    The plan-and-execute control: easy nodes get split anyway, hard ones stop
    at the same place regardless of whether they succeeded.
    """

    depth_limit: int = 1
    #: Fixed means fixed -- the point of this control is that it never adapts.
    adaptive: bool = False

    def batch_width(self, model_id: str, node_type: str, offered: int) -> int:
        """Never batch: this control exists to isolate the effect of a fixed
        decomposition depth, so it must not also vary call grouping."""
        return 1

    def choose(
        self,
        model_id: str,
        node_type: str,
        *,
        depth: int,
        signature: DecompositionSignature | None,
        can_decompose: bool = True,
        lookahead=None,
    ) -> Option:
        if can_decompose and signature is not None and depth < self.depth_limit:
            return Option(
                decision=Decision.DECOMPOSE,
                model_id=model_id,
                p_success=1.0,
                expected_cost=0.0,
                detail=f"fixed depth: split at depth {depth}",
            )
        opt = self.score_execute(model_id, node_type)
        return Option(
            decision=Decision.EXECUTE,
            model_id=model_id,
            p_success=opt.p_success,
            expected_cost=opt.expected_cost,
            detail=f"fixed depth: execute at depth {depth}",
        )


def base_only(ladder: Ladder) -> Ladder:
    """Strip a ladder to its cheapest tier.

    Baselines must not escalate -- otherwise they are measuring the escalation
    mechanism rather than serving as a control for it.
    """
    return Ladder((ladder.base,))
