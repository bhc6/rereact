import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import duckdb
from swe_flask import ROOT, digest, progress

ARCHIVES = {
    "pydata__xarray-4248": "9f3268944db1a41cba10fafb1fd032b93bded404f7a97be1fc6b86c0584ff7c7",
    "pydata__xarray-5131": "4bba74c158bb83c970914ac72667cef5a77589336012b7c8c9b45abb74a1d391",
    "pydata__xarray-3364": "f961fa84fb6fbbcfe4a04aa30026bdff33b8c98ffc49039948b246b024aed82f",
    "sympy__sympy-21627": "0ebec240fdea122ea5ea0a7d41f42c256df64ff8771fc789198d903da5edf9dc",
    "sympy__sympy-12236": "6256eac6e101ce9c0d1d63cd6ef84ace0c610e7a952fad510b6fac5826759efb",
    "sympy__sympy-14774": "ce9adcffaac301ee23a255150e1af3e1fb4fc20900286980aeacb1c66b47b21c",
}


def sample():
    assert digest(ROOT / "swe-lite.parquet") == "438e281d80587aa7be470896ce410557002fde02d2ceee3e099331d308f62dd3"
    query = duckdb.sql("""
        SELECT repo, instance_id, version, base_commit, problem_statement
        FROM 'results/swe-lite.parquet'
        WHERE repo IN ('pydata/xarray', 'sympy/sympy')
        QUALIFY row_number() OVER (PARTITION BY repo ORDER BY sha256(instance_id)) <= 3
        ORDER BY repo, sha256(instance_id)
    """)
    tasks = [dict(zip(query.columns, row, strict=True)) for row in query.fetchall()]
    assert [task["instance_id"] for task in tasks] == list(ARCHIVES)
    return tasks


def checkout(home, task, archives=ARCHIVES):
    commit = task["base_commit"]
    archive = ROOT / (commit + ".zip")
    if not archive.exists():
        subprocess.run(["curl.exe", "-fsSL", f"https://codeload.github.com/{task['repo']}/zip/{commit}",
                        "-o", str(archive)], check=True)
    assert digest(archive) == archives[task["instance_id"]]
    with zipfile.ZipFile(archive) as package:
        package.extractall(home)
    project = home / (task["repo"].split("/")[1] + "-" + commit)
    for args in [["init", "-q"], ["config", "core.autocrlf", "false"],
                 ["config", "core.longpaths", "true"], ["add", "-f", "."]]:
        subprocess.run(["git", *args], cwd=project, check=True)
    return project


def prepare(out):
    tasks = sample()
    out.mkdir()
    manifest = out / "public.json"
    manifest.write_text(json.dumps(tasks), encoding="utf8")
    print(digest(manifest), flush=True)
    for index, task in enumerate(tasks):
        for arm in ("native", "rereact"):
            checkout(out / f"{index}-{arm}", task)


def sealed(out, tasks, freeze=None):
    runs = out / "runs"
    audit = json.loads((runs / "audit.json").read_bytes())
    for key, suffix in (("protocol", ".json"), ("events", ".jsonl")):
        assert audit[key] == digest(runs / (key + suffix))
    protocol = json.loads((runs / "protocol.json").read_bytes())
    assert digest(out / "public.json") == protocol["input"]
    assert json.loads((out / "public.json").read_bytes()) == tasks
    frozen = json.loads(Path("docs/swe-flask-focused.json").read_bytes())["protocol"]
    if protocol.get("revision") in ("multi-repair", "joint-repair"):
        frozen["sources"]["localization.mjs"] = "8a3992ee4d608806e9c2f273991723f315cd0f2d117322ec1fe8da3afcc1733e"
        frozen["sources"]["failures.mjs"] = "ee68a1b44a90f301553cad61da81c1a721c1505f4e5005a6455cbf15e0354b1f"
        if protocol["revision"] == "joint-repair":
            frozen["sources"]["failures.mjs"] = "df6a7742f2247df8518300088452568659eb35a6031f9368420a31db781a1fd1"
    if protocol.get("revision") == "symbol-review":
        frozen["sources"]["localization.mjs"] = "ca5c81fb01a92d89b00acf11fb2e630d75bcbc0ee27227343935f17f8d0e7659"
    if freeze:
        assert protocol["revision"] == "generalization" and protocol["freeze"] == digest(out / "freeze.json")
        frozen["sources"] = freeze["sources"]
    for key in ("limit", "timeout", "sources", "model", "weights", "repositoryRepair"):
        assert protocol[key] == frozen[key]
    previous = "fbca341a087e69ee2ea706b9b7651f9f71d62b5031a31e1a9850e6c3df1a617e"
    scripts = {None: previous, "symbol-review": "0dea09e3952324bf0804570f7340cfd4a5606c13898530d24450896a18290e2c",
               "multi-repair": "7c75e173769539bf56a4087e96f12a09b85b85eb459398df2b7e50287bf1998d",
               "joint-repair": "3c04ec85f0cfa8ccd902466e438560dd7e3045df407edfc11bbb555a0937a6c8"}
    if freeze:
        assert protocol["script"] == freeze["host"]
    else:
        assert protocol["script"] in {scripts[protocol.get("revision")], digest(Path("examples/swe_host.mjs"))}
    events = [json.loads(line) for line in (runs / "events.jsonl").read_bytes().splitlines()]
    assert len(events) == len(tasks) * 2 == len({event["key"] for event in events})
    records = []
    sessions = set()
    for index, task in enumerate(tasks):
        row = {"id": task["instance_id"]}
        pair = [event for event in events if event["id"] == row["id"]]
        assert len(pair) == 2 and pair[0]["base"] == pair[1]["base"]
        goal = ("Fix the following issue in this repository. Inspect the code, edit the implementation "
                "and run relevant pytest tests. Keep tests intact. Report what you verified.\n\n"
                + task["problem_statement"])
        for arm in ("native", "rereact"):
            key = f"{index}-{arm}"
            event = next(item for item in pair if item["key"] == key)
            assert event["goal"] == hashlib.sha256(goal.encode()).hexdigest()
            if freeze:
                assert event["base"] == freeze["trees"][row["id"]]
                assert all(request["model"] == (protocol["model"] if arm == "native" else arm)
                           for request in event["requests"])
            assert 0 < len(event["requests"]) <= protocol["limit"]
            transcript, patch = runs / (key + ".jsonl"), runs / (key + ".patch")
            assert digest(transcript) == event["transcript"] and digest(patch) == event["patch"]
            stream = [json.loads(line) for line in transcript.read_bytes().splitlines()]
            sessions.add(next(item["sessionId"] for item in stream if item["type"] == "session"))
            row[arm] = {name: event[name] for name in ("ms", "status", "timeout", "patch", "transcript")}
            if freeze:
                row[arm].update(inferences=event["inferences"], candidates=event["candidates"])
            row[arm].update(progress=progress(stream), requests=len(event["requests"]),
                            tools=[item["tool"] for item in stream if item["type"] == "tool_call"],
                            patchBytes=patch.stat().st_size)
        records.append(row)
    assert len(sessions) == len(events)
    return {"audit": audit, "protocol": protocol, "rows": records}


