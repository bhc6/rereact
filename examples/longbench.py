"""Run ReReAct on LongBench v2 -- multiple-choice QA over 8k-2M word contexts.

[LongBench v2](https://arxiv.org/abs/2412.15204) (ACL 2025): 503 questions,
four options each, contexts from 48,000 to **16.2 million** characters. It is
a harder and more honest test than LongMemEval for two reasons -- grading is a
letter comparison rather than an LLM judge, and the floor is 25% rather than
0%, because a baseline that reads nothing can still guess.

Published reference points (longbench2.github.io, May 2025):

    random                 25.0%
    Llama 3.1 8B           30.0 / 30.4   (w/o CoT / w/ CoT)
    Qwen2.5-7B             30.0 / 35.6
    GPT-4o (2024-08-06)    50.1 / 51.2
    human expert           53.7          (15-minute limit)
    Gemini-2.5-Pro         63.3          (best reported)

and on the **long** split (128k-2M words), where this harness's claim lives:

    Llama 3.1 8B           25.9 / 21.3   -- at or below chance
    Qwen2.5-7B             24.1 / 27.8
    GPT-4o                 40.2 / 47.7
    Gemini-2.5-Pro         71.0

Usage::

    python examples/longbench.py --data /path/to/data.json --list
    python examples/longbench.py --data ... --model qwen3.6-flash -n 12 --stratified
    python examples/longbench.py --data ... --model qwen3.6-flash -n 12 --length long

The flat baseline reads up to 2,000,000 characters by default. Set
--budget-chars to a size supported by the model and report the coverage.

**Cost.** Large questions can take thousands of calls. Start with ``-n 4``.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from rereact import build_harness  # noqa: E402
from rereact.concurrency import Parallelism, PersistentCache  # noqa: E402
from rereact.config import load_dotenv  # noqa: E402
from rereact.domains.longbench import (  # noqa: E402
    LongBenchDomain,
    LongBenchState,
    chunk,
    parse_letter,
)
from rereact.policy import Budget, RetryPolicy  # noqa: E402
from rereact.providers import OpenAICompatProvider  # noqa: E402

_LETTERS = ("A", "B", "C", "D")

# The official zero-shot prompt shape, from the LongBench v2 repo.
_FLAT = """Please read the following text and answer the question below.

<text>
{context}
</text>

What is the correct answer to this question: {question}
Choices:
(A) {a}
(B) {b}
(C) {c}
(D) {d}

