"""A/B runner: ReReAct against its controls on the same tasks and models.

The number this exists to produce is the **escalation rate as a function of
model size**. That curve is a measurement of the capability boundary, not an
argument about it: if a task class has a low escalation rate at 2B and the
total cost including escalations beats the flat baseline, the harness wins on
that class. If not, it does not, and the table will say so.
"""

from __future__ import annotations

import json
import statistics
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..domain import EnvState
from ..trace import RunReport


@dataclass(frozen=True, slots=True)
class Task:
    """One benchmark item: a prompt, a fresh environment, and ground truth."""

    task_id: str
    prompt: str
    make_env: Callable[[], EnvState]
    truth: Any = None
    tags: tuple[str, ...] = ()


@dataclass(slots=True)
class Outcome:
    """What one system did on one task."""

    system: str
    task_id: str
    ok: bool
    exact: bool | None
    calls: int
    leaves: int
    escalations: int
    retries: int
    tokens: int
    cost: float
    seconds: float
    depth: int
    error: str | None = None

    @classmethod
    def of(
        cls,
        system: str,
        task: Task,
        report: RunReport,
        *,
        exact: bool | None,
    ) -> Outcome:
        s = report.stats
        return cls(
            system=system,
            task_id=task.task_id,
            ok=report.ok,
            exact=exact,
            calls=s.calls,
            leaves=s.leaves,
            escalations=s.escalations,
            retries=s.retries,
            tokens=s.tokens,
            cost=s.cost,
            seconds=s.seconds,
            depth=s.max_depth_reached,
            error=report.error,
        )


@dataclass(slots=True)
class SystemSummary:
    system: str
    n: int
    verified: float
    exact: float | None
    calls: float
    cost: float
    tokens: float
    seconds: float
    escalation_rate: float
    mean_depth: float

    def to_dict(self) -> dict[str, Any]:
        # ``vars()`` does not work on a slots dataclass.
        return {f: getattr(self, f) for f in self.__slots__}

    def row(self) -> str:
        exact = "    n/a" if self.exact is None else f"{self.exact:7.1%}"
        return (
            f"{self.system:<22} {self.verified:8.1%} {exact} "
            f"{self.calls:7.1f} {self.cost:8.2f} {self.tokens:8.0f} "
            f"{self.escalation_rate:8.1%} {self.mean_depth:6.2f}"
        )


@dataclass(slots=True)
class BenchResult:
    outcomes: list[Outcome] = field(default_factory=list)

    def systems(self) -> list[str]:
        seen: list[str] = []
        for o in self.outcomes:
            if o.system not in seen:
                seen.append(o.system)
        return seen

    def summarise(self, system: str) -> SystemSummary:
        rows = [o for o in self.outcomes if o.system == system]
        if not rows:
            raise KeyError(system)
        graded = [o.exact for o in rows if o.exact is not None]
        return SystemSummary(
            system=system,
            n=len(rows),
            verified=statistics.fmean(1.0 if o.ok else 0.0 for o in rows),
            exact=statistics.fmean(1.0 if e else 0.0 for e in graded) if graded else None,
            calls=statistics.fmean(o.calls for o in rows),
            cost=statistics.fmean(o.cost for o in rows),
            tokens=statistics.fmean(o.tokens for o in rows),
            seconds=statistics.fmean(o.seconds for o in rows),
            escalation_rate=statistics.fmean(
                (o.escalations / o.leaves if o.leaves else 0.0) for o in rows
            ),
            mean_depth=statistics.fmean(o.depth for o in rows),
        )

    def table(self) -> str:
        header = (
            f"{'system':<22} {'verified':>8} {'exact':>7} {'calls':>7} "
            f"{'cost':>8} {'tokens':>8} {'escal.':>8} {'depth':>6}"
        )
        lines = [header, "-" * len(header)]
        lines.extend(self.summarise(s).row() for s in self.systems())
        return "\n".join(lines)

    def to_dict(self) -> dict[str, Any]:
        return {
            "systems": {
                s: {
                    k: v
                    for k, v in self.summarise(s).to_dict().items()
                    if k != "system"
                }
                for s in self.systems()
            },
            "outcomes": [
                {f: getattr(o, f) for f in o.__slots__} for o in self.outcomes
            ],
        }

    def save(self, path: str | Path) -> Path:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(
            json.dumps(self.to_dict(), indent=2, default=str), encoding="utf-8"
        )
        return target


def grade(report: RunReport, truth: Any, *, tolerance: float = 1e-6) -> bool | None:
    """Grade against ground truth, or ``None`` if none is given.

    Separate from the harness's own verdict on purpose: ``ok`` means the
    verifier was satisfied, this means the answer was actually right. Where the
    two disagree, the verifier is too weak -- and that gap is worth seeing.
    """
    if truth is None:
        return None
    got = report.result.result
    if isinstance(truth, (int, float)) and not isinstance(truth, bool):
        if isinstance(got, bool) or not isinstance(got, (int, float)):
            return False
        return abs(float(got) - float(truth)) <= max(tolerance, abs(truth) * 1e-9)
    return got == truth


def run_bench(
    systems: Sequence[tuple[str, Any]],
    tasks: Iterable[Task],
    *,
    on_result: Callable[[Outcome], None] | None = None,
) -> BenchResult:
    """Run every system on every task. Each gets a fresh environment."""
    result = BenchResult()
    task_list = list(tasks)

    for name, system in systems:
        for task in task_list:
            report = system.run(task.prompt, task.make_env())
            outcome = Outcome.of(name, task, report, exact=grade(report, task.truth))
            result.outcomes.append(outcome)
            if on_result is not None:
                on_result(outcome)
    return result
