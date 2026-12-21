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


def _history(rec: dict, budget_chars: int | None) -> tuple[str, int]:
    """Pack whole sessions and count the turn content actually included."""
    sessions = list(zip(rec["haystack_dates"], rec["haystack_sessions"], strict=True))
    if budget_chars is not None:
        sessions.reverse()
    blocks: list[str] = []
    used = 0
    included = 0
    for date, turns in sessions:
        body = "\n".join(f"{turn.get('role')}: {turn.get('content')}" for turn in turns)
        block = f"[{date}]\n{body}"
        size = len(block) + (2 if blocks else 0)
        if budget_chars is not None and used + size > budget_chars:
            break
        blocks.append(block)
        used += size
        included += sum(len(turn.get("content", "")) for turn in turns)
    return "\n\n".join(blocks), included


def _baseline(provider, rec: dict, budget_chars: int | None) -> tuple[str, int]:
    """Return the response and the number of history content characters supplied.

    **The question is repeated after the history, and that is load-bearing.**
    With the question only at the top, 490,000 characters of chat separate it
    from the point of generation, and the model answers a different question
    entirely -- asked for a 5K race time it returned restaurant
    recommendations. Measured on four questions: question-first scored 0/4,
    question-last 1/4, both 1/4.

    Putting it last is also what the official LongBench v2 prompt does. A
    baseline is only worth reporting if it has been given its best shot, and
    prompt layout is part of that.
    """
    history, included = _history(rec, budget_chars)
    order = " (most recent first)" if budget_chars is not None else ""
    ask = (
        f"QUESTION: {rec['question']}\n"
        f"(The question is being asked on {rec.get('question_date', '')}.)"
    )
    prompt = (
        "Answer the question using the chat history below.\n\n"
        f"{ask}\n\n"
        f"HISTORY{order}:\n{history}\n\n"
        f"{ask}\n\n"
        "If the history does not contain the answer, say so. "
        'Reply with JSON only: {"answer": "<short answer>"}'
    )
    try:
        raw = provider.complete(prompt, max_tokens=400, temperature=0.0).text
    except Exception:
        return "", 0
    try:
        data = json.loads(raw[raw.index("{") : raw.rindex("}") + 1])
        return str(data.get("answer", raw)).strip(), included
    except ValueError:
        return raw.strip(), included


def run_truncate(provider, rec: dict, budget_chars: int) -> tuple[str, int]:
    """Return the response and included content length for the most recent sessions."""
    return _baseline(provider, rec, budget_chars)


