"""Concurrency and caching.

Two properties of a task tree that a linear harness cannot exploit:

**Siblings are independent.** A node's children share only the parent's
bindings, so they can run at once. Wall-clock then scales with the tree's
*depth*, not its node count -- an 8-leaf, 2-level tree costs about 2 sequential
model calls of latency instead of 8. This is what makes recursion affordable
for interactive use, and it is why the kernel must not thread sibling state
through a mutable accumulator.

**The same leaf recurs.** Tree-structured work repeats sub-problems far more
than a flat trajectory does: the same lookup appears under several parents, and
a retried subtree re-runs leaves that already succeeded. Keying a cache on the
*assembled context* rather than on raw text gets hits precisely because
contexts are built from bounded projections instead of ever-growing history.
"""

from __future__ import annotations

import contextlib
import hashlib
import threading
from collections.abc import Callable, Iterable, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, TypeVar

T = TypeVar("T")
R = TypeVar("R")


@dataclass(slots=True)
class CacheStats:
    hits: int = 0
    misses: int = 0
    stores: int = 0
    evictions: int = 0

    @property
    def lookups(self) -> int:
        return self.hits + self.misses

    @property
    def hit_rate(self) -> float:
        return self.hits / self.lookups if self.lookups else 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "hits": self.hits,
            "misses": self.misses,
            "stores": self.stores,
            "evictions": self.evictions,
            "hit_rate": self.hit_rate,
        }


class ResultCache:
    """Thread-safe LRU over (model, node_type, context) -> result.

    Correctness rules, both load-bearing:

    * The key includes the **model** and the **full assembled context**. Two
      nodes that look alike but were given different evidence are different
      problems, and a cache that conflates them silently corrupts results.
    * Only **verified successes** are stored. Caching a failure would make a
      retry return the same failure instantly, defeating the retry.
    """

    def __init__(self, max_entries: int = 2048) -> None:
        if max_entries < 1:
            raise ValueError("max_entries must be >= 1")
        self.max_entries = max_entries
        self.stats = CacheStats()
        self._data: dict[str, Any] = {}
        self._order: list[str] = []
        self._lock = threading.Lock()

    @staticmethod
    def key(model_id: str, node_type: str, context: str) -> str:
        digest = hashlib.blake2b(
            f"{model_id}\x00{node_type}\x00{context}".encode(), digest_size=16
        )
        return digest.hexdigest()

    def get(self, key: str) -> tuple[bool, Any]:
        """Return ``(hit, value)``. ``None`` is a legal cached value."""
        with self._lock:
            if key in self._data:
                self.stats.hits += 1
                self._touch(key)
                return True, self._data[key]
            self.stats.misses += 1
            return False, None

    def put(self, key: str, value: Any) -> None:
        with self._lock:
            if key not in self._data:
                self.stats.stores += 1
            self._data[key] = value
            self._touch(key)
            while len(self._order) > self.max_entries:
                oldest = self._order.pop(0)
                self._data.pop(oldest, None)
                self.stats.evictions += 1

    def clear(self) -> None:
        with self._lock:
            self._data.clear()
            self._order.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._data)

    def _touch(self, key: str) -> None:
        with contextlib.suppress(ValueError):
            self._order.remove(key)
        self._order.append(key)


@dataclass(slots=True)
class Parallelism:
    """How many sibling nodes may run at once.

    ``max_workers=1`` keeps execution strictly sequential, which is the right
    default for debugging and for domains whose actions mutate shared state.
    """

    max_workers: int = 1
    #: Only parallelise when a node has at least this many children. Below it,
    #: thread overhead costs more than it saves.
    min_batch: int = 2

    def __post_init__(self) -> None:
        if self.max_workers < 1:
            raise ValueError("max_workers must be >= 1")

    @property
    def enabled(self) -> bool:
        return self.max_workers > 1


def map_siblings(
    items: Sequence[T],
    fn: Callable[[T], R],
    parallelism: Parallelism,
    *,
    stop_early: Callable[[R], bool] | None = None,
) -> list[R]:
    """Apply ``fn`` across siblings, in order, concurrently where allowed.

    Results always come back in input order, so a run is reproducible whether
    or not it was parallel.

    ``stop_early`` preserves the sequential short-circuit: when a child fails,
    later siblings that depend on it are usually pointless. In parallel mode
    the already-dispatched ones are cancelled where possible and the list is
    truncated at the failure, so the caller sees the same prefix either way.
    """
    if not items:
        return []

    if not parallelism.enabled or len(items) < parallelism.min_batch:
        out: list[R] = []
        for item in items:
            result = fn(item)
            out.append(result)
            if stop_early is not None and stop_early(result):
                break
        return out

    results: list[R] = []
    with ThreadPoolExecutor(max_workers=parallelism.max_workers) as pool:
        futures: list[Future[R]] = [pool.submit(fn, item) for item in items]
        for future in futures:
            result = future.result()
            results.append(result)
            if stop_early is not None and stop_early(result):
                for pending in futures[len(results) :]:
                    pending.cancel()
                break
    return results


def gather(futures: Iterable[Future[T]]) -> list[T]:
    """Wait for futures in submission order, propagating the first error."""
    return [f.result() for f in futures]
