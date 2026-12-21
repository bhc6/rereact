"""Offline checks for the evidence path and the LongBench runner."""

from __future__ import annotations

import json

import pytest

from examples import longbench
from rereact import Budget, Parallelism, ProviderError, RetryPolicy, build_harness
from rereact.concurrency import PersistentCache, ResultCache
from rereact.domains.longbench import LongBenchDomain, LongBenchState, chunk, parse_letter
from rereact.providers.base import EchoProvider, ScriptedProvider
from rereact.types import Status


def record(context="blue", **changes):
    return {
        "_id": "first",
        "context": context,
        "question": "Which colour?",
        "choice_A": "orange",
        "choice_B": "blue",
        "choice_C": "red",
        "choice_D": "green",
        "answer": "B",
        "length": "short",
        "difficulty": "easy",
        "domain": "colour",
        **changes,
    }


def quote_excerpt(prompt):
    excerpt = prompt.split("EXCERPT:\n")[1].split("\n\nQuote VERBATIM")[0]
    return json.dumps({"quotes": [excerpt.strip()]})


def harness(provider, **options):
    return build_harness(
        LongBenchDomain(), [(provider, 1.0)], retry=RetryPolicy(max_attempts=2), **options
    )


@pytest.mark.parametrize("text", ["x" * 60_000, "::  first\n\n  code\nnext", "abc def\n" * 30])
def test_chunks_preserve_every_character_and_respect_limit(text):
    limit = 6000 if len(text) > 1000 else 7
    passages = [part.render() for part in chunk(text, limit)]
    assert "".join(passages) == text
    assert all(0 < len(part) <= limit for part in passages)


def test_large_single_paragraph_reaches_multiple_leaves():
    state = longbench.state_for(record("x" * 60_000), 6000)
    provider = ScriptedProvider(quote_excerpt)
    report = harness(provider).run(state.question, state)
    assert report.ok
    assert report.stats.leaves == 10
    assert all(len(prompt) < 7000 for prompt in provider.prompts)


def test_verified_single_chunk_reaches_answer_on_fresh_run_and_cache_hit():
    provider = ScriptedProvider(quote_excerpt)
    runner = harness(provider, cache=ResultCache())
    for hits in [0, 1]:
        state = longbench.state_for(record(), 6000)
        report = runner.run(state.question, state)
        assert report.ok and report.stats.cache_hits == hits
        assert state.evidence == [{"date": "", "quote": "blue"}]
        answerer = ScriptedProvider(default='{"answer":"B"}')
        assert runner.domain.answer(state, answerer) == "B"
        assert "EVIDENCE:\n- blue" in answerer.prompts[0]


def test_cache_includes_passage_and_options_across_processes(tmp_path):
    provider = ScriptedProvider(quote_excerpt)
    records = [
        record("blue\n\ngreen"),
        record("red\n\nblack"),
        record("red\n\nblack", choice_D="black"),
        record("red\n\nblack", choice_D="black"),
    ]
    for item, expected_hits in zip(records, [0, 0, 0, 2], strict=True):
        state = longbench.state_for(item, 6)
        with PersistentCache(tmp_path / "bench.db") as cache:
            runner = harness(provider, cache=cache, parallelism=Parallelism(2))
            report = runner.run(state.question, state)
        assert report.ok
        assert report.stats.cache_hits == expected_hits
        assert [entry["quote"] for entry in state.evidence] == item["context"].split("\n\n")


def test_rejected_quotes_do_not_leak_through_partial_spans():
    def reply(prompt):
        if "EXCERPT:\nitem0" in prompt:
            return '{"quotes":["fabrication"]}'
        return quote_excerpt(prompt)

    state = longbench.state_for(record("\n\n".join(f"item{idx}" for idx in range(12))), 7)
    runner = harness(ScriptedProvider(reply))
    report = runner.run(state.question, state)
    assert report.result.status is Status.PARTIAL
    assert report.stats.verifier_failures == 2
    assert len(state.evidence) == 11
    answerer = ScriptedProvider(default='{"answer":"C"}')
    runner.domain.answer(state, answerer)
    assert "fabrication" not in answerer.prompts[0]
    assert "item1" in answerer.prompts[0]


