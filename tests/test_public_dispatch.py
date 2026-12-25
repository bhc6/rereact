import sys
from types import SimpleNamespace

from examples.public_dispatch import PublicTrace, example_variant, implementation_changed


def test_implementation_check_compares_source_without_running_it(tmp_path):
    before = tmp_path / "before.py"
    after = tmp_path / "after.py"
    source = "raise RuntimeError('never execute')\n\nvalue = 'a b'\n"
    before.write_text(source, encoding="utf8")
    after.write_text(source.replace("\n\n", "\n") + "# comment\n", encoding="utf8")
    assert not implementation_changed(before, after)
    after.write_text(source.replace("a b", "ab"), encoding="utf8")
    assert implementation_changed(before, after)
    before.write_text("if active:\n    run()\nfinish()\n", encoding="utf8")
    after.write_text("if active:\n    run()\n    finish()\n", encoding="utf8")
    assert implementation_changed(before, after)


def test_public_example_replaces_only_an_added_default():
    anchor = "    def render(self, text):\n        return text"
    method = "    def render(self, text, 輸出='plain'):\n        return text + 'plain' + 輸出"
    source = "class Formatter:\n" + anchor + "\n"
    candidate = source.replace(anchor, method)
    issue = "\x60\x60\x60python\r\noutput = fmt.render(value(), 輸出='html')\r\n\x60\x60\x60\r\n"
    assert example_variant(issue, source, anchor, candidate) == {
        "argument": "輸出='html'", "candidate": candidate.replace("輸出='plain'", "輸出='html'")
    }
    assert not example_variant(issue, source, anchor, source)
    assert not example_variant(issue, source + anchor, anchor, candidate)
    assert not example_variant(issue + issue.replace("html", "csv"), source, anchor, candidate)
    for invalid in (issue.replace("'html'", "unknown()"), issue.replace("render", "process"),
                    issue.replace("html", "plain"), issue.replace("html", "../other")):
        assert not example_variant(invalid, source, anchor, candidate)


def test_tracing_inherited_calls_retains_no_argument_values(tmp_path):
    observer = PublicTrace(tmp_path, True)
    definitions = {}
    source = (
        "class Base:\n"
        "    def apply(self, value):\n"
        "        return value\n"
        "class Child(Base):\n"
        "    pass\n"
    )
    exec(compile(source, str(tmp_path / "src" / "logic.py"), "exec"), definitions)
    caller = compile("Child().apply('private payload')", str(tmp_path / "src" / "caller.py"), "exec")
    previous = sys.getprofile()
    try:
        sys.setprofile(observer.profile)
        exec(caller, definitions)
    finally:
        sys.setprofile(previous)
    assert observer.pending == {("src/caller.py", 1, "src/logic.py", 2, "apply", "Child", "Base")}
    report = SimpleNamespace(nodeid="test_private", failed=True, passed=False, when="call")
    observer.pytest_runtest_logreport(report)
    assert not observer.edges
    report.nodeid = "test_valid"
    report.failed = False
    report.passed = True
    observer.pytest_runtest_logreport(report)
    assert observer.edges == observer.pending
    assert "test_valid" not in observer.passed


def test_temporary_paths_do_not_change_parameter_identity(tmp_path):
    def key(directory, index):
        plugin = PublicTrace(tmp_path / directory, False)
        nodeid = f"test_file.py::test_run[{directory}]"
        plugin.pytest_collection_modifyitems([SimpleNamespace(
            nodeid=nodeid, originalname="test_run", parent=SimpleNamespace(nodeid="test_file.py"),
            callspec=SimpleNamespace(indices={"location": index}))])
        return plugin.key(nodeid)

    assert key("one", 0) == key("two", 0)
    assert key("one", 0) != key("one", 1)
