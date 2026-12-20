"""Run-level bookkeeping: budgets, traces, and the usable record of a run."""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Iterator, Mapping
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .errors import BudgetExhausted
from .policy import Budget
from .types import Decision, NodeResult, Status


@dataclass(slots=True)
class TraceEvent:
    """One thing that happened, in order."""

    kind: str
    node_id: str
    node_type: str
    depth: int
    at: float = field(default_factory=time.time)
    detail: str = ""
    data: Mapping[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["data"] = dict(self.data)
        return d


@dataclass(slots=True)
class RunStats:
    nodes: int = 0
    leaves: int = 0
    calls: int = 0
    escalations: int = 0
    retries: int = 0
    decompositions: int = 0
    verifier_failures: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    cost: float = 0.0
    max_depth_reached: int = 0
    seconds: float = 0.0
    cache_hits: int = 0
    cache_misses: int = 0
    parallel_batches: int = 0
    #: Calls that carried more than one leaf.
    batched_calls: int = 0
    #: Model calls avoided by batching: sum of (leaves in batch - 1).
    calls_saved: int = 0
    #: Batched items that failed verification and were re-run alone.
    batch_fallbacks: int = 0

    @property
    def tokens(self) -> int:
        return self.prompt_tokens + self.completion_tokens

    @property
    def cache_hit_rate(self) -> float:
        lookups = self.cache_hits + self.cache_misses
        return self.cache_hits / lookups if lookups else 0.0

    @property
    def batch_efficiency(self) -> float:
        """Share of leaf calls removed by batching.

        ``calls_saved / (calls_saved + calls)`` -- what fraction of the calls
        this run *would* have made were avoided. 0.0 when batching is off.
        """
        would_have = self.calls_saved + self.calls
        return self.calls_saved / would_have if would_have else 0.0

    @property
    def escalation_rate(self) -> float:
        """Share of leaves that needed a model above the base tier.

        This is the headline number for the small-model question: plot it
        against model size and you have measured the capability boundary
        rather than argued about it.
        """
        return self.escalations / self.leaves if self.leaves else 0.0

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["tokens"] = self.tokens
        d["escalation_rate"] = self.escalation_rate
        d["cache_hit_rate"] = self.cache_hit_rate
        d["batch_efficiency"] = self.batch_efficiency
        return d


class RunContext:
    """Tracks budget consumption and the trace for a single run.

    Thread-safe: sibling nodes may run concurrently, so counters and the event
    list are guarded. The lock is held only for bookkeeping, never across a
    model call.
    """

    def __init__(self, budget: Budget, *, trace: bool = True) -> None:
        self.budget = budget
        self.stats = RunStats()
        self.events: list[TraceEvent] = []
        self._trace = trace
        self._start = time.time()
        self._lock = threading.RLock()

    # -- budget ---------------------------------------------------------

    def charge(self, *, calls: int = 0, cost: float = 0.0) -> None:
        with self._lock:
            self.stats.calls += calls
            self.stats.cost += cost
        self.check()

    def count(self, field: str, by: int = 1) -> None:
        """Increment one counter atomically."""
        with self._lock:
            setattr(self.stats, field, getattr(self.stats, field) + by)

    def deepen(self, depth: int) -> None:
        with self._lock:
            self.stats.nodes += 1
            if depth > self.stats.max_depth_reached:
                self.stats.max_depth_reached = depth

    def check(self) -> None:
        with self._lock:
            b, s = self.budget, self.stats
            calls, nodes, cost = s.calls, s.nodes, s.cost
        if calls > b.max_calls:
            raise BudgetExhausted(f"call budget exceeded ({calls} > {b.max_calls})")
        if nodes > b.max_nodes:
            raise BudgetExhausted(f"node budget exceeded ({nodes} > {b.max_nodes})")
        if cost > b.max_cost:
            raise BudgetExhausted(f"cost budget exceeded ({cost:.4f} > {b.max_cost})")
        if self.elapsed > b.max_seconds:
            raise BudgetExhausted(f"time budget exceeded ({self.elapsed:.1f}s)")

    def remaining_calls(self) -> int:
        with self._lock:
            return max(0, self.budget.max_calls - self.stats.calls)

    @property
    def elapsed(self) -> float:
        return time.time() - self._start

    # -- trace ----------------------------------------------------------

    def log(
        self,
        kind: str,
        node,
        detail: str = "",
        **data: Any,
    ) -> None:
        if not self._trace:
            return
        event = TraceEvent(
            kind=kind,
            node_id=node.node_id,
            node_type=node.node_type,
            depth=node.depth,
            detail=detail,
            data=data,
        )
        with self._lock:
            self.events.append(event)

    def finish(self) -> None:
        with self._lock:
            self.stats.seconds = self.elapsed
            # Events can interleave across threads; order by time so the trace
            # reads as what actually happened.
            self.events.sort(key=lambda e: e.at)


@dataclass(slots=True)
class RunReport:
    """Everything a run produced: the result, the numbers, the trace."""

    task: str
    result: NodeResult
    stats: RunStats
    events: tuple[TraceEvent, ...] = ()
    final_state: Mapping[str, Any] = field(default_factory=dict)
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.result.status is Status.SUCCESS and self.error is None

    def tree(self) -> str:
        """Render the execution tree as indented text."""
        lines: list[str] = []

        def walk(node: NodeResult, depth: int) -> None:
            mark = {
                Status.SUCCESS: "ok  ",
                Status.FAILURE: "FAIL",
                Status.PARTIAL: "part",
                Status.BUDGET_EXHAUSTED: "stop",
            }[node.status]
            decision = node.decision.value if node.decision else "-"
            model = f" [{node.model_id}]" if node.model_id else ""
            attempts = f" x{node.attempts}" if node.attempts > 1 else ""
            lines.append(
                f"{'  ' * depth}{mark} {node.node_type} "
                f"({decision}{model}{attempts}) {node.detail}".rstrip()
            )
            for child in node.children:
                walk(child, depth + 1)

        walk(self.result, 0)
        return "\n".join(lines)

    def leaves(self) -> Iterator[NodeResult]:
        for node in self.result.walk():
            if not node.children:
                yield node

    def to_dict(self) -> dict[str, Any]:
        return {
            "task": self.task,
            "ok": self.ok,
            "status": self.result.status.value,
            "error": self.error,
            "result": _jsonable(self.result.result),
            "stats": self.stats.to_dict(),
            "tree": self.tree(),
            "events": [e.to_dict() for e in self.events],
            "final_state": _jsonable(dict(self.final_state)),
        }

    def save(self, path: str | Path) -> Path:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(
            json.dumps(self.to_dict(), indent=2, ensure_ascii=False, default=str),
            encoding="utf-8",
        )
        return target

    def summary(self) -> str:
        s = self.stats
        verdict = "SUCCESS" if self.ok else f"FAILED ({self.result.status.value})"
        parts = [
            f"{verdict}  nodes={s.nodes} leaves={s.leaves} calls={s.calls}",
            f"escalations={s.escalations} ({s.escalation_rate:.0%}) retries={s.retries}",
            f"depth={s.max_depth_reached} tokens={s.tokens} "
            f"cost={s.cost:.3f} time={s.seconds:.1f}s",
        ]
        if s.cache_hits or s.cache_misses:
            parts.append(
                f"cache={s.cache_hits}/{s.cache_hits + s.cache_misses} "
                f"({s.cache_hit_rate:.0%}) parallel_batches={s.parallel_batches}"
            )
        if s.batched_calls:
            parts.append(
                f"batched_calls={s.batched_calls} saved={s.calls_saved} "
                f"({s.batch_efficiency:.0%}) fallbacks={s.batch_fallbacks}"
            )
        if self.error:
            parts.append(f"error: {self.error}")
        return "\n".join(parts)


def _jsonable(value: Any) -> Any:
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    if isinstance(value, Mapping):
        return {str(k): _jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    if isinstance(value, (Decision, Status)):
        return value.value
    return str(value)
