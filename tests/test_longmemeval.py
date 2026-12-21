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
    providers = iter([provider, ScriptedProvider(grade)])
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
    assert ("green" in provider.prompts[-1]) == bool(included)
    assert f"reading {included / 9:.0%} of the history" in output
    assert "1s/question (per call; 1s wall)" in output
    assert output.split("ReReAct:")[-1].splitlines()[0].endswith(" 3s/question")
