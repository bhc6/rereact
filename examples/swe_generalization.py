import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import duckdb
from swe_freeze import select, strategy
from swe_holdout import ROOT, checkout, digest, sealed

RUNNER = """
import json, pytest, sys
from pathlib import Path
requested = json.loads(Path(sys.argv[1]).read_text(encoding="utf8"))
results = {"collected": {}, "outcomes": {}}
class Select:
    def pytest_collection_modifyitems(self, items):
        selected = []
        for item in items:
            key = item.nodeid if item.nodeid in requested else item.name
            if key in requested:
                results["collected"].setdefault(key, []).append(item.nodeid)
                selected.append(item)
        items[:] = selected

    def pytest_runtest_logreport(self, report):
        if report.when == "call" or report.outcome != "passed":
            results["outcomes"].setdefault(report.nodeid, []).append(report.outcome)
status = pytest.main(["-q", "-o", "addopts=", *sys.argv[3:]], plugins=[Select()])
Path(sys.argv[2]).write_text(json.dumps(results), encoding="utf8")
sys.exit(status)
"""


def count_cases(results, cases, expected):
    total = 0
    for case in cases:
        entries = results.get("collected", {}).get(case, [])
        if len(entries) != 1:
            continue
        node = entries[0]
        if case != node and ("::" in case or node.split("::")[-1] != case):
            continue
        if results["outcomes"].get(node) == [expected]:
            total += 1
    return total


def verify(task, archives, patch, tests, failures, regressions, log):
    with tempfile.TemporaryDirectory() as temp:
        home = Path(temp)
        project = checkout(home, task, archives)
        for change in (patch, tests):
            if change and subprocess.run(["git", "apply", "--whitespace=nowarn", "-"], cwd=project,
                                         input=change, capture_output=True).returncode:
                return {"applied": False}
        repo = task["repo"].split("/")[1]
        python = ROOT / ("swe-" + repo) / "Scripts/python.exe"
        cases = failures + regressions
        assert failures and len(cases) == len(set(cases))
        paths = {item.split("::")[0] for item in cases if "::" in item}
        if any("::" not in item for item in cases):
            paths.update(re.findall(r"^\+\+\+ b/([\w./-]+\.py)$", tests.decode(), re.M))
        assert paths and all(re.fullmatch(r"[\w/-]+\.py", path) and not path.startswith(("-", "/")) for path in paths)
        inputs, outputs = home / "cases.json", home / "observed.json"
        inputs.write_text(json.dumps(cases), encoding="utf8")
        env = {name: os.environ[name] for name in ("SYSTEMROOT", "TEMP", "TMP", "PATH", "USERPROFILE")}
        env.update(PYTHONPATH=str(project), PYTHONDONTWRITEBYTECODE="1")
        try:
            with log.open("wb") as output:
                proc = subprocess.run([str(python), "-c", RUNNER, str(inputs), str(outputs), *sorted(paths)],
                                      cwd=project, env=env, stdout=output, stderr=subprocess.STDOUT, timeout=150)
        except subprocess.TimeoutExpired:
            return {"timeout": True}
        results = json.loads(outputs.read_bytes()) if outputs.exists() else {}
        return {"exit": proc.returncode, "failed": count_cases(results, failures, "failed"),
                "passed": count_cases(results, failures, "passed"),
                "regressionsPassed": count_cases(results, regressions, "passed")}


def score(out, report):
    if not __debug__:
        raise RuntimeError("Audit checks require Python assertions")
    freeze = json.loads((out / "freeze.json").read_bytes())
    frozen_policy = json.loads((out / "strategy.json").read_bytes())
    assert all(freeze[key] == value for key, value in frozen_policy.items())
    assert freeze["sampler"] == strategy()["sampler"]
    assert freeze["input"] == digest(out / "public.json")
    tasks = select(freeze)
    summary = sealed(out, tasks, freeze)
    summary["freeze"] = freeze
    summary["scorer"] = digest(Path(__file__))
    public = ROOT / "swe-agentless-lite-pin.json"
    assert digest(public) == "b38533bcb21bd9f6a750712e71ce92e6502fe08b25db36d40c16b889d66204af"
    resolved = set(json.loads(public.read_bytes())["resolved"])
    summary["public"] = {"submission": "20241028_agentless-1.5_gpt4o", "sha256": digest(public)}
    for index, (task, row) in enumerate(zip(tasks, summary["rows"], strict=True)):
        tests, reference, failures, regressions = duckdb.execute(
            "SELECT test_patch, patch, FAIL_TO_PASS, PASS_TO_PASS FROM 'results/swe-lite.parquet' WHERE instance_id=?",
            [task["instance_id"]]).fetchone()
        failures, regressions = [json.loads(items) if isinstance(items, str) else items
                                 for items in (failures, regressions)]
        row.update(targets=len(failures), regressions=len(regressions), publicResolved=row["id"] in resolved)
        for arm, patch in (("baseline", b""), ("reference", reference.encode()), ("native", None), ("rereact", None)):
            key = f"{index}-{arm}"
            if patch is None:
                patch = (out / "runs" / (key + ".patch")).read_bytes()
                assert hashlib.sha256(patch).hexdigest() == row[arm]["patch"]
            if patch or arm == "baseline":
                check = verify(task, freeze["archives"], patch, tests.encode(), failures, regressions, out / (key + ".log"))
            else:
                check = row["baseline"]
            passed = check.get("exit") == 0 and check.get("passed") == len(failures) and check.get("regressionsPassed") == len(regressions)
            if arm == "baseline":
                row[arm] = check
                valid = check.get("exit") == 1 and check.get("failed") == len(failures) and check.get("regressionsPassed") == len(regressions)
            elif arm == "reference":
                row[arm] = check
                row["controlsValid"] = valid and passed
            else:
                row[arm]["check"] = check
                row[arm]["resolved"] = bool(row["controlsValid"] and patch and passed
                                            and row[arm]["status"] == 0 and not row[arm]["timeout"])
        print(row["id"], row["targets"], row["regressions"], row["baseline"], row["reference"], flush=True)
    report.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf8")


if __name__ == "__main__":
    score(Path(sys.argv[1]), Path(sys.argv[2]))
