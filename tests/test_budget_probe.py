import pytest

from examples.budget_probe import LIMITS, budgets, stop, truncated


@pytest.mark.parametrize("host", ["dsh", "pi"])
def test_development_probe_changes_only_task_token_cap(host):
    caps = budgets()
    fixed = caps[host + "-fixed-rr"]
    opened = caps[host + "-open-rr"]
    assert opened == dict(fixed, tokens=None)
    assert fixed["tokens"] == LIMITS[host]
    row = dict(status=0, changed=["file.py"], timeout=False, ms=1000, tokens=100000, actions=5)
    assert stop(dict(row, cap=fixed)) == "stop_tokens"
    assert stop(dict(row, cap=opened)) == "delivered"
    assert stop(dict(row, cap=opened, actions=13)) == "stop_tools"
    assert stop(dict(row, cap=opened, ms=45001)) == "timeout"
    assert stop(dict(row, cap=opened, status=1)) == "host_error"
    assert stop(dict(row, cap=opened, exhausted="requests")) == "stop_requests"
    assert stop(dict(row, cap=opened, changed=[])) == "no_patch"


@pytest.mark.parametrize(("pi", "event"), [
    (True, '{"type":"message_end","message":{"role":"assistant","stopReason":"length"}}'),
    (False, '{"type":"final","reason":{"kind":"max-tokens"}}'),
])
def test_distinguish_final_generation_limit_from_host_failure(tmp_path, pi, event):
    path = tmp_path / "run.jsonl"
    path.write_text(event)
    assert truncated(path, pi)
    path.write_text(event + "\n" + event.replace("length", "stop").replace("max-tokens", "completed"))
    assert not truncated(path, pi)
