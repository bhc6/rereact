"""Offline diagnostic for archived function proposals on trusted development checkouts."""

import ast
import difflib
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

if __package__:
    from .swe_flask import ARCHIVES, ROOT, dataset, digest, validate
else:
    from swe_flask import ARCHIVES, ROOT, dataset, digest, validate


def materialize(source, proposal):
    before = proposal["before"]
    code = proposal["function"]
    if not code or source.count(before) != 1:
        return
    start = source.index(before)
    if source.count("\n", 0, start) + 1 != proposal["line"] or start and source[start - 1] != "\n":
        return
    indent = before[:len(before) - len(before.lstrip(" "))]
    try:
        definitions = ast.parse(code).body
        if len(definitions) != 1 or not isinstance(definitions[0], (ast.FunctionDef, ast.AsyncFunctionDef)):
            return
        definition = definitions[0]
        if definition.decorator_list or not re.match(r"(?:async )?def " + re.escape(definition.name) + r"\(", before.lstrip()):
            return
        original = "\n".join(line[len(indent):] for line in before.split("\n"))
        previous = ast.parse(original).body[0]
        if ast.get_docstring(previous) is not None and ast.get_docstring(definition) is None:
            first = definition.body[0]
            if first.lineno == 1:
                return
            doc = ast.get_source_segment(original, previous.body[0])
            lines = code.split("\n")
            lines.insert(first.lineno - 1, " " * first.col_offset + doc)
            code = "\n".join(lines)
        replacement = "\n".join(indent + line if line else "" for line in code.split("\n"))
        updated = source[:start] + replacement + source[start + len(before):]
        compile(updated, proposal["path"], "exec")
    except (ValueError, SyntaxError, RecursionError):
        return
    return updated


def sealed(root):
    runs = root / "runs"
    audit = json.loads((runs / "audit.json").read_bytes())
    for name in ("protocol", "events"):
        assert digest(runs / (name + ".json")) == audit[name]
    protocol = json.loads((runs / "protocol.json").read_bytes())
    assert protocol["archive"] and protocol["input"] == digest(root / "public.json")
    assert protocol["candidateScorer"] == digest(Path(__file__))
    assert protocol["validator"] == digest(Path(__file__).with_name("swe_flask.py"))
    events = json.loads((runs / "events.json").read_bytes())
    assert len(events) == 16 and {event["key"] for event in events} == {
        f"{index}-{host}-{arm}" for index in range(4) for host in ("pi", "dsh") for arm in ("rr", "native")}
    proposals = []
    for event in events:
        key = event["key"]
        file = runs / (key + "-functions.json")
        assert digest(file) == event["functions"]
        entries = json.loads(file.read_bytes())
        trace = [item for item in event["reviews"] if item["kind"] == "function-proposal"]
        for entry, record in zip(entries, trace, strict=True):
            assert record["source"] == hashlib.sha256(entry["before"].encode()).hexdigest()
            assert entry["path"] == record["path"] and entry["line"] == record["line"]
            if entry["function"]:
                assert hashlib.sha256(entry["function"].encode()).hexdigest() == record["candidate"]
            assert re.fullmatch(r"src/(?:[\w-]+/)*[\w-]+\.py", entry["path"])
            proposals.append((key, entry, record))
    return audit, proposals


def score(root, sealed_inputs):
    audit, proposals = sealed_inputs
    logs = root / "proposal-validation"
    logs.mkdir()
    rows = []
    cache = {}
    tasks = dataset()
    for position, (key, proposal, record) in enumerate(proposals):
        index = int(key[0])
        task = tasks[index]
        commit = task["base_commit"]
        archive = ROOT / (commit + ".zip")
        assert digest(archive) == ARCHIVES[index]
        path = proposal["path"]
        with zipfile.ZipFile(archive) as package:
            source = package.read("flask-" + commit + "/" + path).decode()
        updated = materialize(source, proposal)
        row = {"key": key, "position": position, "branch": record["branch"], "round": record["round"],
               "filtered": not record["proposed"], "status": "unmaterialized"}
        rows.append(row)
        if not updated:
            continue
        if updated == source:
            row["status"] = "unchanged"
            continue
        diff = "".join(difflib.unified_diff(source.splitlines(True), updated.splitlines(True),
                                            "a/" + path, "b/" + path)).encode()
        fingerprint = hashlib.sha256(diff).hexdigest()
        row["patch"] = fingerprint
        if (index, fingerprint) not in cache:
            cache[index, fingerprint] = validate(index, task, diff, logs, str(position))
        test = cache[index, fingerprint]
        passed = (test.get("exit") == 0 and test["failToPass"] == len(task["FAIL_TO_PASS"]) > 0
                  and test["passToPass"] == len(task["PASS_TO_PASS"]))
        row["status"] = "pass" if passed else "fail" if test.get("apply") else "unapplied"
    with (root / "candidates.json").open("x", encoding="utf8") as stream:
        json.dump({"audit": audit, "rows": rows}, stream, indent=2)
    print(root.name, len(rows), "proposals", len(cache), "unique patches",
          len({row["key"] for row in rows if row["status"] == "pass"}), "successful task-host pairs")


if __name__ == "__main__":
    if not __debug__ or sys.argv[1:2] != ["--trusted"] or len(sys.argv) < 3:
        raise SystemExit("Use --trusted only for reviewed development candidates in an isolated environment")
    batches = [(Path(directory), sealed(Path(directory))) for directory in sys.argv[2:]]
    for directory, inputs in batches:
        score(directory, inputs)
