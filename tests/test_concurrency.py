"""Concurrency and caching.

Two claims under test: a parallel run produces the same tree as a sequential
one, and the cache never returns a result for a different problem.
"""

from __future__ import annotations

import threading
import time

import pytest

from conftest import make_state, weak_above
from rereact import build_harness
from rereact.concurrency import Parallelism, ResultCache, map_siblings
from rereact.domains.textops import TextOpsDomain
from rereact.policy import Budget

TASK = "Extract revenue and headcount from the report."


# -- cache keys ---------------------------------------------------------


def test_same_problem_hits_and_different_context_misses():
    a = ResultCache.key("m", "field", "find revenue in section 1")
    b = ResultCache.key("m", "field", "find revenue in section 1")
    c = ResultCache.key("m", "field", "find revenue in section 2")
    assert a == b
    assert a != c, "different evidence is a different problem"


def test_different_model_is_a_different_key():
    small = ResultCache.key("small", "field", "same context")
    large = ResultCache.key("large", "field", "same context")
    assert small != large, "a weak model's answer must not be served for a strong one"


def test_different_node_type_is_a_different_key():
    assert ResultCache.key("m", "field", "x") != ResultCache.key("m", "section", "x")


def test_hit_and_miss_accounting():
    cache = ResultCache()
    key = ResultCache.key("m", "t", "ctx")
    assert cache.get(key) == (False, None)
    cache.put(key, "value")
    assert cache.get(key) == (True, "value")
    assert cache.stats.hits == 1
    assert cache.stats.misses == 1
    assert cache.stats.hit_rate == 0.5


def test_none_is_a_legal_cached_value():
    cache = ResultCache()
    key = ResultCache.key("m", "t", "ctx")
    cache.put(key, None)
    hit, value = cache.get(key)
    assert hit is True and value is None


def test_lru_evicts_the_oldest():
    cache = ResultCache(max_entries=2)
    keys = [ResultCache.key("m", "t", f"ctx{i}") for i in range(3)]
    cache.put(keys[0], 0)
    cache.put(keys[1], 1)
    cache.get(keys[0])  # refresh the first
    cache.put(keys[2], 2)
    assert cache.get(keys[1])[0] is False, "least recently used should be gone"
    assert cache.get(keys[0])[0] is True
    assert cache.stats.evictions == 1


def test_cache_rejects_a_silly_size():
    with pytest.raises(ValueError):
        ResultCache(max_entries=0)


