"""Offline tests for the ReReAct coding scheduler and the optional DSH backend."""

from __future__ import annotations

import io
import shutil
import sys
import threading
from pathlib import Path

import pytest

from rereact import Budget, BudgetExhausted, Parallelism, ToolSpec, Verdict, cli
from rereact.coding import CodingScheduler, DshEditor, check_workspace
from rereact.providers.base import Completion, ToolCall

EDITOR = "str_replace_editor"
DSH = Path(__file__).resolve().parents[1] / "rereact" / "dsh"
requires_dsh = pytest.mark.skipif(
    not shutil.which("node") or not (DSH / "node_modules").exists(),
    reason="install Node and run npm ci in rereact/dsh",
)


def action(command, path="demo.py", **fields):
    return ToolCall(EDITOR, {"command": command, "path": path, **fields})


def batch(*calls):
    return Completion(text="", tool_calls=calls)


class Model:
    def __init__(self, *responses):
        self.responses = iter(responses)
        self.prompts = []

    def complete(self, prompt, **kwargs):
        assert kwargs["tools"][0].name == EDITOR
        self.prompts.append(prompt)
        return next(self.responses)


class Editor:
    write = True
    tool = ToolSpec(EDITOR, "demo")

    def __init__(self, execute):
        self._execute = execute
        self.results = {}
        self.tickets = 0

    def execute(self, call, ticket):
        self.results[ticket] = self._execute(call)
        return self.results[ticket]

    def start(self, task):
        return task

    def answer(self, response):
        offset = self.tickets
        self.tickets += len(response.tool_calls)
        return [str(index) for index in range(offset, self.tickets)]

    def advance(self, pending, delivered, feedback, *, check_failed):
        return feedback, {ticket: self.results[ticket] for ticket in delivered}

    def finish(self, verified):
        pass

    def cancel(self):
        pass


def scheduler(model, editor, *, steps=5, nodes=10, check=()):
    return CodingScheduler(
        model,
        editor,
        parallelism=Parallelism(2),
        budget=Budget(max_calls=steps, max_nodes=nodes),
        check=check,
    )


def test_barriers_keep_edits_between_independent_read_groups():
    barrier = threading.Barrier(2, timeout=5)
    completed = []

    def execute(call):
        path = call.arguments["path"]
        if path in ("one", "two"):
            barrier.wait()
        completed.append(path)
        return Verdict.passed(path)

    model = Model(
        batch(
            action("view", "one"),
            action("view", "two"),
            action("create", "third"),
            action("view", "fourth"),
        ),
        Completion("done"),
    )
    result = scheduler(model, Editor(execute)).run("task")
    assert sorted(completed[:2]) == ["one", "two"]
    assert completed[2:] == ["third", "fourth"]
    assert not result.verified and result.edited == ("third",)
    assert model.prompts[-1].index("one") < model.prompts[-1].index("two")


def test_failed_read_stops_following_writes_and_cannot_finish():
    dispatched = []

    def fail(call):
        dispatched.append(call)
        return Verdict.failed("missing file")

    model = Model(batch(action("view"), action("create")), Completion("done"))
    with pytest.raises(BudgetExhausted, match="missing file"):
        scheduler(model, Editor(fail), steps=2).run("task")
    assert dispatched == [action("view")]


def test_oversize_batch_does_not_partially_execute():
    model = Model(batch(action("view"), action("view", "another")))
    with pytest.raises(BudgetExhausted, match="action limit"):
        scheduler(model, Editor(pytest.fail), nodes=1).run("task")


def test_operator_check_does_not_inherit_provider_secrets(tmp_path, monkeypatch):
    monkeypatch.setenv("REREACT_API_KEY", "placeholder")
    command = [sys.executable, "-c", "import os; assert 'REREACT_API_KEY' not in os.environ"]
    assert check_workspace(tmp_path, command).ok
    assert not check_workspace(tmp_path, ["nonexistent-rereact-test-command"]).ok


def test_failed_check_never_returns_unverified_success(tmp_path):
    editor = Editor(pytest.fail)
    editor.root = tmp_path
    model = Model(Completion("done"))
    with pytest.raises(BudgetExhausted, match="Check exited 7"):
        scheduler(model, editor, steps=1, check=[sys.executable, "-c", "exit(7)"]).run("task")


@pytest.mark.parametrize("options", [["--steps", "0"], ["--workers", "0"], ["--check"]])
def test_cli_rejects_invalid_limits_or_empty_check(options):
    assert cli.main(["code", "task", "--model", "fake", *options]) == 2