def test_failed_single_chunk_never_publishes_unverified_evidence():
    state = longbench.state_for(record(), 6000)
    state.evidence = [{"quote": "previous document", "date": ""}]
    report = harness(EchoProvider('{"quotes":["fabrication"]}')).run(state.question, state)
    assert not report.ok
    assert state.evidence == []


def test_depth_budget_limits_nested_spans():
    state = longbench.state_for(record("\n\n".join("blue" for _ in range(64))), 6)
    report = harness(ScriptedProvider(quote_excerpt), budget=Budget(max_depth=2)).run(
        state.question, state
    )
    assert not report.ok
    assert report.stats.max_depth_reached == 1
    assert report.stats.calls == 0


def test_complete_options_and_late_evidence_reach_the_model():
    common = "a" * 300
    state = longbench.state_for(record(choice_A=common + "east", choice_B=common + "west"), 6)
    provider = ScriptedProvider(quote_excerpt)
    runner = harness(provider)
    runner.run(state.question, state)
    state.evidence.extend({"date": "", "quote": f"detail {idx}"} for idx in range(100))
    answerer = ScriptedProvider(default='{"answer":"B"}')
    runner.domain.answer(state, answerer)
    for prompt in [provider.prompts[0], answerer.prompts[0]]:
        assert common + "east" in prompt
        assert common + "west" in prompt
    assert "detail 99" in answerer.prompts[0]


@pytest.mark.parametrize(
    ("reply", "expected"),
    [
        ("The correct answer is definitely (B).", "B"),
        ("The correct answer is choice D", "D"),
        ("Answer: C", "C"),
        ("A", "A"),
        ("(b)", "B"),
        ('{"answer":"D","why":"compare (A)"}', "D"),
        ("I cannot provide a response.", None),
        ("(B) or (C)", None),
        ("The correct answer is ambiguous.", None),
        ("", None),
    ],
)
def test_same_grading_rules_for_both_solvers(reply, expected):
    assert parse_letter(reply) == expected
    provider = EchoProvider(reply)
    state = longbench.state_for(record(), 6)
    assert LongBenchDomain().answer(state, provider) == (expected or "")
    assert longbench.run_flat(provider, record(), 100) == (expected or "")


def test_failed_answer_is_never_credited_as_a():
    def refuse(prompt):
        raise ProviderError("unavailable")

    provider = ScriptedProvider(refuse)
    state = LongBenchState(question="Which?", choices={})
    assert LongBenchDomain().answer(state, provider) == ""
    assert longbench.run_flat(provider, record(), 100) == ""


def test_disabled_baseline_has_no_scores_and_outage_earns_no_credit(
    tmp_path, monkeypatch, capsys
):
    source = tmp_path / "data.json"
    saved = tmp_path / "results.json"
    source.write_text(json.dumps([
        record(answer="A"), record(_id="second", answer="A", length="long", difficulty="hard")
    ]), encoding="utf-8")

    def reply(prompt):
        if "EXCERPT:" in prompt:
            return '{"quotes":["blue"]}'
        raise ProviderError("unavailable")

    monkeypatch.setattr(longbench, "load_dotenv", lambda path: None)
    monkeypatch.setattr(longbench, "OpenAICompatProvider", lambda *args, **kw: ScriptedProvider(reply))
    assert longbench.main([
        "--data", str(source), "--baseline", "none", "--cache", ":memory:", "--save", str(saved)
    ]) == 0
    output = capsys.readouterr().out
    assert "flat" not in output
    assert "0/2" in output
    rows = json.loads(saved.read_text(encoding="utf-8"))
    assert len(rows) == 2
    assert all("flat_correct" not in row and not row["correct"] for row in rows)
