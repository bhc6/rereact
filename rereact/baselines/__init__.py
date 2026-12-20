"""Baselines to measure ReReAct against.

Without controls the harness has no claim. Each baseline is the *same kernel*
under a fixed decision rule, so the only thing that differs is the control
flow -- not the retry logic, the verification, the budget accounting or the
tracing.
"""

from __future__ import annotations

from typing import Any

from ..capability import CapabilityTable, Ladder
from ..domain import DomainPack
from ..harness import Harness
from ..policy import Budget, RetryPolicy
from ..providers.base import Provider
from .policies import FixedDepthPolicy, FlatPolicy, base_only

__all__ = [
    "FixedDepthPolicy",
    "FlatPolicy",
    "base_only",
    "fixed_depth_baseline",
    "flat_baseline",
]


def _build(
    policy_cls: type,
    domain: DomainPack,
    providers: dict[str, Provider],
    ladder: Ladder,
    *,
    budget: Budget | None = None,
    retry: RetryPolicy | None = None,
    **policy_kwargs: Any,
) -> Harness:
    budget = budget or Budget()
    retry = retry or RetryPolicy()
    solo = base_only(ladder)
    capability = CapabilityTable()
    policy = policy_cls(
        ladder=solo,
        capability=capability,
        budget=budget,
        retry=retry,
        **policy_kwargs,
    )
    return Harness(
        domain=domain,
        providers={solo.base.model_id: providers[solo.base.model_id]},
        ladder=solo,
        budget=budget,
        retry=retry,
        capability=capability,
        policy=policy,
    )


def flat_baseline(
    domain: DomainPack,
    providers: dict[str, Provider],
    ladder: Ladder,
    **kwargs: Any,
) -> Harness:
    """One call for the whole task, retried. No decomposition, no escalation."""
    return _build(FlatPolicy, domain, providers, ladder, **kwargs)


def fixed_depth_baseline(
    domain: DomainPack,
    providers: dict[str, Provider],
    ladder: Ladder,
    *,
    depth: int = 1,
    **kwargs: Any,
) -> Harness:
    """Always decompose to ``depth`` levels, then execute. Never adapts."""
    return _build(
        FixedDepthPolicy, domain, providers, ladder, depth_limit=depth, **kwargs
    )