@requires_dsh
def test_native_editor_is_read_only_by_default_and_rejects_sensitive_paths(tmp_path, request):
    (tmp_path / ".env").write_text("hidden")
    (tmp_path / "demo.py").write_text("hello")
    editor = DshEditor(tmp_path)
    request.addfinalizer(editor.close)
    assert editor.tool.parameters["properties"]["command"]["enum"] == ["view"]
    assert editor.execute(action("view", ".")).detail == "demo.py"
    for path in [".env", ".git/config", "../other", str(tmp_path / "demo.py")]:
        assert not editor.execute(action("view", path)).ok
    assert not editor.execute(action("create", "other", file_text="test")).ok
    assert not (tmp_path / "other").exists()


@requires_dsh
def test_native_editor_versions_replay_and_stale_edits(tmp_path, request):
    editor = DshEditor(tmp_path, write=True)
    request.addfinalizer(editor.close)
    target = tmp_path / "demo.py"
    target.write_text("hello")
    change = action("str_replace", old_str="hello", new_str="hello world")
    assert not editor.execute(change).ok
    assert editor.execute(action("view")).ok
    assert editor.execute(change).ok
    assert editor.execute(change).ok
    assert target.read_text() == "hello world"
    target.write_text("hello again")
    assert not editor.execute(change).ok
    assert target.read_text() == "hello again"
    assert editor.execute(action("create", "new.py", file_text="print(42)")).ok
    assert (tmp_path / "new.py").read_text() == "print(42)"


@requires_dsh
def test_cli_runs_native_edits_after_failed_check(tmp_path, monkeypatch, capsys):
    target = tmp_path / "demo.py"
    target.write_text("wrong", encoding="utf8")
    model = Model(
        Completion("done"),
        batch(action("view")),
        batch(action("str_replace", old_str="wrong", new_str="correct")),
        Completion("corrected"),
    )
    monkeypatch.setattr(cli, "OpenAICompatProvider", lambda *args, **kwargs: model)
    check = "from pathlib import Path; assert Path('demo.py').read_text() == 'correct', 'bad value'"
    args = ["code", "fix", "--model", "fake", "--cwd", str(tmp_path), "--write"]
    assert cli.main([*args, "--check", sys.executable, "-c", check]) == 0
    assert "bad value" in model.prompts[1]
    assert target.read_text() == "correct"
    captured = capsys.readouterr()
    assert "check passed" in captured.err and "corrected" in captured.out


def test_async_read_can_trigger_a_followup_while_another_read_is_blocked():
    release = threading.Event()

    def execute(call):
        path = call.arguments["path"]
        if path == "slow":
            assert release.wait(timeout=5)
        if path == "next":
            release.set()
        return Verdict.passed(f"body of {path}")

    model = Model(
        batch(action("view", "slow"), action("view", "fast")),
        batch(action("view", "next")),
        Completion("done"),
    )
    result = scheduler(model, Editor(execute)).run("task")
    assert result.calls == 3
    assert "body of fast" in model.prompts[1]
    assert "Pending views" in model.prompts[1] and "body of slow" not in model.prompts[1]
    assert all(f"body of {path}" in model.prompts[2] for path in ("fast", "slow", "next"))


def test_late_failed_view_cannot_be_hidden_by_an_early_summary():
    release = threading.Event()

    def execute(call):
        if call.arguments["path"] == "slow":
            assert release.wait(timeout=5)
            return Verdict.failed("delayed failure")
        return Verdict.passed("early")

    class Observer(Model):
        def complete(self, prompt, **kwargs):
            if "Pending views" in prompt:
                release.set()
            return super().complete(prompt, **kwargs)

    model = Observer(
        batch(action("view", "fast"), action("view", "slow")),
        Completion("early answer"),
        Completion("ignore error"),
        Completion("done"),
    )
    with pytest.raises(BudgetExhausted, match="delayed failure"):
        scheduler(model, Editor(execute), steps=4).run("task")
    assert "delayed failure" in model.prompts[2]


