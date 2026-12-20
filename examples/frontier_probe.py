"""Find the difficulty frontier: where does a real small model actually fail?

Both existing suites saturate -- modern small models read well, and the ledger's
quantities are stated plainly enough that lookups are trivial. A benchmark where
every system scores 100% measures nothing, so before claiming recursion helps,
this script finds a setting where flat execution genuinely breaks.

It sweeps difficulty knobs against the **flat baseline only** (one call per
task, retried). That is the cheapest possible probe: if flat still scores 100%,
the setting is too easy and no harness comparison there would mean anything.

    python examples/frontier_probe.py --env .env --models qwen3.6-flash -n 6

Costs real tokens. The sweep is small on purpose -- it is looking for a cliff,
not measuring its exact position.
"""

from __future__ import annotations

import argparse
import os
import random
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from rereact.baselines import flat_baseline  # noqa: E402
from rereact.capability import Ladder, ModelTier  # noqa: E402
from rereact.config import load_dotenv  # noqa: E402
from rereact.domains.ledger import (  # noqa: E402
    LedgerDomain,
    LedgerState,
    make_ledger_task,
)
from rereact.policy import Budget  # noqa: E402
from rereact.providers import OpenAICompatProvider  # noqa: E402


def probe(provider, tasks, *, max_depth: int = 10) -> tuple[float, float]:
    """Run the flat baseline over ``tasks``; return (exact rate, seconds)."""
    domain = LedgerDomain()
    ladder = Ladder((ModelTier(provider.model_id, 1.0),))
    correct = 0
    started = time.perf_counter()

    for question, state, truth in tasks:
        harness = flat_baseline(
            domain,
            {provider.model_id: provider},
            ladder,
            budget=Budget(max_depth=max_depth, max_calls=60),
        )
        env = LedgerState(
            document=state.document,
            quantities=dict(state.quantities),
            expression=state.expression,
        )
        report = harness.run(question, env)
        got = report.result.result
        if isinstance(got, (int, float)) and abs(float(got) - truth) <= 1e-6:
            correct += 1
    return correct / len(tasks), time.perf_counter() - started


def build_tasks(n: int, seed: int, **kw):
    rng = random.Random(seed)
    out = []
    for _ in range(n):
        question, state = make_ledger_task(rng, **kw)
        out.append((question, state, state.answer))
    return out


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--env", default=".env")
    p.add_argument("--models", default="qwen3.6-flash")
    p.add_argument("--base-url", default=None)
    p.add_argument("--api-key", default=None)
    p.add_argument("-n", type=int, default=6)
    p.add_argument("--seed", type=int, default=23)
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
    if not base:
        raise SystemExit("set REREACT_BASE_URL or pass --base-url")

    model = args.models.split(",")[0].strip()
    provider = OpenAICompatProvider(model, base_url=base, api_key=key, timeout=180)

    # Three axes, swept one at a time from the current saturating setting.
    # Composition depth is the one the design predicts should break first.
    # Depth was swept first and found NOT to be the frontier: flat execution
    # answers an 81-leaf expression at 100%. Interference is the axis that
    # actually bites -- near-miss line items whose names shadow the quantities
    # the question asks for.
    settings = [
        ("depth 3, interference 0", dict(depth=3, breadth=2, noise=4, interference=0)),
        ("depth 3, interference 4", dict(depth=3, breadth=2, noise=4, interference=4)),
        ("depth 3, interference 8", dict(depth=3, breadth=2, noise=4, interference=8)),
        ("depth 4, interference 8", dict(depth=4, breadth=2, noise=6, interference=8)),
        ("depth 4, interference 16", dict(depth=4, breadth=2, noise=6, interference=16)),
    ]

    print(f"model={model}  tasks per setting={args.n}  (flat baseline only)\n")
    print(f"{'setting':<30} {'leaves':>7} {'exact':>7} {'wall':>8}")
    print("-" * 56)

    frontier = None
    for label, kw in settings:
        tasks = build_tasks(args.n, args.seed, **kw)
        leaves = len(tasks[0][1].expression.leaves)
        rate, wall = probe(provider, tasks)
        print(f"{label:<30} {leaves:>7} {rate:>6.0%} {wall:>7.1f}s", flush=True)
        if frontier is None and rate < 0.6:
            frontier = (label, rate)

    print()
    if frontier:
        print(
            f"FRONTIER FOUND: flat execution drops to {frontier[1]:.0%} at "
            f"'{frontier[0]}'.\nThat setting discriminates -- a harness "
            f"comparison there measures something."
        )
    else:
        print(
            "NO FRONTIER in this range: flat execution stays above 60%\n"
            "everywhere, so no comparison here would be informative. The\n"
            "domain needs a harder axis, not a bigger sweep -- most likely\n"
            "interference (near-miss quantities) rather than more depth."
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