def run_full(provider, rec: dict) -> tuple[str, int]:
    """Return the response and included content length for the full history."""
    return _baseline(provider, rec, None)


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
    p.add_argument(
        "--synthesise",
        action="store_true",
        help="summarise each slice of the gathered evidence before the root "
        "answers. Adds one reasoning step per slice -- without it the root's "
        "single call is the only reasoning in the whole tree. Costs calls and "
        "puts a model in the reduction path; measure before believing it.",
    )
    p.add_argument(
        "--synthesis-slice",
        type=int,
        default=4,
        help="quotes per summarised slice (default 4)",
    )
    p.add_argument("--workers", type=int, default=8)
    p.add_argument(
        "--baseline-timeout",
        type=int,
        default=1200,
        help="seconds for one full-context baseline call. Must comfortably "
        "exceed the real latency (~275s for 490K chars) or the baseline fails "
        "as a timeout and is silently scored as a wrong answer.",
    )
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
    if args.baseline_workers < 1 or args.workers < 1 or args.budget_chars < 0:
        p.error("worker counts must be positive and budget must be nonnegative")

    if not Path(args.data).exists():
        print(f"benchmark not found: {args.data}", file=sys.stderr)
        print("pass --data with the longmemeval_s path", file=sys.stderr)
        return 2

    kinds = set(args.types.split(",")) if args.types else None
    records = load(args.data, args.limit, kinds, stratified=args.stratified)
    if not records:
        print("0 questions matched the filters")
        return 0 if args.list else 2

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

    def make_provider(model: str, timeout: int = 180):
        return OpenAICompatProvider(
            model, base_url=base, api_key=key, timeout=timeout
        )

    provider = make_provider(args.model)
    grader = make_provider(args.judge_model or args.model)
    # The flat baseline sends the whole history in one call, and a
    # 490,000-character call measures ~275s against ReReAct's ~1s leaves. At
    # the leaf timeout it does not fail slowly -- it fails *silently*, as a
    # provider error the judge then scores as a wrong answer. Measured: 39 of
    # 40 baseline questions "wrong" at exactly 543s, which is three retries of
    # a 180s timeout, not a model that cannot read.
    #
    # A baseline that times out is not a baseline. It gets its own budget.
    baseline_provider = make_provider(args.model, timeout=args.baseline_timeout)

    domain = LongMemDomain(
        session_chars=args.session_chars,
        synthesise=args.synthesise,
        synthesis_slice=args.synthesis_slice,
    )
    cache = PersistentCache(args.cache, namespace=f"longmem/{args.model}")

    print(f"LongMemEval  model={args.model}  judge={args.judge_model or args.model}")
    print(f"{len(records)} questions, {args.workers} workers\n")
    print(f"{'#':>3} {'type':<28} {'ok':>3} {'calls':>6} {'sec':>6}  question")
    print("-" * 96)

    rows: list[dict] = []
    solver_seconds: list[float] = []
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
        solver_seconds.append(dt)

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
    solve_time = sum(solver_seconds)
    hits = sum(r["correct"] for r in rows)
    print("-" * 96)
    print(f"ReReAct: {hits}/{len(rows)} = {hits / max(1, len(rows)):.1%}  "
          f"({sum(row['calls'] for row in rows)} calls, {solve_time:.1f}s solving, "
          f"{elapsed:.1f}s including grading)")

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
            answer, included = (
                run_full(baseline_provider, rec)
                if full
                else run_truncate(baseline_provider, rec, args.budget_chars)
            )
            return answer, included, time.perf_counter() - t0

        b_t0 = time.perf_counter()
        with ThreadPoolExecutor(max_workers=args.baseline_workers) as pool:
            outcomes = list(pool.map(one, records))
        b_wall = time.perf_counter() - b_t0

        b_hits = 0
        b_secs = []
        seen = 0
        for i, (rec, outcome) in enumerate(zip(records, outcomes, strict=True), 1):
            answer, included, dt = outcome
            seen += included
            ok = bool(answer) and judge(grader, rec, answer)
            b_hits += ok
            b_secs.append(dt)
            rows[i - 1]["baseline_correct"] = ok
            rows[i - 1]["baseline_answer"] = answer
            rows[i - 1]["baseline_content_chars"] = included
            rows[i - 1]["baseline_seconds"] = round(dt, 1)
            print(f"{i:>3} {'Y' if ok else '.':>3} {dt:>6.0f}s  "
                  f"{rec['question'][:52]}", flush=True)
        total_chars = [
            sum(len(t.get("content", "")) for s in r["haystack_sessions"] for t in s)
            for r in records
        ]
        b_mean = sum(b_secs) / max(1, len(b_secs))
        label = "flat (full ctx)" if full else "flat (truncate)"
        print(
            f"\n{label}: {b_hits}/{len(rows)} = {b_hits / max(1, len(rows)):.1%}"
            f"   reading {seen / max(1, sum(total_chars)):.0%} of the history"
            f"   {b_mean:.0f}s/question (per call; {b_wall:.0f}s wall)"
        )
        print(f"ReReAct:        {hits}/{len(rows)} = {hits / max(1, len(rows)):.1%}"
              f"   {solve_time / len(solver_seconds):.0f}s/question")

    if args.save:
        Path(args.save).parent.mkdir(parents=True, exist_ok=True)
        Path(args.save).write_text(json.dumps(rows, indent=2), encoding="utf-8")
        print(f"\nwrote {args.save}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
