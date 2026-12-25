"""Collect public checkout regression results and source-only dispatch evidence."""

import ast
import contextlib
import hashlib
import io
import json
import os
import re
import sys
from functools import lru_cache
from pathlib import Path


def implementation_changed(before, after):
    def structure(path):
        return ast.dump(ast.parse(Path(path).read_bytes()), include_attributes=False)

    return structure(before) != structure(after)


def example_variant(issue, source, anchor, candidate):
    if not anchor or source.count(anchor) != 1:
        return
    prefix, _, suffix = source.partition(anchor)
    if not candidate.startswith(prefix) or not candidate.endswith(suffix):
        return
    changed = candidate[len(prefix):len(candidate) - len(suffix)]
    wrapper = "if True:\n" if anchor.startswith(" ") else ""

    def definition(text):
        statements = ast.parse(wrapper + text).body
        if wrapper:
            statements = statements[0].body
        if len(statements) == 1 and isinstance(statements[0], (ast.FunctionDef, ast.AsyncFunctionDef)):
            return statements[0]

    try:
        original, revised = definition(anchor), definition(changed)
    except SyntaxError:
        return
    if not original or not revised or original.name != revised.name:
        return
    previous = original.args.args
    current = revised.args.args
    if (len(current) != len(previous) + 1 or not revised.args.defaults
            or [item.arg for item in previous] != [item.arg for item in current[:-1]]):
        return
    default = revised.args.defaults[-1]
    if not isinstance(default, ast.Constant) or default.lineno != default.end_lineno:
        return
    parameter = current[-1].arg
    literals = set()
    for block in re.findall(r"^\x60{3}(?:py|python)?[ \t]*\r?\n(.*?)^\x60{3}[ \t]*\r?$", issue, re.M | re.S):
        try:
            statements = ast.parse(block).body
        except SyntaxError:
            continue
        for statement in statements:
            if not isinstance(statement, (ast.Expr, ast.Assign)) or not isinstance(statement.value, ast.Call):
                continue
            call = statement.value
            name = getattr(call.func, "attr", getattr(call.func, "id", None))
            if name != revised.name:
                continue
            for keyword in call.keywords:
                if keyword.arg != parameter or not isinstance(keyword.value, ast.Constant):
                    continue
                value = keyword.value.value
                if type(value) in (int, bool, str) and re.fullmatch(r"[\w .-]{0,48}", str(value)):
                    literals.add(repr(value))
    if len(literals) != 1:
        return
    literal = literals.pop()
    if literal == repr(default.value):
        return
    lines = (wrapper + changed).encode().splitlines(keepends=True)
    line = lines[default.lineno - 1]
    lines[default.lineno - 1] = line[:default.col_offset] + literal.encode() + line[default.end_col_offset:]
    variant = b"".join(lines).decode()[len(wrapper):]
    return {"candidate": prefix + variant + suffix, "argument": parameter + "=" + literal}


class PublicTrace:
    def __init__(self, root, trace):
        self.root = root
        self.trace = trace
        self.passed = set()
        self.failed = set()
        self.edges = set()
        self.pending = set()
        self.identities = {}
        self.failures = {}
        self.source = lru_cache(maxsize=8192)(self.source)

    def source(self, filename):
        file = Path(filename)
        if not file.is_absolute() or not file.is_relative_to(self.root / "src"):
            return None
        path = file.relative_to(self.root).as_posix()
        if file.suffix != ".py" or any(part in {"..", "tests", "test"} for part in file.parts):
            return None
        return path

    def profile(self, frame, event, arg):
        if event != "call" or not frame.f_back:
            return
        code = frame.f_code
        target = self.source(code.co_filename)
        if not target or not code.co_name.isidentifier():
            return
        parent = frame.f_back
        caller = self.source(parent.f_code.co_filename)
        if not caller:
            return
        receiver = owner = ""
        if code.co_argcount and code.co_varnames[0] in {"self", "cls"}:
            value = frame.f_locals.get(code.co_varnames[0])
            actual = type(value) if code.co_varnames[0] == "self" else value
            if isinstance(actual, type):
                receiver = actual.__name__
                for base in actual.__mro__:
                    method = vars(base).get(code.co_name)
                    if isinstance(method, classmethod):
                        method = method.__func__
                    if isinstance(method, type(self.profile.__func__)) and method.__code__ is code:
                        owner = base.__name__
                        break
        self.pending.add((caller, parent.f_lineno, target, code.co_firstlineno, code.co_name, receiver, owner))

    def pytest_collection_modifyitems(self, items):
        for item in items:
            spec = getattr(item, "callspec", None)
            if spec is not None:
                identity = [item.parent.nodeid, item.originalname, sorted(spec.indices.items())]
                self.identities[item.nodeid] = json.dumps(identity)
        if len(set(self.identities.values())) != len(self.identities):
            raise ValueError("Ambiguous parameterized test identities")

    def pytest_runtest_logstart(self, nodeid, location):
        self.pending.clear()
        if self.trace:
            sys.setprofile(self.profile)

    def pytest_runtest_logfinish(self, nodeid, location):
        if self.trace:
            sys.setprofile(None)

    def key(self, nodeid):
        return hashlib.sha256(self.identities.get(nodeid, nodeid).encode()).hexdigest()

    def pytest_runtest_makereport(self, item, call):
        if call.excinfo is None:
            return
        locations = []
        for entry in call.excinfo.traceback:
            source = self.source(str(entry.path))
            if source:
                locations.append([source, entry.lineno + 1])
        self.failures[self.key(item.nodeid)] = [call.excinfo.typename, locations[-2:]]

    def pytest_runtest_logreport(self, report):
        key = self.key(report.nodeid)
        if report.failed:
            self.failed.add(key)
        if report.when == "call" and report.passed:
            self.passed.add(key)
            self.edges.update(self.pending)


def run(root, trace):
    import pytest

    sys.path.insert(0, str(root / "src"))
    os.environ["PYTEST_DISABLE_PLUGIN_AUTOLOAD"] = "1"
    plugin = PublicTrace(root, trace)
    output = io.StringIO()
    try:
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            status = pytest.main(["-q", "-p", "no:cacheprovider", "-o", "addopts=",
                                  "-W", "default::DeprecationWarning", "tests"], plugins=[plugin])
    finally:
        if trace:
            sys.setprofile(None)
    if status not in (0, 1) or not plugin.passed:
        raise RuntimeError("Public suite unavailable: " + output.getvalue()[-600:])
    return {"passed": sorted(plugin.passed - plugin.failed), "failed": sorted(plugin.failed),
            "edges": sorted(plugin.edges), "failures": plugin.failures}


if __name__ == "__main__":
    if sys.argv[1:] == ["--variant"]:
        print(json.dumps(example_variant(**json.load(sys.stdin.buffer))))
    elif sys.argv[1:2] == ["--changed"]:
        print(json.dumps(implementation_changed(*sys.argv[2:])))
    else:
        print(json.dumps(run(Path.cwd(), sys.argv[1:] == ["--trace"])))