def test_evidence_drops_stale_ranges_and_keeps_bounded_records():
    def execute(call):
        if call.arguments["command"] == "view":
            return Verdict.passed("stale" * 2300, evidence=("v1",))
        return Verdict.passed("current", evidence=("v2",))

    model = Model(
        batch(*(action("view", "./demo.py", view_range=[line, line]) for line in range(1, 5))),
        batch(action("str_replace")),
        Completion("done"),
    )
    scheduler(model, Editor(execute)).run("task")
    assert len(model.prompts[1]) < 32200
    assert '"omitted": true' in model.prompts[1] and "stale" in model.prompts[1]
    assert "stale" not in model.prompts[2] and "current" in model.prompts[2]


@requires_dsh
def test_native_session_pairs_calls_and_gates_edit_after_deferred_result(tmp_path):
    release = threading.Event()
    target = tmp_path / "demo.py"
    target.write_text("old")
    (tmp_path / "notes").write_text("important evidence")
    change = action("str_replace", old_str="old", new_str="new")

    class SlowEditor(DshEditor):
        def execute(self, call, call_id=None):
            if call.arguments["path"] == "notes":
                assert release.wait(timeout=5)
            return super().execute(call, call_id)

    class Observer(Model):
        def complete(self, prompt, **kwargs):
            if len(self.prompts) == 1:
                assert "Pending views" in prompt and "important evidence" not in prompt
                release.set()
            if len(self.prompts) == 2:
                assert "important evidence" in prompt
                assert target.read_text() == "old"
            return super().complete(prompt, **kwargs)

    model = Observer(
        batch(action("view", "notes"), action("view")),
        batch(change),
        batch(change),
        Completion("done"),
    )
    with SlowEditor(tmp_path, write=True) as editor:
        process = editor._host.process
        assert scheduler(model, editor).run("fix").edited == ("demo.py",)
        assert target.read_text() == "new"
        events = editor.events()
        assert [event["seq"] for event in events] == list(range(len(events)))
        results = [event for event in events if event["type"] == "tool/result"]
        assert len(results) == 4 and results[0]["data"]["meta"]["deferred"]
        assert results[2]["data"]["message"]["content"][0]["isError"]
        for event in results:
            source = events[event["sourceEventSeqs"][0]]
            assert source["type"] == "tool/call"
            assert source["data"]["callId"] == event["data"]["message"]["source"]["callId"]
        relays = [
            event["data"]
            for event in events
            if event["type"] == "user/message"
            and event["data"]["source"].get("form") == "relay"
        ]
        assert len(relays) == 1 and "important evidence" in relays[0]["content"][0]["text"]
        delivery = next(
            event["seq"]
            for event in events
            if event["type"] == "agent/inbox/spliced"
            and relays[0] in event["data"]["inserted"]
        )
        boundaries = [event["seq"] for event in events if event["type"] == "step/end"]
        assert boundaries[0] < delivery < boundaries[1]
        assert events[-1]["data"]["reason"]["kind"] == "completed"
    assert process.returncode == 0


@requires_dsh
def test_native_check_history_and_session_isolation(tmp_path):
    target = tmp_path / "demo.py"
    target.write_text("wrong")
    model = Model(
        Completion("check"),
        batch(action("view")),
        batch(action("str_replace", old_str="wrong", new_str="right")),
        Completion("fixed"),
    )
    check = [sys.executable, "-c", "assert open('demo.py').read() == 'right'"]
    with DshEditor(tmp_path, write=True) as editor, DshEditor(tmp_path, write=True) as other:
        assert editor.session_id != other.session_id
        assert scheduler(model, editor, check=check).run("demo").verified
        events = editor.events()
        assert [ev["data"]["ok"] for ev in events if ev["type"] == "rereact/check"] == [
            False, True
        ]
        assert not other.events()
        assert not other.execute(action("str_replace", old_str="right", new_str="oops")).ok
        assert target.read_text() == "right"


@requires_dsh
def test_failed_turn_is_balanced_and_process_can_be_reused(tmp_path):
    with DshEditor(tmp_path) as editor:
        with pytest.raises(BudgetExhausted):
            scheduler(Model(batch(action("view", "."))), editor, steps=1).run("first")
        events = editor.events()
        assert events[-1]["type"] == "turn/end"
        assert events[-1]["data"]["reason"]["kind"] == "aborted"
        assert sum(ev["type"] == "step/start" for ev in events) == sum(
            ev["type"] == "step/end" for ev in events
        )
        model = Model(Completion("ok"))
        assert scheduler(model, editor).run("second").summary == "ok"
        assert "first" not in model.prompts[0]
        assert editor.events()[-1]["data"]["turn"] == 2
    with pytest.raises(RuntimeError, match="closed"):
        editor.events()