def verify(task, candidate, tests, targets, log):
    with tempfile.TemporaryDirectory() as temp:
        project = checkout(Path(temp), task)
        for patch in (candidate, tests):
            if patch and subprocess.run(["git", "apply", "--whitespace=nowarn", "-"], cwd=project,
                                        input=patch, capture_output=True).returncode:
                return {"applied": False}
        repo = task["repo"].split("/")[1]
        python = ROOT / ("swe-" + repo) / "Scripts/python.exe"
        if repo == "sympy":
            paths = re.findall(r"^\+\+\+ b/([\w/]+\.py)$", tests.decode(), re.M)
            assert paths and all(re.fullmatch(r"test_\w+", item) for item in targets)
            args = [*paths, "-k", " or ".join(targets)]
        else:
            args = targets
        xml = Path(temp) / "result.xml"
        env = {name: os.environ[name] for name in ("SYSTEMROOT", "TEMP", "TMP", "PATH", "USERPROFILE")}
        env.update(PYTHONPATH=str(project), PYTHONDONTWRITEBYTECODE="1")
        with log.open("wb") as output:
            result = subprocess.run([str(python), "-m", "pytest", "-q", "-o", "addopts=",
                                     "--junitxml=" + str(xml), *args], cwd=project, env=env,
                                    stdout=output, stderr=subprocess.STDOUT, timeout=120)
        cases = ET.parse(xml).findall(".//testcase") if xml.exists() else []
        names = {item.split("::")[-1] for item in targets}
        matched = [case for case in cases if case.get("name") in names]
        return {"exit": result.returncode, "collected": len(cases), "matched": len(matched),
                "passed": sum(not any(case.find(tag) is not None for tag in ("failure", "error", "skipped"))
                              for case in matched)}


def score(out, report):
    tasks = sample()
    summary = sealed(out, tasks)
    public = ROOT / "swe-agentless-lite-pin.json"
    assert digest(public) == "b38533bcb21bd9f6a750712e71ce92e6502fe08b25db36d40c16b889d66204af"
    resolved = set(json.loads(public.read_bytes())["resolved"])
    summary["public"] = {"submission": "20241028_agentless-1.5_gpt4o", "sha256": digest(public)}
    for index, (task, row) in enumerate(zip(tasks, summary["rows"], strict=True)):
        tests, reference, targets = duckdb.execute(
            "SELECT test_patch, patch, FAIL_TO_PASS FROM 'results/swe-lite.parquet' WHERE instance_id=?",
            [task["instance_id"]]).fetchone()
        if isinstance(targets, str):
            targets = json.loads(targets)
        row.update(targets=len(targets), publicResolved=row["id"] in resolved)
        for arm, patch in (("baseline", b""), ("reference", reference.encode()), ("native", None), ("rereact", None)):
            key = f"{index}-{arm}"
            if patch is None:
                patch = (out / "runs" / (key + ".patch")).read_bytes()
                assert hashlib.sha256(patch).hexdigest() == row[arm]["patch"]
            if not patch and arm != "baseline":
                check = row["baseline"]
            else:
                check = verify(task, patch, tests.encode(), targets, out / (key + ".log"))
            if arm in ("baseline", "reference"):
                row[arm] = check
            else:
                row[arm]["targetCheck"] = check
                if not patch:
                    row[arm]["resolved"] = False
                elif check.get("matched") != len(targets) or check.get("exit") not in (0, 1):
                    raise RuntimeError("Candidate test execution incomplete")
                elif check["passed"] == len(targets):
                    raise RuntimeError("Run full regression checks before scoring a target pass")
                else:
                    row[arm]["resolved"] = False
        assert row["baseline"]["matched"] == row["reference"]["matched"] == len(targets)
        assert row["baseline"]["exit"] == 1 and row["baseline"]["passed"] == 0
        assert row["reference"]["exit"] == 0 and row["reference"]["passed"] == len(targets)
        print(row["id"], row["baseline"], row["reference"], flush=True)
    report.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf8")


if __name__ == "__main__":
    if sys.argv[1] == "prepare":
        prepare(Path(sys.argv[2]))
    elif sys.argv[1] == "score":
        score(Path(sys.argv[2]), Path(sys.argv[3]))
