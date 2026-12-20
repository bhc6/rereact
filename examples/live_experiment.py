"""Run the harness against real models and report the numbers.

Produces the table the project exists to produce: for each model, what the
harness achieves versus flat execution on the same tasks, and how often it had
to escalate.

    python examples/live_experiment.py --env D:/master/.env \
        --models qwen3.6-flash,qwen3.8-flash --n 6

Costs real tokens. Start with ``--n 2`` and one model.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from rereact.baselines import fixed_depth_baseline, flat_baseline  # noqa: E402
from rereact.bench import extraction_suite, ledger_suite, run_bench  # noqa: E402
from rereact.capability import CapabilityTable, Ladder, ModelTier  # noqa: E402
from rereact.config import load_dotenv  # noqa: E402
from rereact.domains.ledger import LedgerDomain  # noqa: E402
from rereact.domains.textops import TextOpsDomain  # noqa: E402
from rereact.harness import Harness  # noqa: E402
from rereact.policy import Budget, RetryPolicy  # noqa: E402
from rereact.providers import OpenAICompatProvider  # noqa: E402


def resolve_endpoint(args: argparse.Namespace) -> tuple[str, str]:
    """Find a base URL and key, preferring explicit flags over the env file."""
    base = args.base_url or os.environ.get("REREACT_BASE_URL")
    key = args.api_key or os.environ.get("REREACT_API_KEY")

    # Fall back to any provider-specific pair present in the env file.
    for prefix in ("QWEN_TOKEN_PLAN", "OPENAI", "OPENROUTER", "QWEN"):
        if base and key:
            break
        base = base or os.environ.get(f"{prefix}_BASE_URL")
        key = key or os.environ.get(f"{prefix}_API_KEY")

    if not base:
        raise SystemExit("no base URL found; pass --base-url or set REREACT_BASE_URL")
    if not key:
        raise SystemExit("no API key found; pass --api-key or set REREACT_API_KEY")
    return base, key


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--env", default=".env", help="path to a .env file")
    p.add_argument("--models", required=True, help="comma-separated, cheapest first")
    p.add_argument("--base-url", default=None)
    p.add_argument("--api-key", default=None)
    p.add_argument(
        "--domain",
        choices=("ledger", "extraction"),
        default="ledger",
        help="ledger = arithmetic composition; extraction = field extraction",
    )
    p.add_argument("-n", type=int, default=6, help="tasks per system")
    p.add_argument("--seed", type=int, default=7)
    p.add_argument(
        "--depth",
        type=int,
        default=3,
        help="ledger: how many operations must be composed",
    )
    p.add_argument(
        "--interference",
        type=int,
        default=8,
        help=(
            "ledger: near-miss line items whose names shadow the quantities "
            "asked for. This is the knob that discriminates -- depth alone "
            "does not (flat scores 100%% on an 81-leaf expression)."
        ),
    )
    p.add_argument(
        "--distractors",
        type=int,
        default=2,
        help="extraction: near-miss values planted in each document",
    )
    p.add_argument("--max-depth", type=int, default=4)
    p.add_argument("--timeout", type=float, default=120.0)
    p.add_argument("--save", default="results/live.json")
    p.add_argument(
        "--escalate",
        action="store_true",
        help="give the harness the full ladder; otherwise each model runs alone",
    )
    args = p.parse_args(argv)

    loaded = load_dotenv(args.env)
    if loaded:
        print(f"loaded {len(loaded)} variables from {args.env}")
    base_url, api_key = resolve_endpoint(args)
    print(f"endpoint: {base_url}\n")

    names = [m.strip() for m in args.models.split(",") if m.strip()]
    providers = [
        OpenAICompatProvider(
            name, base_url=base_url, api_key=api_key, timeout=args.timeout
        )
        for name in names
    ]
    # Cost units are relative: later entries in --models are assumed pricier.
    tiers = [(prov, float(4**i)) for i, prov in enumerate(providers)]
    budget = Budget(max_depth=args.max_depth, max_calls=120)

    if args.domain == "ledger":
        make_domain = LedgerDomain
        tasks = list(
            ledger_suite(
                args.n,
                seed=args.seed,
                depth=args.depth,
                interference=args.interference,
            )
        )
    else:
        make_domain = TextOpsDomain
        tasks = list(
            extraction_suite(args.n, seed=args.seed, distractors=args.distractors)
        )

    systems: list[tuple[str, object]] = []
    for i, (prov, cost) in enumerate(tiers):
        ladder_tiers = tiers[i:] if args.escalate else [(prov, cost)]
        ladder = Ladder(tuple(ModelTier(p.model_id, c) for p, c in ladder_tiers))
        pmap = {p.model_id: p for p, _ in ladder_tiers}
        systems.append(
            (
                f"rereact/{prov.model_id}",
                Harness(
                    domain=make_domain(),
                    providers=pmap,
                    ladder=ladder,
                    budget=budget,
                    retry=RetryPolicy(max_attempts=3),
                    capability=CapabilityTable(),
                ),
            )
        )
        solo = Ladder((ModelTier(prov.model_id, cost),))
        pm = {prov.model_id: prov}
        systems.append(
            (
                f"flat/{prov.model_id}",
                flat_baseline(make_domain(), pm, solo, budget=budget),
            )
        )
        systems.append(
            (
                f"fixed1/{prov.model_id}",
                fixed_depth_baseline(make_domain(), pm, solo, depth=1, budget=budget),
            )
        )

    print(f"{len(tasks)} tasks x {len(systems)} systems\n")
    started = time.time()

    def progress(outcome) -> None:
        mark = "ok " if outcome.exact else ("v  " if outcome.ok else "   ")
        print(
            f"  {mark} {outcome.system:<28} {outcome.task_id:<22} "
            f"calls={outcome.calls:<3} esc={outcome.escalations} "
            f"{outcome.seconds:5.1f}s"
            + (f"  [{outcome.error}]" if outcome.error else ""),
            flush=True,
        )

    result = run_bench(systems, tasks, on_result=progress)

    print(f"\ndone in {time.time() - started:.0f}s\n")
    print(result.table())
    print(
        "\nverified = the harness's verifier passed; exact = matched ground truth.\n"
        "A gap between them means the verifier is too weak to trust."
    )
    if args.save:
        print(f"\nwrote {result.save(args.save)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
