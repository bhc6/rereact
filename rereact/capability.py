"""Capability estimation: how likely is *this* model to do *this* node type?

The number that drives every routing decision is ``p_hat(model, node_type)``.
It is estimated from verifier outcomes, never from the model's own opinion of
its work. ADaPT measured the gap: on WebShop its executor's self-assessed
success ran more than 30 points above the environment reward, and that
over-confidence made the algorithm stop decomposing when it should have gone
deeper (Prasad et al., 2024, App. F).

Cold start uses a Beta prior that the domain pack seeds per node type, so a
brand-new node type is pessimistic rather than unknown.
"""

from __future__ import annotations

import json
import math
import sys
import threading
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path


def _warn(message: str) -> None:
    """Report a recoverable problem on stderr.

    Not the logging module: this package has no required dependencies and no
    logging configuration of its own, and silently swallowing the message
    would hide a cache that never loads.
    """
    print(f"rereact: {message}", file=sys.stderr)


@dataclass(slots=True)
class BetaStat:
    """Beta-Bernoulli posterior over the success rate of one (model, type).

    ``alpha``/``beta`` include the prior's pseudo-counts; ``observed`` counts
    only real verified outcomes. Routing uses the posterior, but reporting and
    "do we know enough yet?" questions need the real count.
    """

    alpha: float = 1.0
    beta: float = 1.0
    observed: int = 0
    successes: int = 0

    @property
    def trials(self) -> int:
        """Number of real observations, excluding the prior."""
        return self.observed

    @property
    def mean(self) -> float:
        return self.alpha / (self.alpha + self.beta)

    @property
    def empirical(self) -> float | None:
        """Raw success rate, or ``None`` before any observation."""
        return self.successes / self.observed if self.observed else None

    def lower_bound(self, z: float = 1.0) -> float:
        """Mean minus ``z`` posterior standard deviations, clamped to [0, 1].

        Routing uses this rather than the mean so that a node type with three
        lucky successes is not mistaken for a reliable one.
        """
        n = self.alpha + self.beta
        var = (self.alpha * self.beta) / (n * n * (n + 1.0))
        return max(0.0, min(1.0, self.mean - z * math.sqrt(var)))

    def update(self, success: bool, weight: float = 1.0) -> None:
        self.observed += 1
        if success:
            self.alpha += weight
            self.successes += 1
        else:
            self.beta += weight


