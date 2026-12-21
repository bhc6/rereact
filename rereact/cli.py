"""Command line interface for coding, demonstrations and benchmarks.

The demo and bench run offline by default against scripted models whose failure modes are
deterministic, so the control flow can be seen without a GPU or an API key.
``--live`` swaps in a real OpenAI-compatible endpoint.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import TextIO

from . import __version__
from .baselines import fixed_depth_baseline, flat_baseline
from .bench import extraction_suite, run_bench
from .capability import CapabilityTable, Ladder, ModelTier
from .coding import CodingScheduler, DshEditor
from .concurrency import Parallelism
from .config import load_dotenv
from .domains.textops import FieldSpec, TextOpsDomain, TextOpsState
from .errors import BudgetExhausted, ProviderError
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

    systems = [
        ("rereact", _build(tiers, budget=budget)),
        ("flat", flat_baseline(TextOpsDomain(), providers, ladder, budget=budget)),
        (
            "fixed-depth-1",
            fixed_depth_baseline(
                TextOpsDomain(), providers, ladder, depth=1, budget=budget
            ),
        ),
        (
            "fixed-depth-2",
            fixed_depth_baseline(
                TextOpsDomain(), providers, ladder, depth=2, budget=budget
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


def _write_code_output(text: str, stream: TextIO) -> None:
    if (
        os.name == "nt"
        and not stream.isatty()
        and not os.getenv("PYTHONIOENCODING")
        and hasattr(stream, "buffer")
    ):
        stream.flush()
        stream.buffer.write((text + "\n").encode("utf-8", "backslashreplace"))
        stream.buffer.flush()
        return
    try:
        print(text, file=stream, flush=True)
    except UnicodeEncodeError as error:
        safe = text.encode(error.encoding, "backslashreplace").decode(error.encoding)
        print(safe, file=stream, flush=True)


def cmd_code(args: argparse.Namespace) -> int:
    if args.steps < 1 or args.workers < 1 or args.check == [] or not args.task.strip():
        print("Supply a task, positive limits and a command after --check.", file=sys.stderr)
        return 2

    def notify(message: str) -> None:
        _write_code_output(message, sys.stderr)

    try:
        if args.env:
            load_dotenv(args.env.resolve(strict=True))
        base = os.getenv("REREACT_BASE_URL")
        key = os.getenv("REREACT_API_KEY")
        if not base and not key and os.getenv("QWEN_TOKEN_PLAN_BASE_URL"):
            base = os.environ["QWEN_TOKEN_PLAN_BASE_URL"]
            key = os.getenv("QWEN_TOKEN_PLAN_API_KEY")
        provider = OpenAICompatProvider(
            args.model, base_url=base, api_key=key, timeout=90, max_retries=0
        )
        with DshEditor(args.cwd, write=args.write) as editor:
            scheduler = CodingScheduler(
                provider,
                editor,
                budget=Budget(max_calls=args.steps),
                parallelism=Parallelism(args.workers),
                check=args.check or (),
                notify=notify,
            )
            result = scheduler.run(args.task)
    except KeyboardInterrupt:
        notify("Coding task cancelled")
        return 130
    except ProviderError as error:
        status = re.search(r"HTTP \d+", str(error))
        detail = status.group() if status else "check the endpoint and model configuration"
        notify(f"Model request failed ({detail})")
        return 1
    except (
        BudgetExhausted,
        OSError,
        RuntimeError,
        ValueError,
        subprocess.SubprocessError,
    ) as error:
        notify(str(error))
        return 1
    _write_code_output(result.summary, sys.stdout)
    verification = "check passed" if result.verified else "unverified (no --check)"
    notify(f"{result.calls} model calls, files edited {len(result.edited)}, {verification}")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="rereact", description="capability-bounded recursive agent harness"
    )
    parser.add_argument("--version", action="version", version=f"rereact {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    code = sub.add_parser(
        "code", help="inspect or edit a workspace with DeepSeek Harness tools"
    )
    code.add_argument("task", help="coding task or question")
    code.add_argument("--model", required=True, help="model supporting function calls")
    code.add_argument("--cwd", type=Path, default=Path.cwd(), help="target workspace")
    code.add_argument("--env", type=Path, help="trusted provider settings file")
    code.add_argument(
        "--write", action="store_true", help="permit direct edits without prompts"
    )
    code.add_argument("--steps", type=int, default=16, help="maximum model turns")
    code.add_argument("--workers", type=int, default=4, help="maximum simultaneous views")
    code.add_argument(
        "--check",
        nargs=argparse.REMAINDER,
        metavar="COMMAND",
        help="run this trusted command in the workspace before accepting (must come last)",
    )
    code.set_defaults(func=cmd_code)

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