Format your response as: "The correct answer is (insert answer here)"."""


def load(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def pick(
    records: list[dict],
    limit: int | None,
    *,
    length: str | None,
    difficulty: str | None,
    domain: str | None,
    stratified: bool,
    seed: int,
) -> list[dict]:
    """Choose the sample. Filters first, then a seeded draw.

    The draw is seeded and the filters are explicit so a reported number can be
    reproduced exactly. Taking the head of the file instead would sample by
    whatever order the authors happened to write it in -- the mistake made once
    already on LongMemEval, where ``-n 60`` silently returned sixty questions
    of a single type.
    """
    rows = records
    if length:
        rows = [r for r in rows if r["length"] == length]
    if difficulty:
        rows = [r for r in rows if r["difficulty"] == difficulty]
    if domain:
        rows = [r for r in rows if r["domain"] == domain]
    if not limit or limit >= len(rows):
        return rows

    rng = random.Random(seed)
    if not stratified:
        return rng.sample(rows, limit)

    buckets: dict[str, list[dict]] = {}
    for r in rows:
        buckets.setdefault(r["length"], []).append(r)
    for b in buckets.values():
        rng.shuffle(b)
    out: list[dict] = []
    i = 0
    while len(out) < limit and any(len(b) > i for b in buckets.values()):
        for key in sorted(buckets):
            if len(buckets[key]) > i and len(out) < limit:
                out.append(buckets[key][i])
        i += 1
    return out


def state_for(rec: dict, chunk_chars: int) -> LongBenchState:
    return LongBenchState(
        question=rec["question"],
        choices={k: rec[f"choice_{k}"] for k in _LETTERS},
        sessions=chunk(rec["context"], chunk_chars),
        session_chars=chunk_chars,
    )


def run_flat(provider, rec: dict, budget_chars: int) -> str:
    """Answer from the longest prefix permitted by the configured budget."""
    prompt = _FLAT.format(
        context=rec["context"][:budget_chars],
        question=rec["question"],
        **{k.lower(): rec[f"choice_{k}"] for k in _LETTERS},
    )
    try:
        raw = provider.complete(prompt, max_tokens=200, temperature=0.0).text
    except Exception:  # noqa: BLE001 -- one failure must not stop the sweep
        return ""
    return parse_letter(raw) or ""


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--data", required=True, help="path to LongBench-v2 data.json")
    p.add_argument("--model", default="qwen3.6-flash")
    p.add_argument("--env", default=".env")
    p.add_argument("-n", "--limit", type=int, default=12)
    p.add_argument("--length", choices=["short", "medium", "long"], default=None)
    p.add_argument("--difficulty", choices=["easy", "hard"], default=None)
    p.add_argument("--domain", default=None)
    p.add_argument("--stratified", action="store_true")
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--chunk-chars", type=int, default=6000)
    p.add_argument(
        "--budget-chars",
        type=int,
        default=2_000_000,
        help="maximum context characters for the flat baseline (default 2,000,000)",
    )
    p.add_argument("--workers", type=int, default=12)
    p.add_argument("--max-chars", type=int, default=0, help="skip larger contexts")
    p.add_argument("--baseline", choices=["none", "flat"], default="flat")
    p.add_argument("--cache", default=".rereact-longbench.db")
    p.add_argument("--save", metavar="PATH")
    p.add_argument("--list", action="store_true")
    args = p.parse_args(argv)
    if args.chunk_chars < 1 or args.workers < 1 or args.budget_chars < 0:
        p.error("chunk size and workers must be positive and budget must be nonnegative")
    compare = args.baseline == "flat"

    if not Path(args.data).exists():
        print(f"not found: {args.data}", file=sys.stderr)
        return 2

    records = load(args.data)
    if args.max_chars:
        records = [r for r in records if len(r["context"]) <= args.max_chars]
    records = pick(
        records,
        args.limit,
        length=args.length,
        difficulty=args.difficulty,
        domain=args.domain,
        stratified=args.stratified,
        seed=args.seed,
    )

    if not records:
        print("0 questions matched the filters")
        return 0 if args.list else 2

    if args.list:
        import statistics
        from collections import Counter

        chars = [len(r["context"]) for r in records]
        print(f"{len(records)} questions")
        print(f"context chars: median {statistics.median(chars):,.0f}  max {max(chars):,}")
        print(f"est. leaves:   median {statistics.median(chars) / args.chunk_chars:,.0f}"
              f"  max {max(chars) / args.chunk_chars:,.0f}")
        for field in ("length", "difficulty", "domain"):
            print(f"  {field}: {dict(Counter(r[field] for r in records))}")
        return 0

    load_dotenv(args.env)
    base = os.environ.get("REREACT_BASE_URL") or os.environ.get(
        "QWEN_TOKEN_PLAN_BASE_URL"
    )
    key = os.environ.get("REREACT_API_KEY") or os.environ.get("QWEN_TOKEN_PLAN_API_KEY")
    provider = OpenAICompatProvider(args.model, base_url=base, api_key=key, timeout=240)

    domain = LongBenchDomain(session_chars=args.chunk_chars)
    cache = PersistentCache(args.cache, namespace=f"longbench/{args.model}")

    print(f"LongBench v2  model={args.model}  {len(records)} questions")
    flat_heading = f" {'flat':>5}" if compare else ""
    print(f"{'#':>3} {'len':<7}{'diff':<6}{'got':>4}{'ref':>4}{flat_heading} "
          f"{'calls':>6}{'sec':>7}  domain")
    print("-" * 92)

    rows: list[dict] = []
    t_all = time.perf_counter()
    for i, rec in enumerate(records, 1):
        state = state_for(rec, args.chunk_chars)
        harness = build_harness(
            domain,
            [(provider, 1.0)],
            budget=Budget(max_depth=8, max_nodes=20_000, max_calls=20_000),
            retry=RetryPolicy(max_attempts=2),
            parallelism=Parallelism(max_workers=args.workers),
            cache=cache,
        )
        t0 = time.perf_counter()
        calls = 0
        got = ""
        status = "error"
        try:
            report = harness.run(rec["question"], state)
            status = report.result.status.value
            calls = report.stats.calls
            if any(leaf.ok for leaf in report.leaves()):
                calls += 1
                got = domain.answer(state, provider)
        except Exception as exc:  # noqa: BLE001
            status = "error"
            print(f"    error: {type(exc).__name__}: {exc}", flush=True)
        dt = time.perf_counter() - t0

        rows.append(
            {
                "_id": rec["_id"],
                "domain": rec["domain"],
                "length": rec["length"],
                "difficulty": rec["difficulty"],
                "context_chars": len(rec["context"]),
                "chunks": len(state.sessions),
                "answer": rec["answer"],
                "got": got,
                "correct": bool(got) and got == rec["answer"],
                "extraction_status": status,
                "calls": calls,
                "seconds": round(dt, 1),
                "evidence": len(state.evidence),
            }
        )
        flat_column = ""
        if compare:
            flat = run_flat(provider, rec, args.budget_chars)
            rows[-1].update(flat=flat, flat_correct=bool(flat) and flat == rec["answer"])
            flat_column = f" {flat or '-':>5}"
        print(
            f"{i:>3} {rec['length']:<7}{rec['difficulty']:<6}"
            f"{got or '-':>4}{rec['answer']:>4}{flat_column} "
            f"{calls:>6}{dt:>7.1f}  {rec['domain'][:30]}",
            flush=True,
        )

    n = len(rows)
    hits = sum(r["correct"] for r in rows)
    print("-" * 92)
    print(f"ReReAct:  {hits}/{n} = {hits / max(1, n):.1%}")
    if compare:
        fhits = sum(row["flat_correct"] for row in rows)
        seen = sum(min(args.budget_chars, r["context_chars"]) for r in rows)
        total = sum(r["context_chars"] for r in rows)
        print(f"flat:     {fhits}/{n} = {fhits / max(1, n):.1%}"
              f"   (read {seen / max(1, total):.1%} of the text)")
    print("random:   25.0%")
    print(f"{sum(r['calls'] for r in rows) / max(1, n):.0f} calls/q, "
          f"{time.perf_counter() - t_all:.0f}s total, "
          f"{sum(r['evidence'] for r in rows) / max(1, n):.1f} quotes/q")

    for field in ("length", "difficulty"):
        groups: dict[str, list[dict]] = {}
        for r in rows:
            groups.setdefault(r[field], []).append(r)
        if len(groups) > 1:
            print()
            for k, v in sorted(groups.items()):
                a = sum(x["correct"] for x in v)
                label = f"  {k:<10} rereact {a}/{len(v)} = {a / len(v):>5.0%}"
                if compare:
                    flat_hits = sum(row["flat_correct"] for row in v)
                    label += f"   flat {flat_hits}/{len(v)} = {flat_hits / len(v):>5.0%}"
                print(label)

    if args.save:
        Path(args.save).parent.mkdir(parents=True, exist_ok=True)
        Path(args.save).write_text(json.dumps(rows, indent=2), encoding="utf-8")
        print(f"\nwrote {args.save}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