@requires_dsh
def test_unexpected_host_exit_reports_failure(tmp_path):
    with DshEditor(tmp_path) as editor:
        editor._host.process.kill()
        editor._host.process.wait()
        with pytest.raises((RuntimeError, OSError)):
            editor.start("demo")


def test_text_command_is_not_an_action_or_a_summary():
    model = Model(Completion('I will run\n{"command":"run","path":"."}'), Completion("done"))
    assert scheduler(model, Editor(pytest.fail)).run("task").summary == "done"
    assert "No tool was run" in model.prompts[1]


def test_repeated_reads_after_an_edit_request_summary_without_tools():
    class RepeatModel(Model):
        def complete(self, prompt, **kwargs):
            if not kwargs["tools"]:
                assert "Edits already applied" in prompt
                return Completion("created")
            return super().complete(prompt, **kwargs)

    model = RepeatModel(batch(action("create")), *[batch(action("view"))] * 3)
    result = scheduler(model, Editor(lambda call: Verdict.passed("new"))).run("task")
    assert result.calls == 5 and result.summary == "created"


def test_code_output_supports_a_legacy_console(monkeypatch):
    monkeypatch.setenv("PYTHONIOENCODING", "gbk")
    data = io.BytesIO()
    stream = io.TextIOWrapper(data, encoding="gbk")
    cli._write_code_output("通过 ✓", stream)
    assert data.getvalue().decode("gbk").strip() == "通过 \\u2713"


def test_malformed_model_arguments_do_not_dispatch():
    model = Model(batch(ToolCall(EDITOR, ["view"])))
    with pytest.raises(ValueError, match="JSON object"):
        scheduler(model, Editor(pytest.fail)).run("task")


@requires_dsh
@pytest.mark.parametrize(
    ("path", "reason"),
    [
        ("sub/../../etc/passwd", "traversal out of the workspace"),
        ("sub/../demo.py", "a '..' component, even when it stays inside"),
        ("sub\\..\\demo.py", "backslash traversal"),
        ("secret.key", "a key file"),
        (".env", "an environment file"),
        (".git/config", "the git directory"),
        ("node_modules/x", "a dependency directory"),
        ("demo.py.", "a Windows trailing dot, which resolves to demo.py"),
        ("demo.py ", "a Windows trailing space, which also resolves"),
        ("demo.py::$DATA", "an NTFS alternate data stream"),
        ("demo.py\x00.txt", "a NUL byte truncating the name"),
    ],
)
def test_the_editor_refuses_paths_that_leave_or_hide(tmp_path, request, path, reason):
    """Each of these reaches a file the operator did not offer, or reaches an
    offered one by a name the guard would not recognise. Checked per path
    component rather than on the joined string, so a later component cannot
    undo an earlier check."""
    (tmp_path / "demo.py").write_text("hello", encoding="utf-8")
    (tmp_path / "secret.key").write_text("k", encoding="utf-8")
    (tmp_path / "sub").mkdir()
    editor = DshEditor(tmp_path)
    request.addfinalizer(editor.close)

    assert not editor.execute(action("view", path)).ok, f"allowed {reason}"


@requires_dsh
def test_the_editor_refuses_a_symbolic_link_out_of_the_workspace(tmp_path, request):
    """A symlink is the classic way past a containment check: the name is
    inside, the target is not. Rejected per component, before resolution."""
    outside = tmp_path.parent / "outside-target.txt"
    outside.write_text("secret", encoding="utf-8")
    workspace = tmp_path / "ws"
    workspace.mkdir()
    (workspace / "demo.py").write_text("hello", encoding="utf-8")
    try:
        (workspace / "link.txt").symlink_to(outside)
    except (OSError, NotImplementedError):
        pytest.skip("this platform does not permit creating symlinks here")

    editor = DshEditor(workspace)
    request.addfinalizer(editor.close)
    verdict = editor.execute(action("view", "link.txt"))
    assert not verdict.ok
    assert "secret" not in verdict.detail


@requires_dsh
def test_ordinary_workspace_paths_still_work(tmp_path, request):
    """The guard must not be so strict it blocks real use."""
    (tmp_path / "demo.py").write_text("hello", encoding="utf-8")
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "deep.txt").write_text("x", encoding="utf-8")
    editor = DshEditor(tmp_path)
    request.addfinalizer(editor.close)

    for path in ("demo.py", "./demo.py", "sub/deep.txt"):
        assert editor.execute(action("view", path)).ok, path
