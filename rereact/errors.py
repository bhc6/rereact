"""Exceptions raised by the harness."""

from __future__ import annotations


class ReReActError(Exception):
    """Base class for every error this package raises."""


class BudgetExhausted(ReReActError):
    """A budget (tokens, calls, wall-clock, depth) ran out mid-run."""


class DomainError(ReReActError):
    """A domain pack is inconsistent or returned something unusable."""


class ProviderError(ReReActError):
    """A model provider failed or returned an unparseable response."""


class FanInExceeded(DomainError):
    """A decomposition produced more children than the reducer can take.

    Reduction happens inside the executor model's context too, so a node with
    fifty children is just as unexecutable as a leaf that is too hard. The
    planner must chunk instead.
    """
