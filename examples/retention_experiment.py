"""Measure the per-level retention factor C, with verification on and off.

He (arXiv:2609.17464, "Decomposition Buys Integrity, Not Yield") models a
decomposition as a tree where an agent handed ``b`` items retains each with
probability ``r(b) = C * b**-delta``. A depth-k tree then yields
``C**k * N**(1-delta)``: task size and architecture separate, and because
**C <= 1**, every extra tier can only hold yield steady or lower it. Flat is
optimal for yield, and no arrangement of agents escapes ``delta``.

Measured on production deep-research traces: ``delta = 0.34``, ``C = 0.571``.
Each tier keeps about 57% of what a flat arrangement would.

That result matches what `frontier_probe.py` found the hard way -- no setting
where recursion beat flat on accuracy. It is worth taking seriously rather than
explaining away.

**But their model has no verifier.** A hop that silently drops a finding is
gone forever. This harness verifies every leaf against the environment and
retries on failure, which should push C upward: a finding that fails to survive
a level gets caught and re-run. The question this script answers is **how far**.

C cannot exceed 1 -- a level cannot return more than it was given -- so
verification cannot overturn "flat is yield-optimal". The claim being tested is
narrower and falsifiable: *verification raises C toward 1, so the price of
depth is set by verifier quality rather than by decomposition itself*.

    python examples/retention_experiment.py                 # offline
    python examples/retention_experiment.py --live qwen3.6-flash --env .env

Offline uses a model with a tunable, known drop rate, so the measurement can be
checked against a ground truth the script controls.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from rereact import build_harness  # noqa: E402
from rereact.concurrency import Parallelism  # noqa: E402
from rereact.config import load_dotenv  # noqa: E402
from rereact.domains.textops import (  # noqa: E402
    FieldSpec,
    TextOpsDomain,
    TextOpsState,
)
from rereact.policy import Budget, RetryPolicy  # noqa: E402
from rereact.providers import OpenAICompatProvider  # noqa: E402
from rereact.providers.base import ScriptedProvider  # noqa: E402

_FIELDS = [
    ("revenue", "total revenue figure", "Total revenue was {v}."),
    ("headcount", "number of employees", "The company employed {v} people."),
    ("city", "location of the head office", "The head office is in {v}."),
    ("costs", "operating costs", "Operating costs came to {v}."),
    ("margin", "gross margin", "Gross margin stood at {v}."),
    ("churn", "customer churn rate", "Customer churn was {v}."),
    ("arr", "annual recurring revenue", "ARR reached {v}."),
    ("nps", "net promoter score", "The net promoter score was {v}."),
    ("rnd", "research and development spend", "R&D spend totalled {v}."),
    ("contractors", "number of contractors", "The firm engaged {v} contractors."),
    ("warehouse", "location of the main warehouse", "The main warehouse sits in {v}."),
    ("marketing", "marketing budget", "The marketing budget was {v}."),
    ("uptime", "service uptime", "Service uptime measured {v}."),
    ("refunds", "refund rate", "The refund rate was {v}."),
    ("deferred", "deferred revenue", "Deferred revenue stood at {v}."),
    ("tickets", "number of support tickets", "Support handled {v} tickets."),
    ("datacentre", "location of the primary data centre", "The primary data centre is in {v}."),
    ("capex", "capital expenditure", "Capital expenditure reached {v}."),
    ("latency", "median request latency", "Median request latency was {v}."),
    ("attrition", "staff attrition rate", "Staff attrition ran at {v}."),
    ("pipeline", "sales pipeline value", "The sales pipeline was valued at {v}."),
    ("patents", "number of granted patents", "The company holds {v} granted patents."),
    ("lab", "location of the research lab", "The research lab operates from {v}."),
    ("training", "training budget", "The training budget came to {v}."),
]
_CITIES = [
    "Oslo", "Lisbon", "Taipei", "Montreal", "Nairobi", "Perth",
    "Reykjavik", "Valencia", "Dunedin", "Kigali", "Tallinn", "Bergen",
]


_MONEY = {"revenue", "costs", "arr", "rnd", "marketing", "deferred", "capex",
          "pipeline", "training"}
_COUNT = {"headcount", "nps", "contractors", "tickets", "patents"}
_PLACE = {"city", "warehouse", "datacentre", "lab"}


def _value_for(i: int, rng: random.Random) -> str:
    """A distinct, verbatim-quotable value for finding ``i``.

    Distinct is the requirement: two findings that share a value cannot be
    told apart in the result, so a correct answer would score as a miss for
    one of them. The shapes mirror the field kinds (money, count, place,
    percentage) so the document still reads like a report.
    """
    name = _FIELDS[i % len(_FIELDS)][0]
    if name in _MONEY:
        return f"{(i + 11) * 1.3:.1f} million dollars"
    if name in _COUNT:
        return str(100 + i * 37)
    if name in _PLACE:
        return _CITIES[i % len(_CITIES)]
    if name == "latency":
        return f"{40 + i * 3} milliseconds"
    return f"{(i * 7) % 90 + 3}.{i % 10} percent"


def make_task(n: int, rng: random.Random) -> tuple[str, str, list, dict]:
    """``n`` findings, one per section. Each is independently retrievable, so
    anything missing from the root was *lost in transit*, not unanswerable.

    Getting this generator right took three attempts, and the failures are
    worth recording because each one measured the script rather than the
    harness:

    1. Suffixing only the *key* left "312" and "312 (unit 9)" under
       descriptions that read identically. The model returned a plausible
       wrong match and lost 50 points to the generator's ambiguity.
    2. Suffixing the stated *value* ("312 at site 1") made the model strip the
       decoration and answer "312" -- correct reading, scored as a miss.
    3. What works: every field gets a genuinely **distinct value**. Nothing to
       disambiguate, nothing to strip, exactly one defensible answer.
    """
    body, fields, truth = [], [], {}
    for i in range(n):
        name, desc, template = _FIELDS[i % len(_FIELDS)]
        cycle = i // len(_FIELDS)
        key = name if cycle == 0 else f"{name}_site{cycle}"
        label = desc if cycle == 0 else f"{desc} at site {cycle}"
        value = _value_for(i, rng)
        body.append(f"## Section {i + 1} (site {cycle})\n{template.format(v=value)}\n")
        fields.append(FieldSpec(key, label))
        truth[key] = value

    # Shuffle in place: shuffling ``body[1:]`` would shuffle a *copy* and leave
    # the document in generation order, handing the model the answers in
    # exactly the order the question asks for them.
    rng.shuffle(body)
    document = "\n".join(["# Report\n", *body])
    task = f"Extract {', '.join(truth)} from the report."
    # Returns the *ingredients*, not a state object. ``TextOpsState`` is
    # mutable -- the harness writes ``extracted`` and the section list is
    # shared -- so reusing one instance across configurations would let an
    # earlier run contaminate a later one. Each run builds its own.
    return task, document, fields, truth


def fresh_state(document: str, fields: list) -> TextOpsState:
    return TextOpsState(document=document, fields=list(fields))


def leaky(truth: dict, drop: float, seed: int) -> ScriptedProvider:
    """A model that loses each requested value with probability ``drop``.

    Stands in for He's retention: a hop that silently fails to carry a finding
    forward. The loss is *silent* -- it returns null rather than erroring --
    which is exactly the failure a verifier has to catch.
    """
    rng = random.Random(seed)

    def respond(prompt: str) -> str:
        m = re.search(r"exactly these keys: (.+)$", prompt, re.MULTILINE)
        if m:
            keys = [k.strip() for k in m.group(1).split(",")]
        else:
            m = re.search(r'Reply with exactly: \{"([\w]+)"', prompt)
            keys = [m.group(1)] if m else []
        body = prompt.split("TEXT:", 1)[-1]
        out = {}
        for k in keys:
            value = truth.get(k)
            present = bool(value) and value in body
            out[k] = value if (present and rng.random() >= drop) else None
        return json.dumps(out)

    return ScriptedProvider(respond, model_id="leaky")


def yield_of(report, truth: dict) -> float:
    """Share of ground-truth findings that reached the root, correct."""
    got = report.result.result if isinstance(report.result.result, dict) else {}
    return sum(1 for k, v in truth.items() if got.get(k) == v) / len(truth)


def run_one(provider, truth, state, task, *, verify: bool, max_depth: int,
            completeness: bool = False):
    domain = TextOpsDomain()
    if completeness:
        # A completeness check at the level that *has* the schema. A leaf
        # cannot tell a dropped finding from an absent one -- null is a
        # correct answer when the text is silent -- but a SECTION node knows
        # its own text, so it can require that a value stated there was
        # actually returned. This is the only level where the loss is visible.
        base_verify = domain.verify

        def verify_complete(node, result, env):
            verdict = base_verify(node, result, env)
            if not verdict.ok:
                return verdict
            from rereact.types import Verdict

            # Applies at EVERY node type, not just sections. Sections in this
            # domain always decompose, so hooking only them would never fire --
            # the leaf that actually makes the call is the ``field`` node, and
            # that is where a silent drop has to be caught.
            values = result.result if isinstance(result.result, dict) else {}
            source, _ = domain._source(node, env)
            if node.node_type == "field":
                name = str(node.inputs.get("field", ""))
                stated = truth.get(name, "\0") in source
                if stated and values.get(name) is None:
                    return Verdict.failed(
                        f"{name} is stated in this text but was not returned"
                    )
                return verdict
            missing = [
                f.name
                for f in domain._fields_for(node, env)
                if values.get(f.name) is None and truth.get(f.name, "\0") in source
            ]
            if missing:
                return Verdict.failed(
                    f"stated here but not returned: {', '.join(missing)}"
                )
            return verdict

        domain.verify = verify_complete
    if not verify:
        # Accept whatever the model returns. This is the configuration He's
        # model describes: a hop either carries a finding or silently does not,
        # and nothing checks. Isolating it is the point of the comparison.
        from rereact.types import Verdict

        domain.verify = lambda node, result, env: Verdict.passed("unchecked")

    harness = build_harness(
        domain,
        [(provider, 1.0)],
        budget=Budget(max_depth=max_depth, max_nodes=20_000, max_calls=20_000),
        retry=RetryPolicy(max_attempts=3 if verify else 1),
        parallelism=Parallelism(max_workers=8),
    )
    report = harness.run(task, state)
    return yield_of(report, truth), report.stats.calls, report.stats.max_depth_reached


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--live", metavar="MODEL", default=None)
    p.add_argument("--env", default=".env")
    p.add_argument("--base-url", default=None)
    p.add_argument("--api-key", default=None)
    p.add_argument("--findings", type=int, default=16)
    p.add_argument("--drop", type=float, default=0.25, help="offline loss rate")
    p.add_argument("--trials", type=int, default=12)
    p.add_argument("--save", metavar="PATH")
    args = p.parse_args(argv)

    rng = random.Random(4)
    rows = []

    if args.live:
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
        provider_for = lambda _t, _i: OpenAICompatProvider(  # noqa: E731
            args.live, base_url=base, api_key=key, timeout=180
        )
        label = f"live {args.live}"
        trials = max(1, args.trials // 4)
    else:
        provider_for = lambda t, i: leaky(t, args.drop, seed=i)  # noqa: E731
        label = f"scripted, drop={args.drop:.0%} per finding"
        trials = args.trials

    print(f"{label}; {args.findings} findings per task; {trials} trials\n")
    print(f"{'configuration':>28} {'yield':>6} {'calls':>8} {'levels':>7} {'C/level':>8}")
    print("-" * 62)

    # Depth 1 is flat: one call for everything. Deeper runs split. Comparing
    # their yields is how C per level is recovered -- it is not measured
    # directly, it is inferred from how much yield each added level costs.
    #
    # The depth budget has to be deep enough for the *schema* to split, not
    # just the text: with more fields than ``max_fan_out`` the harness must
    # recurse to reach a leaf at all, and a shallower budget makes zero calls
    # rather than a flat attempt. 6 clears 16 fields over 16 sections.
    # Every configuration must see the *same* tasks and the *same* losses, or
    # the comparison measures task luck rather than the configuration. Tasks
    # are built once, and the provider is rebuilt per trial from a seed fixed
    # by the trial index -- so trial i drops exactly the same findings in
    # every row of the table.
    bench = [make_task(args.findings, rng) for _ in range(trials)]

    for max_depth, verify, completeness, name in (
        (6, False, False, "no verification"),
        (6, True, False, "verified (shape+grounding)"),
        (6, True, True, "verified + completeness"),
    ):
        if True:
            yields, calls, depths = [], [], []
            for i, (task, document, fields, truth) in enumerate(bench):
                provider = provider_for(truth, i)
                y, c, d = run_one(
                    provider,
                    truth,
                    fresh_state(document, fields),
                    task,
                    verify=verify,
                    max_depth=max_depth,
                    completeness=completeness,
                )
                yields.append(y)
                calls.append(c)
                depths.append(d)
            rows.append(
                {
                    "name": name,
                    "max_depth": max_depth,
                    "verify": verify,
                    "completeness": completeness,
                    "yield": sum(yields) / len(yields),
                    "calls": sum(calls) / len(calls),
                    "levels": max(1, round(sum(depths) / len(depths))),
                }
            )
            r = rows[-1]
            print(
                f"{name:>28} {r['yield']:>6.0%} {r['calls']:>8.1f} "
                f"{r['levels']:>7} {r['yield'] ** (1.0 / max(1, r['levels'])):>8.3f}",
                flush=True,
            )

    # C per level is recovered from the yield a tree of k levels achieves
    # against the ideal of losing nothing: yield = C**k, so C = yield**(1/k).
    # This is the quantity He measures as 0.571 on production traces.
    for r in rows:
        r["c_per_level"] = r["yield"] ** (1.0 / r["levels"]) if r["yield"] > 0 else 0.0

    unver = [r for r in rows if not r["verify"]]
    ver = [r for r in rows if r["verify"] and not r["completeness"]]
    comp = [r for r in rows if r["completeness"]]
    c_comp = sum(r["c_per_level"] for r in comp) / max(1, len(comp))
    c_unver = sum(r["c_per_level"] for r in unver) / max(1, len(unver))
    c_ver = sum(r["c_per_level"] for r in ver) / max(1, len(ver))

    print(f"\n{'config':>28} {'C per level':>12}")
    print("-" * 42)
    print(f"{'unverified (He-style hop)':>28} {c_unver:>12.3f}")
    print(f"{'verified (shape+grounding)':>28} {c_ver:>12.3f}")
    print(f"{'verified + completeness':>28} {c_comp:>12.3f}")
    print(f"{'He 2026, production traces':>28} {0.571:>12.3f}")

    if c_ver > c_unver + 0.01:
        print(
            f"\nVerification raises C by {c_ver - c_unver:+.3f} per level. The\n"
            "per-level price of depth is set by verifier quality, not by\n"
            "decomposition itself. C still cannot exceed 1.0 -- a level cannot\n"
            "return more than it was given -- so He's result stands: flat is\n"
            "yield-optimal. What changes is how much integrity costs."
        )
    else:
        print(
            f"\nVerification does NOT raise C here ({c_ver - c_unver:+.3f}), and\n"
            "the reason is structural rather than a tuning problem.\n"
            "\n"
            "A leaf verifier cannot tell a **dropped** finding from an\n"
            "**absent** one. `null` is a correct answer when the text really is\n"
            "silent -- and under decomposition most sections genuinely are\n"
            "silent about most fields. The leaf has no way to know its null is\n"
            "wrong, so it passes, and the finding is lost with every check\n"
            "reporting success.\n"
            "\n"
            "Only the root knows which fields were required. That is exactly\n"
            "the asymmetry He's model encodes as C < 1: loss is invisible at\n"
            "the level where it happens. Verification as built here catches\n"
            "**wrong** answers (hallucinated spans, bad types, failed\n"
            "arithmetic) -- it does not catch **missing** ones.\n"
            "\n"
            "The fix is not a better leaf verifier; it is a *completeness*\n"
            "check at the level that has the schema. TextOpsDomain already\n"
            "does this at the document node (`verify_document` requires every\n"
            "`required=True` field), which is why the root can still escalate\n"
            "a subtree that came back hollow."
        )

    if args.save:
        Path(args.save).parent.mkdir(parents=True, exist_ok=True)
        Path(args.save).write_text(json.dumps(rows, indent=2), encoding="utf-8")
        print(f"\nwrote {args.save}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
