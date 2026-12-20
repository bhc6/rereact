"""Does recursion replace compression? Measure the context, do not assert it.

The claim being tested is the one that decides whether this harness is a real
alternative to context engineering or just a different way to spend tokens:

    A flat agent's context grows with the *task*. A recursive one's context is
    bounded by the *node*, so the task can grow without bound while every
    single model call stays inside a small model's window.

If that holds, "how long a task can you do" stops being a property of the
model's context window and becomes a property of the budget. If it does not
hold -- if contexts creep upward with task size -- then the recursion is just
hiding the growth somewhere, and the design is wrong.

Run offline (no API key, no tokens spent)::

    python examples/context_experiment.py
    python examples/context_experiment.py --sizes 2,4,8,16,32,64

What is measured: the *largest* prompt any single call saw, per task size.
The mean would hide the thing that matters -- a model fails on its worst
prompt, not its average one.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from math import ceil, log
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from rereact import build_harness  # noqa: E402
from rereact.baselines import flat_baseline  # noqa: E402
from rereact.capability import Ladder, ModelTier  # noqa: E402
from rereact.concurrency import Parallelism  # noqa: E402
from rereact.domains.textops import (  # noqa: E402
    FieldSpec,
    TextOpsDomain,
    TextOpsState,
)
from rereact.policy import Budget  # noqa: E402
from rereact.providers.base import ScriptedProvider  # noqa: E402

_FIELD_POOL = [
    ("revenue", "total revenue figure", "Total revenue for the quarter was {v}."),
    ("headcount", "number of employees", "The company employed {v} people."),
    ("city", "location of the head office", "The head office remains in {v}."),
    ("costs", "operating costs", "Operating costs came to {v}."),
    ("margin", "gross margin", "Gross margin stood at {v}."),
    ("churn", "customer churn rate", "Customer churn was {v}."),
    ("arr", "annual recurring revenue", "ARR reached {v}."),
    ("nps", "net promoter score", "The net promoter score was {v}."),
]

_VALUES = [
    "4.2 million dollars", "312", "Oslo", "1.8 million dollars",
    "61 percent", "3.4 percent", "18.9 million dollars", "47",
]


def make_task(n_sections: int) -> tuple[str, TextOpsState, dict]:
    """A document with ``n_sections`` sections, one field hidden in each.

    Only the task grows. The per-field question is identical at every size,
    which is what makes the context comparison fair: any growth in prompt size
    comes from the harness, not from the question getting harder.
    """
    lines = ["# Consolidated Report\n"]
    fields: list[FieldSpec] = []
    truth: dict[str, str] = {}

    for i in range(n_sections):
        name, desc, template = _FIELD_POOL[i % len(_FIELD_POOL)]
        key = name if i < len(_FIELD_POOL) else f"{name}_{i // len(_FIELD_POOL)}"
        value = _VALUES[i % len(_VALUES)]
        if i >= len(_VALUES):
            value = f"{value} (unit {i})"
        lines.append(f"## Section {i + 1}: {key}\n{template.format(v=value)}\n")
        fields.append(FieldSpec(key, desc))
        truth[key] = value

    document = "\n".join(lines)
    state = TextOpsState(document=document, fields=fields)
    task = f"Extract {', '.join(truth)} from the report."
    return task, state, truth


class Probe(ScriptedProvider):
    """A model with a real capability limit, which records prompt lengths.

    ``window`` is the point past which it stops being able to read: beyond it
    the model returns a plausible-looking value that is not in the source, and
    the grounding check rejects it. This stands in for the thing that actually
    happens to small models -- accuracy collapses once the prompt outgrows
    what they can attend over -- and it is what forces the harness to recurse.
    A model that can do anything would never decompose, and the experiment
    would measure nothing.

    ``ScriptedProvider`` already keeps the prompt strings; the lengths live
    under a separate name so the two do not collide.
    """

    def __init__(
        self, truth: dict, *, window: int = 1500, model_id: str = "probe"
    ) -> None:
        self.sizes: list[int] = []
        self.overruns = 0

        def respond(prompt: str) -> str:
            self.sizes.append(len(prompt))
            m = re.search(r"exactly these keys: (.+)$", prompt, re.MULTILINE)
            if m:
                keys = [k.strip() for k in m.group(1).split(",")]
            else:
                m = re.search(r'Reply with exactly: \{"([\w]+)"', prompt)
                keys = [m.group(1)] if m else []
            if len(prompt) > window:
                self.overruns += 1
                return json.dumps({k: "a substantial figure" for k in keys})
            body = prompt.split("TEXT:", 1)[-1]
            return json.dumps(
                {k: (truth[k] if truth.get(k, "\0") in body else None) for k in keys}
            )

        super().__init__(respond, model_id=model_id)


def run(sizes: list[int], *, max_batch: int, window: int) -> list[dict]:
    rows = []
    for n in sizes:
        task, state, truth = make_task(n)
        # Depth has to be allowed to grow with the task: that is the whole
        # trade. A tree that fans out by at most ``max_fan_out`` needs
        # log_f(sections) levels for the text, plus one for the schema and one
        # for the leaves. Capping depth at a constant would cap task size too,
        # which is exactly the limitation being tested.
        depth = max(4, ceil(log(max(n, 2), 8)) + 3)
        budget = Budget(max_depth=depth, max_nodes=200_000, max_calls=200_000)

        probe = Probe(truth, window=window)
        harness = build_harness(
            TextOpsDomain(max_batch=max_batch),
            [(probe, 1.0)],
            budget=budget,
            parallelism=Parallelism(max_workers=8),
        )
        report = harness.run(task, state)

        flat_probe = Probe(truth, window=window, model_id="flat-probe")
        flat = flat_baseline(
            TextOpsDomain(),
            {flat_probe.model_id: flat_probe},
            Ladder((ModelTier(flat_probe.model_id, 1.0),)),
            budget=budget,
        )
        flat_report = flat.run(task, make_task(n)[1])

        rows.append(
            {
                "sections": n,
                "doc_chars": len(state.document),
                "window": window,
                "max_depth": depth,
                "rereact_max": max(probe.sizes, default=0),
                "rereact_calls": report.stats.calls,
                "rereact_depth": report.stats.max_depth_reached,
                "rereact_overruns": probe.overruns,
                "rereact_ok": report.ok,
                "flat_max": max(flat_probe.sizes, default=0),
                "flat_calls": flat_report.stats.calls,
                "flat_overruns": flat_probe.overruns,
                "flat_ok": flat_report.ok,
            }
        )
    return rows


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--sizes", default="2,4,8,16,32,64")
    p.add_argument("--max-batch", type=int, default=1)
    p.add_argument(
        "--window",
        type=int,
        default=1500,
        help="prompt length past which the probe model stops reading reliably",
    )
    p.add_argument("--save", metavar="PATH")
    args = p.parse_args(argv)

    sizes = [int(s) for s in args.sizes.split(",")]
    rows = run(sizes, max_batch=args.max_batch, window=args.window)

    print(
        f"largest prompt any single call saw, in characters "
        f"(model degrades past {args.window})\n"
    )
    print(
        f"{'sections':>8} {'document':>9} | {'ReReAct':>8} {'calls':>7} {'depth':>6} "
        f"{'ok':>4} | {'flat':>8} {'calls':>6} {'ok':>4}"
    )
    print("-" * 82)
    for r in rows:
        print(
            f"{r['sections']:>8} {r['doc_chars']:>9} | "
            f"{r['rereact_max']:>8} {r['rereact_calls']:>7} "
            f"{r['rereact_depth']:>6} "
            f"{'yes' if r['rereact_ok'] else 'NO':>4} | "
            f"{r['flat_max']:>8} {r['flat_calls']:>6} "
            f"{'yes' if r['flat_ok'] else 'NO':>4}"
        )

    first, last = rows[0], rows[-1]
    doc_growth = last["doc_chars"] / first["doc_chars"]
    ours = last["rereact_max"] / first["rereact_max"]
    theirs = last["flat_max"] / first["flat_max"]
    worst = max(r["rereact_max"] for r in rows)
    solved = [r["sections"] for r in rows if r["rereact_ok"]]
    flat_solved = [r["sections"] for r in rows if r["flat_ok"]]

    # Bounded means the prompt stops growing with the task -- not that it is
    # small. Comparing the biggest run against the smallest is the test: a
    # ratio near 1 over a 100x bigger task is the claim; an absolute limit is
    # a separate question about how tight the harness's fixed overhead is.
    plateau = last["rereact_max"] / max(
        r["rereact_max"] for r in rows[: max(1, len(rows) // 2)]
    )
    bounded = plateau <= 1.35

    print(
        f"\nover a {doc_growth:.0f}x larger document:\n"
        f"  ReReAct's worst prompt grew {ours:>5.2f}x  (peak {worst})\n"
        f"  the flat agent's grew       {theirs:>5.2f}x  "
        f"(peak {max(r['flat_max'] for r in rows)})"
    )
    print(
        f"\n  ReReAct solved sizes: {solved or 'none'}"
        f"\n  flat solved sizes:    {flat_solved or 'none'}"
    )

    # The verdict is derived from the measurement, not asserted alongside it.
    if bounded:
        floor = min(r["rereact_max"] for r in rows)
        print(
            f"\nBOUNDED. The recursive prompt plateaus ({plateau:.2f}x across the\n"
            f"upper half of the range) while the task grows {doc_growth:.0f}x. The\n"
            "context is not infinite -- each node's is small and roughly\n"
            f"constant, between {floor} and {worst} characters. What is unbounded\n"
            "is the *task*: size is absorbed by depth, so nothing is summarised\n"
            "away, because nothing oversized is ever assembled.\n"
            "\n"
            "That plateau is the harness's fixed overhead -- the global goal,\n"
            "the node's own task line, its schema slice and any retry feedback.\n"
            "It sets the smallest model the harness can drive, and it does not\n"
            "move with task size."
        )
    else:
        print(
            f"\nNOT BOUNDED at these sizes: the worst recursive prompt still\n"
            f"grows ({plateau:.2f}x across the upper half of the range), reaching\n"
            f"{worst} characters. Either the domain's split leaves an axis\n"
            f"uncut or a node's evidence budget scales with the task -- the\n"
            f"harness is carrying context it should be dropping."
        )

    if args.save:
        Path(args.save).parent.mkdir(parents=True, exist_ok=True)
        Path(args.save).write_text(json.dumps(rows, indent=2), encoding="utf-8")
        print(f"\nwrote {args.save}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
