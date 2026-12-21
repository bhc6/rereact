"""The MCP server: protocol conformance and failure containment.

A tool server's job is to be unkillable. Everything here is about what happens
when the other side sends something unexpected -- bad JSON, an unknown method,
missing arguments, a tool that raises. None of it may take the server down,
because a crashed server looks to the harness like the *task* failed.
"""

from __future__ import annotations

import json

import pytest

from rereact.mcp import PROTOCOL, TOOLS, Server


@pytest.fixture
def server(tmp_path, monkeypatch):
    monkeypatch.setenv("REREACT_CAPABILITY_PATH", str(tmp_path / "cap.json"))
    monkeypatch.setenv("REREACT_CACHE_PATH", str(tmp_path / "cache.db"))
    return Server()


def _call(server, method, params=None, request_id=1):
    return server.handle(
        {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}}
    )


# -- handshake ----------------------------------------------------------


def test_initialize_reports_the_protocol_and_tool_capability(server):
    result = _call(server, "initialize")["result"]
    assert result["protocolVersion"] == PROTOCOL
    assert "tools" in result["capabilities"]
    assert result["serverInfo"]["name"] == "rereact"


def test_tools_are_listed_with_schemas(server):
    tools = _call(server, "tools/list")["result"]["tools"]
    assert {t["name"] for t in tools} == {
        "rereact_solve",
        "rereact_capability",
        "rereact_explain",
    }
    for tool in tools:
        assert tool["inputSchema"]["type"] == "object"
        assert tool["description"], f"{tool['name']} needs a description"


def test_every_required_argument_is_declared():
    """A required field missing from `properties` is invisible to the caller."""
    for tool in TOOLS:
        schema = tool["inputSchema"]
        for name in schema.get("required", []):
            assert name in schema["properties"], f"{tool['name']}.{name}"


def test_ping_is_answered(server):
    assert _call(server, "ping")["result"] == {}


# -- failure containment ------------------------------------------------


def test_a_notification_gets_no_reply(server):
    """Replying to a notification is a protocol violation."""
    assert server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None


def test_an_unknown_method_is_an_error_not_a_crash(server):
    response = _call(server, "totally/made/up")
    assert response["error"]["code"] == -32601


def test_an_unknown_tool_is_reported_as_a_tool_error(server):
    """Tool-level failures travel in the result, not as protocol errors --
    the model is meant to read them and adjust."""
    response = _call(server, "tools/call", {"name": "nope", "arguments": {}})
    assert response["result"]["isError"] is True
    assert "nope" in response["result"]["content"][0]["text"]


def test_a_raising_tool_becomes_an_error_response(server, monkeypatch):
    def boom(*_args, **_kwargs):
        raise RuntimeError("the wheels came off")

    monkeypatch.setattr(server, "solve", boom)
    response = _call(
        server, "tools/call", {"name": "rereact_solve", "arguments": {}}
    )
    assert "the wheels came off" in response["error"]["message"]


def test_solve_without_configuration_explains_itself(server, monkeypatch):
    """A missing endpoint must produce instructions, not a stack trace."""
    monkeypatch.delenv("REREACT_BASE_URL", raising=False)
    monkeypatch.delenv("REREACT_MODEL", raising=False)
    text = server.solve({"task": "t", "document": "d", "fields": [{"name": "a"}]})
    assert "REREACT_BASE_URL" in text


def test_solve_with_no_fields_says_so(server, monkeypatch):
    monkeypatch.setenv("REREACT_BASE_URL", "http://localhost:1/v1")
    monkeypatch.setenv("REREACT_MODEL", "m")
    assert "nothing to extract" in server.solve(
        {"task": "t", "document": "d", "fields": []}
    )


def test_explain_before_any_run_is_a_hint_not_an_error(server):
    assert "No run yet" in server.explain()


def test_capability_report_works_when_empty(server):
    text = _call(
        server, "tools/call", {"name": "rereact_capability", "arguments": {}}
    )["result"]["content"][0]["text"]
    assert "no observations" in text or "node_type" in text


# -- serialisation ------------------------------------------------------


def test_every_response_is_json_serialisable(server):
    for method, params in [
        ("initialize", {}),
        ("tools/list", {}),
        ("tools/call", {"name": "rereact_explain", "arguments": {}}),
        ("bogus", {}),
    ]:
        json.dumps(_call(server, method, params))


def test_an_error_reply_carries_no_traceback_or_local_path(server, monkeypatch, capsys):
    """The client is another program across a trust boundary.

    A traceback carries absolute filesystem paths, the module layout and
    local variable names. Those belong in the operator's logs, not in a reply
    to whatever connected to the server. The exception type and message are
    enough for a caller to tell a bad argument from a server fault.
    """

    def boom(*_args, **_kwargs):
        secret_local = "C:/private/keys.json"  # noqa: F841 - must not be echoed
        raise RuntimeError("the wheels came off")

    monkeypatch.setattr(server, "solve", boom)
    response = _call(server, "tools/call", {"name": "rereact_solve", "arguments": {}})

    blob = json.dumps(response)
    assert "the wheels came off" in response["error"]["message"]
    assert "Traceback" not in blob
    assert "mcp.py" not in blob
    assert "keys.json" not in blob
    assert "data" not in response["error"], "no diagnostic payload may be returned"

    # It must still reach the operator, on stderr -- stdout is the JSON-RPC
    # stream and writing there would corrupt the protocol too.
    captured = capsys.readouterr()
    assert "Traceback" in captured.err
    assert "Traceback" not in captured.out
