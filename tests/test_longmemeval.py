"""Compare solver times and coverage with a controlled clock and offline providers."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from examples import longmemeval
from rereact.providers.base import ScriptedProvider


def example():
    return {
        "question_id": "test",
        "question_type": "multi-session",
        "question": "What colour?",
        "answer": "green",
        "haystack_session_ids": ["first", "second"],
        "haystack_dates": ["Monday", "Tuesday"],
        "haystack_sessions": [
            [{"role": "user", "content": "blue"}],
            [{"role": "user", "content": "green"}],
        ],
    }


def test_truncation_accounts_for_roles_dates_and_separators():
    full, count = longmemeval._history(example(), None)
    assert count == 9 and full.index("blue") < full.index("green")
    prefix, count = longmemeval._history(example(), len(full) - 1)
    assert count == 5 and "blue" not in prefix and "green" in prefix
    reverse, count = longmemeval._history(example(), len(full))
    assert count == 9 and reverse.index("green") < reverse.index("blue")


@pytest.mark.parametrize(("mode", "included"), [("full", 9), ("truncate", 0)])
def test_time_excludes_grading_and_coverage_matches_prompt(
    mode, included, monkeypatch, tmp_path, capsys
):
    clock = 0.0

    def solve(prompt):
        nonlocal clock
        clock += 1
        if "ONE session" in prompt:
            return '{"quotes":["green"]}' if "green" in prompt else '{"quotes":[]}'
        return '{"answer":"green"}'

    def grade(prompt):
        nonlocal clock
        clock += 10
        return "yes"

    provider = ScriptedProvider(solve)
    baseline = ScriptedProvider(solve)
    # Three clients, in construction order: solver, grader, baseline. The
    # baseline gets its own because a full-context call takes minutes while a
    # leaf takes a second -- sharing the leaf's fail-fast timeout made 39 of
    # 40 baseline questions time out and score as wrong answers.
    providers = iter([provider, ScriptedProvider(grade), baseline])
    monkeypatch.setattr(longmemeval, "load_dotenv", lambda path: None)
    monkeypatch.setattr(longmemeval, "time", SimpleNamespace(perf_counter=lambda: clock))
    monkeypatch.setattr(longmemeval, "OpenAICompatProvider", lambda *args, **kwargs: next(providers))
    source = tmp_path / "data.jsonl"
    source.write_text(json.dumps(example()) + "\n", encoding="utf-8")
    saved = tmp_path / "result.json"
    args = [
        "--data", str(source), "--save", str(saved), "--cache", ":memory:",
        "--baseline", mode, "--budget-chars", "9", "--workers", "1",
    ]
    assert longmemeval.main(args) == 0
    output = capsys.readouterr().out
    row = json.loads(saved.read_text(encoding="utf-8"))[0]
    assert row["seconds"] == 3
    assert row["baseline_seconds"] == 1
    assert row["baseline_content_chars"] == included
    assert "3.0s solving, 13.0s including grading" in output
    assert ("green" in baseline.prompts[-1]) == bool(included)
    assert f"reading {included / 9:.0%} of the history" in output
    assert "1s/question (per call; 1s wall)" in output
    assert output.split("ReReAct:")[-1].splitlines()[0].endswith(" 3s/question")


def test_the_baseline_client_gets_a_longer_timeout_than_the_leaves(
    monkeypatch, tmp_path
):
    """A baseline that times out is not a baseline -- it is a silent zero.

    Measured once: 39 of 40 full-context questions scored wrong at exactly
    543s, which is three retries of the leaves' 180s timeout against calls
    that genuinely need ~275s. The judge then graded the timeout string as a
    wrong answer, producing a flat score of 0/40 that looked like a result.
    """
    timeouts: list[int] = []

    def solve(prompt):
        if "ONE session" in prompt:
            return '{"quotes":[]}'
        return '{"answer":"green"}'

    def make(*args, **kwargs):
        timeouts.append(kwargs.get("timeout"))
        return ScriptedProvider(solve if len(timeouts) != 2 else (lambda p: "yes"))

    monkeypatch.setattr(longmemeval, "load_dotenv", lambda path: None)
    monkeypatch.setattr(longmemeval, "OpenAICompatProvider", make)
    source = tmp_path / "data.jsonl"
    source.write_text(json.dumps(example()) + "\n", encoding="utf-8")
    assert (
        longmemeval.main(
            [
                "--data", str(source), "--cache", ":memory:",
                "--baseline", "full", "--workers", "1",
                "--baseline-timeout", "1500",
            ]
        )
        == 0
    )
    solver_timeout, _grader, baseline_timeout = timeouts
    assert baseline_timeout == 1500
    assert baseline_timeout > solver_timeout, (
        "the full-context baseline must not inherit the leaves' fail-fast "
        "timeout; that turns a slow answer into a wrong one"
    )
