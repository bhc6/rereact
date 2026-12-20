"""Measure what concurrency and caching are worth on real models.

The claim under test: because siblings are independent, wall-clock should
track the tree's **depth**, not its node count. A 2-level tree with 8 leaves
ought to cost roughly 2 sequential model calls of latency, not 8.

    python examples/latency_experiment.py --env .env --models qwen3.6-flash

Costs real tokens -- each configuration re-runs the same tasks.
"""

from __future__ import annotations

import argparse
import os
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from rereact.bench import ledger_suite  # noqa: E402
from rereact.capability import CapabilityTable, Ladder, ModelTier  # noqa: E402
from rereact.concurrency import Parallelism, ResultCache  # noqa: E402
from rereact.config import load_dotenv  # noqa: E402
from rereact.domains.ledger import LedgerDomain  # noqa: E402
from rereact.harness import Harness  # noqa: E402
from rereact.policy import Budget, RetryPolicy  # noqa: E402
from rereact.providers import OpenAICompatProvider  # noqa: E402


def build(
    provider,
    *,
    workers: int,
    cache: ResultCache | None,
    max_depth: int,
    max_batch: int = 1,
) -> Harness:
    return Harness(
        domain=LedgerDomain(max_batch=max_batch),
        providers={provider.model_id: provider},
        ladder=Ladder((ModelTier(provider.model_id, 1.0),)),
        budget=Budget(max_depth=max_depth, max_calls=200),
        retry=RetryPolicy(max_attempts=3),
        capability=CapabilityTable(),
        parallelism=Parallelism(max_workers=workers),
        cache=cache,
    )


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--env", default=".env")
    p.add_argument("--models", default="qwen3.6-flash")
    p.add_argument("--base-url", default=None)
    p.add_argument("--api-key", default=None)
    p.add_argument("-n", type=int, default=4)
    p.add_argument("--seed", type=int, default=11)
    p.add_argument("--depth", type=int, default=5, help="composition depth")
    p.add_argument("--max-depth", type=int, default=8)
    p.add_argument("--workers", type=int, default=8)
    p.add_argument(
        "--max-batch",
        type=int,
        default=8,
        help="leaves a single call may carry; width is still earned per model",
    )
    p.add_argument(
        "--repeats",
        type=int,
        default=2,
        help="passes over the task set; >1 is what exercises the cache",
    )
    args = p.parse_args(argv)

    load_dotenv(args.env)
    base = (
        args.base_url
        or os.environ.get("REREACT_BASE_URL")
        or os.environ.get("QWEN_TOKEN_PLAN_BASE_URL")
    )
    key = (
        args.api_key
        or os.environ.get("REREACT_API_KEY")
        or os.environ.get("QWEN_TOKEN_PLAN_API_KEY")
    )
    if not base or not key:
        raise SystemExit("set REREACT_BASE_URL and REREACT_API_KEY, or pass --base-url/--api-key")

    model = args.models.split(",")[0].strip()
    provider = OpenAICompatProvider(model, base_url=base, api_key=key, timeout=120)
    tasks = list(ledger_suite(args.n, seed=args.seed, depth=args.depth))
    print(
        f"model={model}  tasks={args.n}  composition depth={args.depth}  "
        f"repeats={args.repeats}\n"
    )

    configs = [
        ("sequential", 1, None, 1),
        (f"parallel x{args.workers}", args.workers, None, 1),
        (f"parallel x{args.workers} + cache", args.workers, ResultCache(), 1),
        (
            f"parallel x{args.workers} + cache + batch",
            args.workers,
            ResultCache(),
            args.max_batch,
        ),
    ]

    rows = []
    for label, workers, cache, max_batch in configs:
        harness = build(
            provider,
            workers=workers,
            cache=cache,
            max_depth=args.max_depth,
            max_batch=max_batch,
        )
        times, calls, leaves, ok = [], [], [], 0
        saved = 0
        started = time.perf_counter()
        # Each task is run ``repeats`` times. One pass measures nothing about
        # caching -- there is no earlier work to reuse. Real agent workloads
        # revisit sub-problems constantly (a retried subtree, the same lookup
        # under two parents), which is what the second pass stands in for.
        for _ in range(args.repeats):
            for task in tasks:
                t0 = time.perf_counter()
                report = harness.run(task.prompt, task.make_env())
                times.append(time.perf_counter() - t0)
                calls.append(report.stats.calls)
                leaves.append(report.stats.leaves)
                saved += report.stats.calls_saved
                ok += 1 if report.ok else 0
        wall = time.perf_counter() - started
        total = len(tasks) * args.repeats
        hit_rate = cache.stats.hit_rate if cache else 0.0
        rows.append((label, wall, statistics.fmean(times), statistics.fmean(calls),
                     statistics.fmean(leaves), ok / total, hit_rate))
        print(
            f"  {label:<34} wall={wall:6.1f}s  "
            f"per-task={statistics.fmean(times):5.1f}s  "
            f"calls={statistics.fmean(calls):4.1f}  ok={ok}/{total}"
            + (f"  cache={hit_rate:.0%}" if cache else "")
            + (f"  saved={saved}" if saved else ""),
            flush=True,
        )

    base_wall = rows[0][1]
    print("\nspeedup vs sequential:")
    for label, wall, *_ in rows[1:]:
        print(f"  {label:<34} {base_wall / wall:.2f}x")
    print(
        "\nNote: leaves run concurrently only within one node's children, so the "
        "ceiling is set by tree width, not by the worker count."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
