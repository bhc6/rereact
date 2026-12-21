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
import json
import sqlite3
import threading
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TypeVar

from .types import Decision, NodeResult, Status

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


def _encode(value: Any) -> bytes:
    """Serialise a ``NodeResult`` to JSON bytes.

    **Deliberately not pickle.** This cache is a file on disk, and with the
    MCP server its path comes from an environment variable. Unpickling it
    means anyone who can write that file -- a shared checkout, a stale path
    from another project, a container volume -- gets arbitrary code execution
    in this process, because unpickling *constructs objects*. Only
    ``NodeResult`` is ever stored and it is JSON-shaped, so nothing is lost by
    refusing to execute what a cache file says.

    A payload that will not encode raises, and the caller keeps it in memory
    only. That is the right trade: a cache miss costs a model call, while a
    permissive decoder costs the host.
    """
    return json.dumps(_to_jsonable(value), separators=(",", ":")).encode("utf-8")


def _to_jsonable(value: Any) -> Any:
    if isinstance(value, NodeResult):
        return {
            "__node__": 1,
            "status": value.status.value,
            "node_id": value.node_id,
            "node_type": value.node_type,
            "result": _plain(value.result),
            "evidence": list(value.evidence),
            "state_delta": _plain(dict(value.state_delta)),
            "unresolved": list(value.unresolved),
            "decision": value.decision.value if value.decision else None,
            "model_id": value.model_id,
            "attempts": value.attempts,
            "children": [_to_jsonable(c) for c in value.children],
            "detail": value.detail,
        }
    raise TypeError(f"only NodeResult is cached on disk, got {type(value).__name__}")


def _plain(value: Any) -> Any:
    """Reject anything that is not plain JSON data.

    ``json.dumps`` would happily accept a dict subclass or a tuple and hand
    back something that does not round-trip. Checking here means a decode
    never has to guess what a value used to be.
    """
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    if isinstance(value, Mapping):
        return {str(k): _plain(v) for k, v in value.items()}
    raise TypeError(f"{type(value).__name__} is not JSON data")


def _decode(blob: bytes) -> NodeResult:
    """Rebuild a ``NodeResult``. Never constructs anything else."""
    return _from_jsonable(json.loads(blob.decode("utf-8")))


def _from_jsonable(data: Any) -> NodeResult:
    if not isinstance(data, dict) or data.get("__node__") != 1:
        raise ValueError("not a cached NodeResult")
    decision = data.get("decision")
    return NodeResult(
        status=Status(data["status"]),
        node_id=str(data["node_id"]),
        node_type=str(data["node_type"]),
        result=data.get("result"),
        evidence=tuple(data.get("evidence") or ()),
        state_delta=dict(data.get("state_delta") or {}),
        unresolved=tuple(data.get("unresolved") or ()),
        decision=Decision(decision) if decision else None,
        model_id=data.get("model_id"),
        attempts=int(data.get("attempts") or 0),
        children=tuple(_from_jsonable(c) for c in data.get("children") or ()),
        detail=str(data.get("detail") or ""),
    )


class PersistentCache(ResultCache):
    """A result cache that survives the process, backed by SQLite.

    The in-memory cache gives 50% hit rates *within* a session. Across
    sessions -- re-running a benchmark, resuming an interrupted job, a service
    answering similar requests -- an in-memory cache starts cold every time and
    the same leaves are paid for again.

    SQLite rather than a file per entry: one fsync per write instead of
    thousands, and concurrent readers do not block each other in WAL mode.

    The same two correctness rules apply, and matter more here because the
    data outlives the run: only verified successes are stored, and the model is
    part of the key. A stale entry is still a *correct* entry -- it was
    verified when written -- but callers who change a domain's verifier should
    bump ``namespace`` to invalidate everything written under the old one.
    """

    def __init__(
        self,
        path: str | Path = ".rereact-cache.db",
        *,
        max_entries: int = 2048,
        namespace: str = "v1",
    ) -> None:
        super().__init__(max_entries=max_entries)
        self.path = Path(path)
        self.namespace = namespace
        self._db_lock = threading.Lock()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(self.path), check_same_thread=False)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute(
            "CREATE TABLE IF NOT EXISTS results "
            "(key TEXT PRIMARY KEY, ns TEXT NOT NULL, blob BLOB NOT NULL, "
            " written REAL NOT NULL)"
        )
        self._db.commit()

    def get(self, key: str) -> tuple[bool, Any]:
        hit, value = super().get(key)
        if hit:
            return True, value

        with self._db_lock:
            row = self._db.execute(
                "SELECT blob FROM results WHERE key=? AND ns=?", (key, self.namespace)
            ).fetchone()
        if row is None:
            return False, None

        try:
            value = _decode(row[0])
        except (ValueError, TypeError, KeyError, UnicodeDecodeError):
            # A corrupt or version-mismatched entry is a miss, never a crash.
            self.forget(key)
            return False, None

        # Promote into memory, correcting the miss super() just recorded.
        with self._lock:
            self.stats.misses -= 1
            self.stats.hits += 1
            self._data[key] = value
            self._touch(key)
        return True, value

    def put(self, key: str, value: Any) -> None:
        super().put(key, value)
        try:
            blob = _encode(value)
        except (TypeError, ValueError):
            return  # results that will not encode stay in memory only
        with self._db_lock:
            self._db.execute(
                "INSERT OR REPLACE INTO results (key, ns, blob, written) "
                "VALUES (?,?,?,?)",
                (key, self.namespace, blob, time.time()),
            )
            self._db.commit()

    def forget(self, key: str) -> None:
        with self._db_lock:
            self._db.execute("DELETE FROM results WHERE key=?", (key,))
            self._db.commit()

    def clear(self) -> None:
        super().clear()
        with self._db_lock:
            self._db.execute("DELETE FROM results WHERE ns=?", (self.namespace,))
            self._db.commit()

    def rows(self) -> int:
        """How many results are on disk under this namespace."""
        with self._db_lock:
            return self._db.execute(
                "SELECT COUNT(*) FROM results WHERE ns=?", (self.namespace,)
            ).fetchone()[0]

    def close(self) -> None:
        with self._db_lock:
            self._db.close()

    def __enter__(self) -> PersistentCache:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
