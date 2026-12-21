"""Regression checks across domains and scheduling modes."""

from __future__ import annotations

import json
import re
import threading
import time

import pytest

from rereact import Ladder, ModelTier, Parallelism, ResultCache, build_harness
from rereact.baselines import flat_baseline
from rereact.domains.ledger import Expr, LedgerDomain, LedgerState
from rereact.domains.longmem import LongMemDomain, LongMemState, Session
from rereact.domains.textops import FieldSpec, TextOpsDomain, TextOpsState
from rereact.providers.base import EchoProvider, ScriptedProvider


def test_nested_recursion_shares_one_worker_limit():
    lock = threading.Lock()
    active = 0
    peak = 0

    def watch(prompt):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(active, peak)
        time.sleep(0.005)
        with lock:
            active -= 1
        return '{"quotes":[]}'

    state = LongMemState(
        question="when?",
        sessions=[Session(str(idx), (("user", "message"),)) for idx in range(64)],
    )
    runner = build_harness(
        LongMemDomain(), [(ScriptedProvider(watch), 1.0)], parallelism=Parallelism(2)
    )
    report = runner.run(state.question, state)
    assert report.ok
    assert report.stats.calls == 64
    assert peak == 2
    assert report.stats.max_depth_reached == 2


def test_oversized_single_history_splits_by_turn_and_preserves_parent_depth():
    state = LongMemState(
        question="when?",
        sessions=[Session("Monday", (("user", "first"), ("user", "second")))],
        session_chars=8,
    )
    provider = EchoProvider('{"quotes":[]}')
    runner = build_harness(LongMemDomain(), [(provider, 1.0)])
    report = runner.run(state.question, state)
    assert report.ok
    assert report.stats.max_depth_reached == 2 and provider.calls == 2
    root = runner.domain.root(state.question, state)
    session = runner.domain.decompose(root, state, provider)[0]
    child = runner.domain.decompose(session, state, provider)[0]
    assert session.parent_id == root.node_id and child.parent_id == session.node_id


def test_worker_limit_does_not_add_sibling_context_to_parallel_groups():
    state = TextOpsState(
        document="\n".join(f"## Office {idx}\nOslo" for idx in range(16)),
        fields=[FieldSpec("city", "city")],
    )
    provider = ScriptedProvider(default='{"city":"Oslo"}')
    runner = build_harness(
        TextOpsDomain(max_section_chars=20), [(provider, 1.0)], parallelism=Parallelism(2)
    )
    report = runner.run("city", state)
    assert report.ok and report.stats.max_depth_reached == 2
    assert all("ALREADY DONE:" not in prompt for prompt in provider.prompts)


def test_flat_baseline_always_runs_whole_document():
    state = TextOpsState(
        document="# Heading\n" + "x" * 1500 + "\n## City\nOslo",
        fields=[FieldSpec("city", "city")],
    )
    provider = ScriptedProvider(default='{"city":"Oslo"}')
    runner = flat_baseline(
        TextOpsDomain(),
        {provider.model_id: provider},
        Ladder((ModelTier(provider.model_id, 1.0),)),
    )
    report = runner.run("extract", state)
    assert report.ok and report.stats.decompositions == 0
    assert provider.calls == 1 and state.document in provider.prompts[0]


def test_wide_required_schema_checks_only_the_owned_slice():
    def fill(prompt):
        if "exactly these keys: " in prompt:
            keys = prompt.split("exactly these keys: ")[-1].strip().split(", ")
        else:
            keys = re.findall(r'Reply with exactly: \{"(\w+)"', prompt)
        return json.dumps(dict.fromkeys(keys, "present"))

    fields = [FieldSpec(f"field{idx}", "field") for idx in range(9)]
    state = TextOpsState(document="present", fields=fields)
    runner = build_harness(TextOpsDomain(), [(ScriptedProvider(fill), 1.0)])
    report = runner.run("extract", state)
    assert report.ok, report.tree()
    assert report.result.result == {spec.name: "present" for spec in fields}


@pytest.mark.parametrize("batched", [False, True])
def test_cache_keys_include_source_for_direct_and_batch_calls(batched):
    def read(prompt):
        value = "Oslo" if "Oslo" in prompt.split("TEXT:")[-1] else "Tokyo"
        return json.dumps({"city": value, "office": value})

    fields = [FieldSpec("city", "city")]
    if batched:
        fields.append(FieldSpec("office", "office"))
    provider = ScriptedProvider(read)
    runner = build_harness(
        TextOpsDomain(max_section_chars=30), [(provider, 1.0)], cache=ResultCache()
    )
    for city in ("Oslo", "Tokyo"):
        document = city + (" " + "padding" * 10 if batched else "")
        report = runner.run("extract", TextOpsState(document=document, fields=fields))
        assert report.ok
        assert report.stats.cache_hits == 0
        assert report.result.result == {spec.name: city for spec in fields}
        assert report.stats.batched_calls == int(batched)


def test_ledger_cache_includes_document_and_quantities():
    provider = ScriptedProvider(lambda prompt: '{"value":7}' if "count 7" in prompt else '{"value":9}')
    runner = build_harness(LedgerDomain(), [(provider, 1.0)], cache=ResultCache())
    for value in (7, 9):
        state = LedgerState(
            document=f"count {value}", quantities={"count": value}, expression=Expr("value", "count")
        )
        report = runner.run("count", state)
        assert report.ok and report.result.result == value
        assert report.stats.cache_hits == 0


@pytest.mark.parametrize("number", ["NaN", "Infinity", "-Infinity", "1e999"])
def test_non_finite_ledger_answers_fail_verification(number):
    state = LedgerState(document="count 7", quantities={"count": 7}, expression=Expr("value", "count"))
    provider = EchoProvider('{"value":' + number + "}")
    report = build_harness(LedgerDomain(), [(provider, 1.0)]).run("count", state)
    assert not report.ok and report.stats.verifier_failures > 0