class CapabilityTable:
    """Per-(model, node_type) success statistics, persisted as JSON.

    Thread-safe: the scheduler may run sibling nodes concurrently.
    """

    def __init__(
        self,
        path: str | Path | None = None,
        *,
        priors: Mapping[str, float] | None = None,
        prior_strength: float = 4.0,
        z: float = 1.0,
    ) -> None:
        self.path = Path(path) if path else None
        self.prior_strength = prior_strength
        self.z = z
        self._priors = dict(priors or {})
        self._stats: dict[tuple[str, str], BetaStat] = {}
        self._lock = threading.Lock()
        if self.path and self.path.exists():
            self.load()

    # -- priors ---------------------------------------------------------

    def set_prior(self, node_type: str, p: float) -> None:
        """Declare an expected success rate for a node type before any data."""
        self._priors[node_type] = max(0.0, min(1.0, p))

    def _fresh(self, node_type: str) -> BetaStat:
        p = self._priors.get(node_type, 0.5)
        s = self.prior_strength
        return BetaStat(alpha=1.0 + p * s, beta=1.0 + (1.0 - p) * s)

    # -- access ---------------------------------------------------------

    def stat(self, model_id: str, node_type: str) -> BetaStat:
        key = (model_id, node_type)
        with self._lock:
            st = self._stats.get(key)
            if st is None:
                st = self._fresh(node_type)
                self._stats[key] = st
            return st

    def p_hat(self, model_id: str, node_type: str) -> float:
        """Conservative success estimate used for routing."""
        return self.stat(model_id, node_type).lower_bound(self.z)

    def mean(self, model_id: str, node_type: str) -> float:
        return self.stat(model_id, node_type).mean

    def trials(self, model_id: str, node_type: str) -> int:
        return self.stat(model_id, node_type).trials

    def record(self, model_id: str, node_type: str, success: bool) -> None:
        """Log one verified outcome."""
        with self._lock:
            key = (model_id, node_type)
            st = self._stats.get(key)
            if st is None:
                st = self._fresh(node_type)
                self._stats[key] = st
            st.update(success)

    def items(self) -> Iterator[tuple[str, str, BetaStat]]:
        with self._lock:
            snapshot = list(self._stats.items())
        for (model_id, node_type), st in snapshot:
            yield model_id, node_type, st

    # -- persistence ----------------------------------------------------

    def to_dict(self) -> dict:
        with self._lock:
            entries = [
                {
                    "model": m,
                    "node_type": t,
                    "alpha": st.alpha,
                    "beta": st.beta,
                    "observed": st.observed,
                    "successes": st.successes,
                }
                for (m, t), st in self._stats.items()
            ]
        return {
            "version": 1,
            "prior_strength": self.prior_strength,
            "z": self.z,
            "priors": dict(self._priors),
            "entries": entries,
        }

    def save(self, path: str | Path | None = None) -> Path:
        target = Path(path) if path else self.path
        if target is None:
            raise ValueError("no path given and this table has no default path")
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(target.suffix + ".tmp")
        tmp.write_text(
            json.dumps(self.to_dict(), indent=2, ensure_ascii=False), encoding="utf-8"
        )
        tmp.replace(target)
        self.path = target
        return target

    def load(self, path: str | Path | None = None) -> None:
        target = Path(path) if path else self.path
        if target is None or not target.exists():
            return
        try:
            data = json.loads(target.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("capability file is not a JSON object")
        except (OSError, ValueError) as exc:
            # This file holds only learned success rates. An interrupted write,
            # a full disk or an editor that saved a truncated file must not
            # make the harness unconstructable -- the table just starts cold,
            # which costs a few exploratory calls and nothing else.
            _warn(f"ignoring unreadable capability file {target}: {exc}")
            return
        with self._lock:
            # Each scalar is taken only if it converts; a bad one leaves the
            # constructor's value rather than aborting the whole load.
            for name in ("prior_strength", "z"):
                if name in data:
                    try:
                        setattr(self, name, float(data[name]))
                    except (TypeError, ValueError):
                        _warn(f"ignoring {name}={data[name]!r} in {target}")
            priors = data.get("priors")
            if isinstance(priors, dict):
                self._priors.update(priors)
            entries = data.get("entries")
            if not isinstance(entries, list):
                return
            for e in entries:
                # One malformed row is skipped rather than discarding the rest;
                # each row is independent evidence.
                try:
                    self._stats[(e["model"], e["node_type"])] = BetaStat(
                        alpha=float(e["alpha"]),
                        beta=float(e["beta"]),
                        observed=int(e.get("observed", 0)),
                        successes=int(e.get("successes", 0)),
                    )
                except (KeyError, TypeError, ValueError):
                    continue

    # -- reporting ------------------------------------------------------

    def report(self) -> str:
        rows = sorted(self.items(), key=lambda r: (r[0], r[1]))
        if not rows:
            return "(no observations)"
        width = max(len(f"{m}/{t}") for m, t, _ in rows)
        lines = [f"{'model/node_type'.ljust(width)}  n     mean   p_hat"]
        for model_id, node_type, st in rows:
            label = f"{model_id}/{node_type}".ljust(width)
            lines.append(
                f"{label}  {st.trials:<5d} {st.mean:.3f}  "
                f"{st.lower_bound(self.z):.3f}"
            )
        return "\n".join(lines)


@dataclass(frozen=True, slots=True)
class ModelTier:
    """One rung of the escalation ladder.

    ``cost_per_call`` is in whatever unit the caller cares about (USD, seconds,
    arbitrary points) -- the policy only ever compares tiers against each
    other, so the unit just has to be consistent.
    """

    model_id: str
    cost_per_call: float
    label: str = ""

    def __post_init__(self) -> None:
        if self.cost_per_call < 0:
            raise ValueError("cost_per_call must be >= 0")


@dataclass(slots=True)
class Ladder:
    """Ordered tiers, cheapest first."""

    tiers: tuple[ModelTier, ...] = field(default_factory=tuple)

    def __post_init__(self) -> None:
        if not self.tiers:
            raise ValueError("a ladder needs at least one tier")
        self.tiers = tuple(sorted(self.tiers, key=lambda t: t.cost_per_call))

    @property
    def base(self) -> ModelTier:
        return self.tiers[0]

    def above(self, model_id: str) -> tuple[ModelTier, ...]:
        """Tiers strictly more expensive than ``model_id``."""
        for i, t in enumerate(self.tiers):
            if t.model_id == model_id:
                return self.tiers[i + 1 :]
        return self.tiers

    def get(self, model_id: str) -> ModelTier:
        for t in self.tiers:
            if t.model_id == model_id:
                return t
        raise KeyError(model_id)