def test_cache_is_thread_safe():
    cache = ResultCache(max_entries=500)

    def worker(n: int) -> None:
        for i in range(100):
            key = ResultCache.key("m", "t", f"{n}-{i}")
            cache.put(key, i)
            cache.get(key)

    threads = [threading.Thread(target=worker, args=(n,)) for n in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert cache.stats.hits == 800
    assert len(cache) <= 500


# -- sibling mapping ----------------------------------------------------


def test_sequential_and_parallel_agree_on_order():
    items = list(range(8))

    def work(i: int) -> int:
        time.sleep(0.001 * ((i * 7) % 5))  # vary completion order
        return i * i

    serial = map_siblings(items, work, Parallelism(max_workers=1))
    concurrent = map_siblings(items, work, Parallelism(max_workers=4))
    assert serial == concurrent == [i * i for i in items]


def test_parallel_is_actually_concurrent():
    def slow(i: int) -> int:
        time.sleep(0.05)
        return i

    items = list(range(8))
    started = time.perf_counter()
    map_siblings(items, slow, Parallelism(max_workers=8))
    elapsed = time.perf_counter() - started
    assert elapsed < 0.05 * len(items) * 0.6, f"took {elapsed:.3f}s; not parallel"


def test_small_batches_stay_sequential():
    seen: list[int] = []

    def work(i: int) -> int:
        seen.append(threading.get_ident())
        return i

    map_siblings([1], work, Parallelism(max_workers=4, min_batch=2))
    assert len(set(seen)) == 1, "a single child should not spawn a pool"


def test_stop_early_truncates_in_both_modes():
    def work(i: int) -> int:
        return i

    for workers in (1, 4):
        out = map_siblings(
            list(range(10)),
            work,
            Parallelism(max_workers=workers),
            stop_early=lambda r: r >= 3,
        )
        assert out == [0, 1, 2, 3], f"workers={workers}"


def test_empty_input_is_fine():
    assert map_siblings([], lambda x: x, Parallelism(max_workers=4)) == []


def test_worker_count_must_be_positive():
    with pytest.raises(ValueError):
        Parallelism(max_workers=0)


# -- end to end ---------------------------------------------------------


def _harness(**kwargs):
    return build_harness(
        TextOpsDomain(),
        [(weak_above(1, "narrow"), 1.0)],
        budget=Budget(max_depth=4),
        **kwargs,
    )


def test_parallel_run_gives_the_same_answer_as_sequential():
    serial = _harness(parallelism=Parallelism(max_workers=1)).run(TASK, make_state())
    concurrent = _harness(parallelism=Parallelism(max_workers=4)).run(TASK, make_state())

    assert serial.ok and concurrent.ok
    assert serial.result.result == concurrent.result.result
    assert serial.stats.leaves == concurrent.stats.leaves
    assert serial.tree() == concurrent.tree(), "the tree must not depend on scheduling"


def test_cache_cuts_calls_on_a_repeated_task():
    cache = ResultCache()
    harness = _harness(cache=cache)

    first = harness.run(TASK, make_state())
    calls_cold = first.stats.calls
    second = harness.run(TASK, make_state())

    assert second.ok
    assert second.result.result == first.result.result
    assert second.stats.calls < calls_cold, "a repeated task should reuse leaves"
    assert cache.stats.hits > 0


def test_rejected_results_are_not_cached():
    """A cached failure would make every retry instant and useless.

    ``weak_above(0)`` hallucinates on every call, so the grounding check
    rejects every leaf. Nothing may be stored.
    """
    cache = ResultCache()
    harness = build_harness(
        TextOpsDomain(),
        [(weak_above(0, "liar"), 1.0)],
        budget=Budget(max_depth=3),
        cache=cache,
    )
    report = harness.run(TASK, make_state())

    assert not report.ok
    assert report.stats.verifier_failures > 0
    assert cache.stats.stores == 0, "a rejected result must never enter the cache"

    # And a re-run must still do the work rather than serve a cached failure.
    again = harness.run(TASK, make_state())
    assert not again.ok
    assert again.stats.calls > 0


def test_a_mixed_run_caches_only_the_verified_parts():
    """Partial progress is reusable; the failed part is not."""
    cache = ResultCache()
    harness = build_harness(
        TextOpsDomain(),
        [(weak_above(1, "narrow"), 1.0)],
        budget=Budget(max_depth=4),
        cache=cache,
    )
    report = harness.run(TASK, make_state())
    assert report.ok

    verified_leaves = sum(1 for leaf in report.leaves() if leaf.ok)
    assert cache.stats.stores <= verified_leaves, (
        "stores must not exceed the number of verified leaves"
    )


def test_cache_is_off_by_default():
    assert _harness().cache is None


# -- the persistent cache is a trust boundary ---------------------------


def _node(**kw):
    from rereact.types import NodeResult, Status

    base = dict(
        status=Status.SUCCESS, node_id="n1", node_type="field", result={"a": 1}
    )
    base.update(kw)
    return NodeResult(**base)


def test_a_result_survives_a_restart(tmp_path):
    from rereact.concurrency import PersistentCache
    from rereact.types import Decision, Status

    path = tmp_path / "c.db"
    want = _node(
        result={"x": [1, 2, "three"], "y": None},
        evidence=("e1", "e2"),
        decision=Decision.EXECUTE,
        model_id="m",
        attempts=2,
        detail="d",
        children=(_node(node_id="n2", node_type="span", status=Status.PARTIAL),),
    )
    with PersistentCache(path, namespace="ns") as first:
        first.put("k", want)

    with PersistentCache(path, namespace="ns") as second:
        hit, got = second.get("k")

    assert hit
    assert got.result == want.result
    assert got.evidence == want.evidence
    assert got.decision is want.decision
    assert got.attempts == 2
    assert got.children[0].node_id == "n2"
    assert got.children[0].status is Status.PARTIAL


def test_a_namespace_isolates_entries(tmp_path):
    from rereact.concurrency import PersistentCache

    path = tmp_path / "c.db"
    with PersistentCache(path, namespace="a") as a:
        a.put("k", _node())
    with PersistentCache(path, namespace="b") as b:
        assert b.get("k") == (False, None)


def test_the_cache_does_not_execute_what_a_file_tells_it_to(tmp_path):
    """The stored blob is data, never code.

    This cache is a file on disk, and under the MCP server its path comes from
    an environment variable -- a shared checkout, a stale path from another
    project or a container volume all mean someone else may be able to write
    it. Unpickling would hand that writer arbitrary code execution, because
    unpickling *constructs objects*. Only NodeResult is ever stored and it is
    JSON-shaped, so refusing to execute a cache file costs nothing.
    """
    import os
    import pickle
    import sqlite3

    from rereact.concurrency import PersistentCache

    marker = tmp_path / "executed"

    class Exploit:
        def __reduce__(self):
            return (os.rename, (str(tmp_path / "bait"), str(marker)))

    (tmp_path / "bait").write_text("x", encoding="utf-8")
    path = tmp_path / "c.db"
    with PersistentCache(path, namespace="ns") as cache:
        cache.put("k", _node())

    db = sqlite3.connect(path)
    db.execute("UPDATE results SET blob=? WHERE key='k'", (pickle.dumps(Exploit()),))
    db.commit()
    db.close()

    with PersistentCache(path, namespace="ns") as cache:
        assert cache.get("k") == (False, None), "a poisoned entry must miss"
        assert cache.rows() == 0, "a poisoned entry must be evicted"

    assert not marker.exists(), "the cache executed code from its own file"


def test_a_corrupt_entry_is_a_miss_not_a_crash(tmp_path):
    import sqlite3

    from rereact.concurrency import PersistentCache

    path = tmp_path / "c.db"
    with PersistentCache(path, namespace="ns") as cache:
        cache.put("k", _node())
    db = sqlite3.connect(path)
    db.execute("UPDATE results SET blob=? WHERE key='k'", (b"\xff\xfe not json",))
    db.commit()
    db.close()

    with PersistentCache(path, namespace="ns") as cache:
        assert cache.get("k") == (False, None)


def test_a_payload_that_will_not_encode_stays_in_memory(tmp_path):
    """A cache miss costs one model call; a permissive decoder costs the host.
    Results that are not plain JSON data are kept in memory and never written."""
    from rereact.concurrency import PersistentCache

    class Opaque:
        pass

    path = tmp_path / "c.db"
    with PersistentCache(path, namespace="ns") as cache:
        cache.put("k", _node(result=Opaque()))
        assert cache.get("k")[0], "it should still serve from memory"
        assert cache.rows() == 0, "it must not reach disk"

    with PersistentCache(path, namespace="ns") as fresh:
        assert fresh.get("k") == (False, None)


def test_a_changed_system_prompt_is_a_different_key():
    """A domain's ``_SYSTEM`` is sent with every leaf call but never appears in
    the rendered context. Without it in ``cache_inputs`` a prompt edit would
    quietly serve answers that were generated under the previous wording."""
    from rereact.domains import ledger, textops

    def key(domain, node, env):
        harness = build_harness(domain, [(weak_above(1, "m"), 1.0)])
        return harness._cache_key("m", _context(harness, node, env), env)

    def _context(harness, node, env):
        from rereact.context import GlobalGoal, NodeContext

        return NodeContext(node=node, global_goal=GlobalGoal("t"), evidence=())

    state = make_state()
    node = textops.TextOpsDomain().root(TASK, state)
    before = key(textops.TextOpsDomain(), node, state)
    original = textops._SYSTEM
    try:
        textops._SYSTEM = original + " Answer in French."
        after = key(textops.TextOpsDomain(), node, state)
    finally:
        textops._SYSTEM = original
    assert before != after

    env = ledger.LedgerState(document="Revenue is 5.", quantities={"revenue": 5.0})
    env.expression = ledger.Expr(op="value", name="revenue")
    lnode = ledger.LedgerDomain().root("q", env)
    lbefore = key(ledger.LedgerDomain(), lnode, env)
    loriginal = ledger._SYSTEM
    try:
        ledger._SYSTEM = loriginal + " Answer in French."
        lafter = key(ledger.LedgerDomain(), lnode, env)
    finally:
        ledger._SYSTEM = loriginal
    assert lbefore != lafter

