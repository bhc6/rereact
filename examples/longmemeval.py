"""Run ReReAct on LongMemEval -- QA over ~490,000-character chat histories.

[LongMemEval](https://arxiv.org/abs/2410.10813) (ICLR 2025) is the benchmark
this harness was built for: 500 questions over chat histories of ~50 sessions
and ~122K tokens. The published systems all *retrieve* -- embed the sessions,
rank them, read the top-k -- which caps accuracy at the retriever's recall.

ReReAct does not retrieve. It recurses: every session is read by a leaf, the
quotes are gathered, and one final call answers from the collected evidence.
No session is truncated and no ranker decides what the model may see.

    python examples/longmemeval.py --list
    python examples/longmemeval.py --model qwen3.6-flash -n 10
    python examples/longmemeval.py --model qwen3.6-flash -n 10 --baseline truncate

Grading follows the official protocol (`src/evaluation/evaluate_qa.py`): a
judge model is shown the question, the reference answer and the response, and
answers yes or no. The per-question-type prompts are reproduced here so the
numbers are comparable to the published leaderboard.

**Read the cost line before running the full 500.** Every question reads ~50
sessions, so a 500-question sweep is ~25,000 model calls. Start with ``-n 10``.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from rereact import build_harness  # noqa: E402
from rereact.concurrency import Parallelism, PersistentCache  # noqa: E402
from rereact.config import load_dotenv  # noqa: E402
from rereact.domains.longmem import (  # noqa: E402
    LongMemDomain,
    LongMemState,
    Session,
)
from rereact.policy import Budget, RetryPolicy  # noqa: E402
from rereact.providers import OpenAICompatProvider  # noqa: E402

#: Where the benchmark file lives. Override with --data.
_DEFAULT_DATA = (
    r"D:\master\.pytest_cache\oes-official\LongMemEval"
    r"\longmemeval_s_cleaned.json_retrievallog_session_flat-bm25"
)

# The official grader's prompts, reproduced verbatim from
# LongMemEval/src/evaluation/evaluate_qa.py so results are comparable.
_JUDGE_DEFAULT = (
    "I will give you a question, a correct answer, and a response from a model. "
    "Please answer yes if the response contains the correct answer. Otherwise, "
    "answer no. If the response is equivalent to the correct answer or contains "
    "all the intermediate steps to get the correct answer, you should also answer "
    "yes. If the response only contains a subset of the information required by "
    "the answer, answer no. \n\nQuestion: {q}\n\nCorrect Answer: {a}\n\n"
    "Model Response: {r}\n\nIs the model response correct? Answer yes or no only."
)
_JUDGE_TEMPORAL = _JUDGE_DEFAULT.replace(
    "answer no. \n\nQuestion:",
    "answer no. In addition, do not penalize off-by-one errors for the number of "
    "days. If the question asks for the number of days/weeks/months, etc., and the "
    "model makes off-by-one errors (e.g., predicting 19 days when the answer is "
    "18), the model's response is still correct. \n\nQuestion:",
)
_JUDGE_UPDATE = (
    "I will give you a question, a correct answer, and a response from a model. "
    "Please answer yes if the response contains the correct answer. Otherwise, "
    "answer no. If the response contains some previous information along with an "
    "updated answer, the response should be considered as correct as long as the "
    "updated answer is the required answer.\n\nQuestion: {q}\n\nCorrect Answer: {a}"
    "\n\nModel Response: {r}\n\nIs the model response correct? Answer yes or no only."
)
_JUDGE_PREFERENCE = (
    "I will give you a question, a rubric for desired personalized response, and a "
    "response from a model. Please answer yes if the response satisfies the desired "
    "response. Otherwise, answer no. The model does not need to reflect all the "
    "points in the rubric. The response is correct as long as it recalls and "
    "utilizes the user's personal information correctly.\n\nQuestion: {q}\n\n"
    "Rubric: {a}\n\nModel Response: {r}\n\nIs the model response correct? "
    "Answer yes or no only."
)
_JUDGE_ABSTENTION = (
    "I will give you an unanswerable question, an explanation, and a response from "
    "a model. Please answer yes if the model correctly identifies the question as "
    "unanswerable. The model could say that the information is incomplete, or some "
    "other information is given but the asked information is not.\n\nQuestion: {q}"
    "\n\nExplanation: {a}\n\nModel Response: {r}\n\nDoes the model correctly "
    "identify the question as unanswerable? Answer yes or no only."
)
_JUDGE = {
    "temporal-reasoning": _JUDGE_TEMPORAL,
    "knowledge-update": _JUDGE_UPDATE,
    "single-session-preference": _JUDGE_PREFERENCE,
}


def load(
    path: str, limit: int | None, kinds: set[str] | None, *, stratified: bool = False
) -> list[dict]:
    """Read the benchmark. One JSON record per line.

    ``stratified`` samples evenly across question types. It matters: the file
    is grouped by type, so a plain ``-n 60`` returns sixty questions of ONE
    kind and reports it as a benchmark score. The types differ sharply in
    difficulty -- single-session lookup against multi-session reasoning -- so
    an unstratified head is not an estimate of anything.
    """
    out: list[dict] = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            rec = json.loads(line)
            if kinds and rec["question_type"] not in kinds:
                continue
            out.append(rec)
            if limit and not stratified and len(out) >= limit:
                break
    if not (stratified and limit):
        return out

    buckets: dict[str, list[dict]] = {}
    for rec in out:
        buckets.setdefault(rec["question_type"], []).append(rec)
    picked: list[dict] = []
    i = 0
    while len(picked) < limit and any(len(b) > i for b in buckets.values()):
        for kind in sorted(buckets):
            if len(buckets[kind]) > i and len(picked) < limit:
                picked.append(buckets[kind][i])
        i += 1
    return picked


def state_for(rec: dict, session_chars: int) -> LongMemState:
    sessions = [
        Session(
            date=date,
            turns=tuple((t.get("role", ""), t.get("content", "")) for t in turns),
            session_id=sid,
        )
        for date, turns, sid in zip(
            rec["haystack_dates"],
            rec["haystack_sessions"],
            rec["haystack_session_ids"],
            strict=False,
        )
    ]
    return LongMemState(
        question=rec["question"],
        question_date=rec.get("question_date", ""),
        sessions=sessions,
        session_chars=session_chars,
    )


def judge(provider, rec: dict, response: str) -> bool:
    """Grade one response with the official prompt for its question type."""
    abstention = rec["question_id"].endswith("_abs")
    template = (
        _JUDGE_ABSTENTION
        if abstention
        else _JUDGE.get(rec["question_type"], _JUDGE_DEFAULT)
    )
    prompt = template.format(q=rec["question"], a=rec["answer"], r=response or "(empty)")
    try:
        reply = provider.complete(prompt, max_tokens=10, temperature=0.0)
    except Exception:  # noqa: BLE001 -- a judge failure must not abort the sweep
        return False
    return reply.text.strip().lower().startswith("yes")


def run_truncate(provider, rec: dict, budget_chars: int) -> tuple[str, int]:
    """Baseline: fill ``budget_chars`` with history, most recent first.

    Models what a harness does when the history exceeds the model's window.
    **It is only a fair baseline when the budget really is the model's
    limit** -- see ``run_full`` and the warning in ``main``.
    """
    kept: list[str] = []
    used = 0
    for date, turns in zip(
        reversed(rec["haystack_dates"]), reversed(rec["haystack_sessions"]), strict=False
    ):
        body = "\n".join(f"{t.get('role')}: {t.get('content')}" for t in turns)
        block = f"[{date}]\n{body}"
        if used + len(block) > budget_chars:
            break
        kept.append(block)
        used += len(block)
    prompt = (
        "Answer the question using the chat history below.\n\n"
        f"QUESTION: {rec['question']}\n"
        f"(The question is being asked on {rec.get('question_date', '')}.)\n\n"
        "HISTORY (most recent first):\n"
        + "\n\n".join(kept)
        + "\n\nIf the history does not contain the answer, say so. "
        'Reply with JSON only: {"answer": "<short answer>"}'
    )
    try:
        raw = provider.complete(prompt, max_tokens=400, temperature=0.0).text
    except Exception as exc:  # noqa: BLE001
        return f"(provider error: {type(exc).__name__})", 1
    try:
        data = json.loads(raw[raw.index("{") : raw.rindex("}") + 1])
        return str(data.get("answer", raw)).strip(), 1
    except (ValueError, KeyError):
        return raw.strip(), 1


def run_full(provider, rec: dict) -> tuple[str, int]:
    """Baseline: put the ENTIRE history in one call.

    The fair comparison, and the one that was missing. ``qwen3.6-flash``
    accepts 4,000,000 characters and finds a planted needle at 90% depth in
    1,000,000 -- so on a 490,000-character haystack the flat baseline does not
    have to truncate at all. Measuring against a 24,000-character budget
    compared this harness to a handicapped opponent and inflated the gap.

    This is the baseline a reader should hold the harness to: same model, same
    question, the whole document, one call.
    """
    history = "\n\n".join(
        f"[{date}]\n" + "\n".join(f"{t.get('role')}: {t.get('content')}" for t in turns)
        for date, turns in zip(rec["haystack_dates"], rec["haystack_sessions"], strict=False)
    )
    prompt = (
        "Answer the question using the chat history below.\n\n"
        f"QUESTION: {rec['question']}\n"
        f"(The question is being asked on {rec.get('question_date', '')}.)\n\n"
        f"HISTORY:\n{history}\n\n"
        "If the history does not contain the answer, say so. "
        'Reply with JSON only: {"answer": "<short answer>"}'
    )
    try:
        raw = provider.complete(prompt, max_tokens=400, temperature=0.0).text
    except Exception as exc:  # noqa: BLE001
        return f"(provider error: {type(exc).__name__})", 1
    try:
        data = json.loads(raw[raw.index("{") : raw.rindex("}") + 1])
        return str(data.get("answer", raw)).strip(), 1
    except (ValueError, KeyError):
        return raw.strip(), 1


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--data", default=_DEFAULT_DATA)
    p.add_argument("--model", default="qwen3.6-flash")
    p.add_argument("--judge-model", default=None, help="defaults to --model")
    p.add_argument("--env", default=".env")
    p.add_argument("-n", "--limit", type=int, default=10)
    p.add_argument("--types", default=None, help="comma-separated question types")
    p.add_argument(
        "--stratified",
        action="store_true",
        help="sample evenly across question types (the file is grouped by type, "
        "so a plain -n takes one kind only)",
    )
    p.add_argument(
        "--baseline",
        choices=["none", "truncate", "full"],
        default="none",
        help="flat baseline: 'full' puts the whole history in one call (fair "
        "when it fits the model's window); 'truncate' keeps --budget-chars",
    )
    p.add_argument("--budget-chars", type=int, default=24_000)
    p.add_argument("--session-chars", type=int, default=6000)
    p.add_argument("--workers", type=int, default=8)
    p.add_argument(
        "--baseline-workers",
        type=int,
        default=4,
        help="concurrency for the flat baseline; per-call latency is still "
        "timed individually so the reported figure is not divided by this",
    )
    p.add_argument("--cache", default=".rereact-longmem.db")
    p.add_argument("--save", metavar="PATH")
    p.add_argument("--list", action="store_true", help="describe the data and exit")
    args = p.parse_args(argv)

    if not Path(args.data).exists():
        print(f"benchmark not found: {args.data}", file=sys.stderr)
        print("pass --data with the longmemeval_s path", file=sys.stderr)
        return 2

    kinds = set(args.types.split(",")) if args.types else None
    records = load(args.data, args.limit, kinds, stratified=args.stratified)

    if args.list:
        import statistics

        chars = [
            sum(len(t.get("content", "")) for s in r["haystack_sessions"] for t in s)
            for r in records
        ]
        kinds_count: dict[str, int] = {}
        for r in records:
            kinds_count[r["question_type"]] = kinds_count.get(r["question_type"], 0) + 1
        print(f"{len(records)} questions from {args.data}")
        print(f"haystack: median {statistics.median(chars):,.0f} chars "
              f"(~{statistics.median(chars) / 4:,.0f} tokens), max {max(chars):,}")
        print(f"sessions: median {statistics.median(len(r['haystack_sessions']) for r in records):.0f}")
        for k, v in sorted(kinds_count.items(), key=lambda x: -x[1]):
            print(f"  {k:30} {v:4}")
        return 0

    load_dotenv(args.env)
    base = os.environ.get("REREACT_BASE_URL") or os.environ.get(
        "QWEN_TOKEN_PLAN_BASE_URL"
    )
    key = os.environ.get("REREACT_API_KEY") or os.environ.get("QWEN_TOKEN_PLAN_API_KEY")

    def make_provider(model: str):
        return OpenAICompatProvider(model, base_url=base, api_key=key, timeout=180)

    provider = make_provider(args.model)
    grader = make_provider(args.judge_model or args.model)

    domain = LongMemDomain(session_chars=args.session_chars)
    cache = PersistentCache(args.cache, namespace=f"longmem/{args.model}")

    print(f"LongMemEval  model={args.model}  judge={args.judge_model or args.model}")
    print(f"{len(records)} questions, {args.workers} workers\n")
    print(f"{'#':>3} {'type':<28} {'ok':>3} {'calls':>6} {'sec':>6}  question")
    print("-" * 96)

    rows: list[dict] = []
    t_all = time.perf_counter()
    for i, rec in enumerate(records, 1):
        state = state_for(rec, args.session_chars)
        harness = build_harness(
            domain,
            [(provider, 1.0)],
            budget=Budget(max_depth=6, max_nodes=4000, max_calls=4000),
            retry=RetryPolicy(max_attempts=2),
            parallelism=Parallelism(max_workers=args.workers),
            cache=cache,
        )
        t0 = time.perf_counter()
        try:
            report = harness.run(rec["question"], state)
            answer = domain.answer(state, provider)
            calls = report.stats.calls + 1  # the answering call is outside the tree
        except Exception as exc:  # noqa: BLE001 -- one bad question must not stop the sweep
            answer, calls = f"(harness error: {type(exc).__name__}: {exc})", 0
        dt = time.perf_counter() - t0

        ok = judge(grader, rec, answer)
        rows.append(
            {
                "question_id": rec["question_id"],
                "question_type": rec["question_type"],
                "question": rec["question"],
                "reference": rec["answer"],
                "hypothesis": answer,
                "correct": ok,
                "calls": calls,
                "seconds": round(dt, 1),
                "evidence": len(state.evidence),
            }
        )
        print(
            f"{i:>3} {rec['question_type']:<28} {'Y' if ok else '.':>3} "
            f"{calls:>6} {dt:>6.1f}  {rec['question'][:44]}",
            flush=True,
        )

    elapsed = time.perf_counter() - t_all
    hits = sum(r["correct"] for r in rows)
    print("-" * 96)
    print(f"ReReAct: {hits}/{len(rows)} = {hits / max(1, len(rows)):.1%}  "
          f"({sum(r['calls'] for r in rows)} calls, {elapsed:.0f}s)")

    by_type: dict[str, list[bool]] = {}
    for r in rows:
        by_type.setdefault(r["question_type"], []).append(r["correct"])
    for k, v in sorted(by_type.items()):
        print(f"    {k:<30} {sum(v)}/{len(v)} = {sum(v) / len(v):.0%}")

    if args.baseline != "none":
        full = args.baseline == "full"
        print(
            "\nflat baseline: ENTIRE history in one call"
            if full
            else f"\nflat baseline: most recent {args.budget_chars:,} chars of history"
        )
        # Run the baseline concurrently -- a full-context call takes minutes,
        # and 40 of them in series is hours. Per-call latency is timed
        # individually so the reported seconds-per-question stays truthful:
        # wall/n would understate it by the worker count.
        from concurrent.futures import ThreadPoolExecutor

        def one(rec):
            t0 = time.perf_counter()
            answer, _ = (
                run_full(provider, rec)
                if full
                else run_truncate(provider, rec, args.budget_chars)
            )
            return answer, time.perf_counter() - t0

        b_t0 = time.perf_counter()
        with ThreadPoolExecutor(max_workers=args.baseline_workers) as pool:
            outcomes = list(pool.map(one, records))

        b_hits = 0
        b_secs = []
        for i, (rec, (answer, dt)) in enumerate(zip(records, outcomes, strict=True), 1):
            ok = judge(grader, rec, answer)
            b_hits += ok
            b_secs.append(dt)
            rows[i - 1]["baseline_correct"] = ok
            rows[i - 1]["baseline_answer"] = answer
            rows[i - 1]["baseline_seconds"] = round(dt, 1)
            print(f"{i:>3} {'Y' if ok else '.':>3} {dt:>6.0f}s  "
                  f"{rec['question'][:52]}", flush=True)
        total_chars = [
            sum(len(t.get("content", "")) for s in r["haystack_sessions"] for t in s)
            for r in records
        ]
        seen = sum(total_chars) if full else sum(
            min(args.budget_chars, c) for c in total_chars
        )
        b_wall = time.perf_counter() - b_t0
        b_mean = sum(b_secs) / max(1, len(b_secs))
        label = "flat (full ctx)" if full else "flat (truncate)"
        print(
            f"\n{label}: {b_hits}/{len(rows)} = {b_hits / max(1, len(rows)):.1%}"
            f"   reading {seen / sum(total_chars):.0%} of the history"
            f"   {b_mean:.0f}s/question (per call; {b_wall:.0f}s wall)"
        )
        print(f"ReReAct:        {hits}/{len(rows)} = {hits / max(1, len(rows)):.1%}"
              f"   reading 100% of the history"
              f"   {elapsed / max(1, len(rows)):.0f}s/question")

    if args.save:
        Path(args.save).parent.mkdir(parents=True, exist_ok=True)
        Path(args.save).write_text(json.dumps(rows, indent=2), encoding="utf-8")
        print(f"\nwrote {args.save}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
