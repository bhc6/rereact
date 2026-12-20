"""Command line entry point: ``rereact demo`` and ``rereact bench``.

Both run offline by default against scripted models whose failure modes are
deterministic, so the control flow can be seen without a GPU or an API key.
``--live`` swaps in a real OpenAI-compatible endpoint.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Sequence

from . import __version__
from .baselines import FixedDepthBaseline, FlatBaseline
from .bench import extraction_suite, run_bench
from .capability import CapabilityTable, Ladder, ModelTier
from .domains.textops import FieldSpec, TextOpsDomain, TextOpsState
from .harness import Harness
from .policy import Budget, RetryPolicy
from .providers import OpenAICompatProvider
from .providers.base import ScriptedProvider

_DOC = """# Acme Q3 Report

## Revenue
Total revenue for the quarter was 4.2 million dollars.

## Headcount
The company employed 312 people at period end.

## Offices
The head office remains in Oslo.
"""

_TRUTH = {"revenue": "4.2 million dollars", "headcount": "312", "city": "Oslo"}
_FIELDS = [
    FieldSpec("revenue", "total revenue figure"),
    FieldSpec("headcount", "number of employees"),
    FieldSpec("city", "location of the head office"),
]


def _demo_env() -> TextOpsState:
    return TextOpsState(document=_DOC, fields=list(_FIELDS))


#: Patterns that read a value out of whatever document the model was given.
#: Using the text rather than a hard-coded answer key is what lets the same
#: scripted model face the randomised bench documents as well as the demo one.
_READERS = {
    "revenue": re.compile(r"revenue for the quarter was ([\d.]+ million dollars)", re.I),
    "headcount": re.compile(r"employed (\d+) people", re.I),
    "city": re.compile(r"head office remains in (\w+)", re.I),
}


def _scripted(limit: int, model_id: str) -> ScriptedProvider:
    """A model that only copes with ``limit`` fields per call.

    Within its limit it reads the answer out of the text, like a competent
    small model. Beyond it, it invents a plausible-sounding value, which the
    grounding check rejects -- a stand-in for the real effect that accuracy
    falls as the number of things tracked at once rises.
    """

    def respond(prompt: str) -> str:
        m = re.search(r"exactly these keys: (.+)$", prompt, re.MULTILINE)
        if m:
            keys = [k.strip() for k in m.group(1).split(",")]
        else:
            m = re.search(r'Reply with exactly: \{"(\w+)"', prompt)
            keys = [m.group(1)] if m else []

        body = prompt.split("TEXT:", 1)[-1]
        if len(keys) > limit:
            return json.dumps({k: "a healthy amount" for k in keys})

        out: dict[str, str | None] = {}
        for key in keys:
            reader = _READERS.get(key)
            found = reader.search(body) if reader else None
            out[key] = found.group(1) if found else None
        return json.dumps(out)

    return ScriptedProvider(respond, model_id=model_id)


def _providers(args: argparse.Namespace):
    """Build the ladder: scripted by default, live endpoints with ``--live``."""
    if args.live:
        small = OpenAICompatProvider(args.live, base_url=args.base_url, api_key=args.api_key)
        tiers = [(small, 1.0)]
        if args.escalate:
            big = OpenAICompatProvider(
                args.escalate, base_url=args.base_url, api_key=args.api_key
            )
            tiers.append((big, args.escalate_cost))
        return tiers
    return [(_scripted(1, "small-2b"), 1.0), (_scripted(9, "large-9b"), 8.0)]


def _build(tiers, *, budget: Budget, capability: CapabilityTable | None = None):
    providers = {p.model_id: p for p, _ in tiers}
    ladder = Ladder(tuple(ModelTier(p.model_id, c) for p, c in tiers))
    return Harness(
        domain=TextOpsDomain(),
        providers=providers,
        ladder=ladder,
        budget=budget,
        retry=RetryPolicy(max_attempts=3),
        capability=capability or CapabilityTable(),
    )


def cmd_demo(args: argparse.Namespace) -> int:
    tiers = _providers(args)
    harness = _build(tiers, budget=Budget(max_depth=args.max_depth))
    report = harness.run("Extract revenue, headcount and city from the report.", _demo_env())

    print(report.summary())
    print()
    print(report.tree())
    print()
    print("result:", json.dumps(report.result.result, ensure_ascii=False))
    if not args.live:
        correct = report.result.result == _TRUTH
        print("exact match:", correct)
    print()
    print("what each model proved it can do:")
    print(harness.capability.report())

    if args.save:
        print(f"\nwrote {report.save(args.save)}")
    return 0 if report.ok else 1


def cmd_bench(args: argparse.Namespace) -> int:
    tiers = _providers(args)
    providers = {p.model_id: p for p, _ in tiers}
    ladder = Ladder(tuple(ModelTier(p.model_id, c) for p, c in tiers))
    budget = Budget(max_depth=args.max_depth)
    base_only = Ladder((ladder.base,))

    systems = [
        ("rereact", _build(tiers, budget=budget)),
        (
            "flat",
            FlatBaseline(
                domain=TextOpsDomain(),
                providers=providers,
                ladder=base_only,
                budget=budget,
            ),
        ),
        (
            "fixed-depth-1",
            FixedDepthBaseline(
                domain=TextOpsDomain(),
                providers=providers,
                ladder=base_only,
                budget=budget,
                depth=1,
            ),
        ),
        (
            "fixed-depth-2",
            FixedDepthBaseline(
                domain=TextOpsDomain(),
                providers=providers,
                ladder=base_only,
                budget=budget,
                depth=2,
            ),
        ),
    ]

    tasks = list(extraction_suite(args.n, seed=args.seed))
    print(f"{len(tasks)} tasks x {len(systems)} systems\n")
    result = run_bench(systems, tasks)
    print(result.table())
    print(
        "\nverified = the harness's own verifier passed; "
        "exact = the answer matched ground truth."
    )
    print("A gap between them means the verifier is too weak.")

    if args.save:
        print(f"\nwrote {result.save(args.save)}")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="rereact", description="capability-bounded recursive agent harness"
    )
    parser.add_argument("--version", action="version", version=f"rereact {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    def shared(p: argparse.ArgumentParser) -> None:
        p.add_argument("--live", metavar="MODEL", help="use a real model, e.g. qwen3.5:2b")
        p.add_argument("--escalate", metavar="MODEL", help="model for the higher tier")
        p.add_argument("--escalate-cost", type=float, default=8.0)
        p.add_argument("--base-url", default=None, help="OpenAI-compatible endpoint")
        p.add_argument("--api-key", default=None)
        p.add_argument("--max-depth", type=int, default=4)
        p.add_argument("--save", metavar="PATH", help="write JSON results here")

    demo = sub.add_parser("demo", help="run one task and print the execution tree")
    shared(demo)
    demo.set_defaults(func=cmd_demo)

    bench = sub.add_parser("bench", help="compare ReReAct against its baselines")
    shared(bench)
    bench.add_argument("-n", type=int, default=12, help="number of tasks")
    bench.add_argument("--seed", type=int, default=7)
    bench.set_defaults(func=cmd_bench)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
