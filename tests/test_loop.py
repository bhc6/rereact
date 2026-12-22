import json

import pytest

from rereact import AgentLoop, ProviderError, ToolSpec
from rereact.providers import OpenAICompatProvider


def call(name, identifier):
    return {"id": identifier, "type": "function",
            "function": {"name": name, "arguments": json.dumps({"x": identifier})}}


def loop(monkeypatch, calls, execute):
    provider = OpenAICompatProvider("rereact")
    responses = iter([{"role": "assistant", "tool_calls": calls, "content": None},
                      {"role": "assistant", "content": "result"},
                      {"role": "assistant", "content": "continued"}])

    def post(path, payload):
        return {"choices": [{"message": next(responses)}]}

    monkeypatch.setattr(provider, "_post", post)
    return AgentLoop(provider, [ToolSpec("custom", "Host tool")], execute)


def test_preserve_paired_batches_and_followups(monkeypatch):
    agent = loop(monkeypatch, [call("custom", "a"), call("custom", "b")],
                 lambda item: item.arguments["x"])
    assert agent.run("first").text == "result"
    assert [item["tool_call_id"] for item in agent.messages if item["role"] == "tool"] == ["a", "b"]
    assert agent.run("second").text == "continued"
    assert agent.messages[0]["content"] == "first"


def test_validate_whole_batch_before_any_dispatch(monkeypatch):
    for invalid in (call("unavailable", "b"), call("custom", "a")):
        agent = loop(monkeypatch, [call("custom", "a"), invalid], pytest.fail)
        with pytest.raises(ProviderError):
            agent.run("first")


def test_host_refusal_stops_siblings(monkeypatch):
    calls = []

    def deny(item):
        calls.append(item)
        raise PermissionError()

    agent = loop(monkeypatch, [call("custom", "a"), call("custom", "b")], deny)
    with pytest.raises(PermissionError):
        agent.run("first")
    assert len(calls) == 1
    assert agent.messages[-1]["tool_call_id"] == "b"
    assert agent.run("unrelated").text == "result"


def test_budget_never_dispatches_last_action(monkeypatch):
    agent = loop(monkeypatch, [call("custom", "a")], pytest.fail)
    with pytest.raises(ProviderError, match="budget"):
        agent.run("first", max_steps=1)
