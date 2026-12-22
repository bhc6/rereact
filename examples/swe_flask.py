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

ROOT = Path("results").resolve()
FILES = {
    "swe-flask-lite.json": "838527b449b248c458d228449585ac10bbfb10a6abb575a1489ca671701f18e1",
    "swe-flask.json": "5315230481725ec3d5d6ce593e5cbcf6b9ed76945afb5628ed3cad3e726e0be6",
}
ARCHIVES = [
    "985147053bba8a5803a36c6a630cea53e8f66dc138a3c71dcf65b188361c49b7",
    "b2ce80e3654c669d9fe43c0d790156d3697f0b1c4e2c9d50c28ff0fbc4e54879",
    "3e11cf775bfcd0bee634373e429968108f128c585e386e51e893c6570d1b9a0c",
    "72dd9d3d9876b2f9043ca8a0671ed0d1cf86ebbd6bac90ef092e8a8dd5ba7d83",
]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def dataset():
    rows = []
    for filename, expected in FILES.items():
        path = ROOT / filename
        assert digest(path) == expected
        for item in json.loads(path.read_bytes())["rows"]:
            row = item["row"]
            for key in ["FAIL_TO_PASS", "PASS_TO_PASS"]:
                if isinstance(row[key], str):
                    row[key] = json.loads(row[key])
            rows.append(row)
    assert len(rows) == len(ARCHIVES)
    return rows


def checkout(home, index, row):
    commit = row["base_commit"]
    archive = ROOT / (commit + ".zip")
    assert digest(archive) == ARCHIVES[index]
    with zipfile.ZipFile(archive) as package:
        package.extractall(home)
    project = home / ("flask-" + commit)
    subprocess.run(["git", "init", "-q"], cwd=project, check=True)
    subprocess.run(["git", "config", "core.autocrlf", "false"], cwd=project, check=True)
    subprocess.run(["git", "add", "-f", "."], cwd=project, check=True)
    return project


def prepare(out, arms=("native", "rereact")):
    out.mkdir()
    tasks = []
    for index, row in enumerate(dataset()):
        for arm in arms:
            checkout(out / f"{index}-{arm}", index, row)
        tasks.append({key: row[key] for key in ("instance_id", "problem_statement", "version", "base_commit")})
    (out / "public.json").write_text(json.dumps(tasks), encoding="utf8")


def validate(index, row, patch, logs, key):
    with tempfile.TemporaryDirectory() as temp:
        project = checkout(Path(temp), index, row)
        for content in (patch, row["test_patch"].encode()):
            if content:
                result = subprocess.run(["git", "apply", "--whitespace=nowarn", "-"], cwd=project, input=content,
                                        capture_output=True)
                if result.returncode:
                    return {"apply": False}
        env = {name: os.environ[name] for name in ["SYSTEMROOT", "TEMP", "TMP", "PATH", "USERPROFILE"]}
        env.update(PYTHONPATH=str(project / "src"), PYTHONDONTWRITEBYTECODE="1")
        venv = ROOT / ("flask-23-311" if row["version"] == "2.3" else "flask-20")
        xml = Path(temp) / "tests.xml"
        targets = sorted({item.split("::")[0] for kind in ["FAIL_TO_PASS", "PASS_TO_PASS"]
                          for item in row[kind]})
        command = [str(venv / "Scripts" / "python.exe"), "-m", "pytest", "-q", "-o", "addopts=",
                   "--junitxml=" + str(xml), *targets]
        with (logs / (key + ".log")).open("wb") as log:
            result = subprocess.run(command, cwd=project, env=env, stdout=log, stderr=subprocess.STDOUT, timeout=120)
        if not xml.exists():
            return {"apply": True, "exit": result.returncode}
        cases = ET.parse(xml).findall(".//testcase")
        outcomes = {case.get("classname").replace(".", "/") + "::" + case.get("name").replace("\\", "/"):
                    not any(case.find(tag) is not None for tag in ("failure", "error", "skipped")) for case in cases}

        def matched(item):
            name = item.replace(".py::", "::").replace("::", "/", item.count("::") - 1)
            if "[" in name and not name.endswith("]"):
                matches = [success for test, success in outcomes.items() if test.startswith(name)]
                return bool(matches) and all(matches)
            return outcomes.get(name, False)

        def hits(kind):
            return sum(matched(item) for item in row[kind])
        return {"apply": True, "exit": result.returncode, "failToPass": hits("FAIL_TO_PASS"),
                "passToPass": hits("PASS_TO_PASS"), "collected": len(cases)}


def progress(stream):
    calls = {item["callId"]: item for item in stream if item["type"] == "tool_call"}
    completed = [calls[item["callId"]] for item in stream
                 if item["type"] == "tool_result" and item["status"] == "completed"]
    edits = [item for item in completed if item["tool"] == "edit"]
    checks = [item for item in completed if item["tool"] in {"pwsh", "bash"} and
              re.match(r"^(?:python3? -m )?pytest(?:\s|$)", item["input"].get("command", ""))]
    return {
        "search": any(item["tool"] == "grep" for item in completed),
        "sourceRead": any(item["tool"] == "read" and item["input"].get("file_path", "").endswith(".py")
                          for item in completed),
        "edits": len(edits),
        "pytest": len(checks),
        "stepTokens": sum(item.get("usage", {}).get("totalTokens", 0) for item in stream
                          if item.get("phase") == "step_end"),
    }


def public_results():
    revision = "40f164d5b8f1d249bf95a6df8b74b577fd8e519d"
    entry = "20241028_agentless-1.5_gpt4o"
    public = {}
    for split, expected in [
        ("lite", "b38533bcb21bd9f6a750712e71ce92e6502fe08b25db36d40c16b889d66204af"),
        ("verified", "d4348eed42bb970040e057b353ddc04e94b9e0c0a1b3685242c9e1647a8c82a2"),
    ]:
        path = ROOT / f"swe-agentless-{split}-pin.json"
        assert digest(path) == expected
        resolved = json.loads(path.read_bytes())["resolved"]
        public[split] = {"revision": revision, "submission": entry, "sha256": expected,
                         "resolved": len(resolved), "matched": sorted(item for item in resolved
                                                                     if item.startswith("pallets__flask-"))}
    return public


def score(out, report, compare=False):
    runs = out / "runs"
    audit = json.loads((runs / "audit.json").read_bytes())
    assert digest(runs / "protocol.json") == audit["protocol"]
    assert digest(runs / "events.jsonl") == audit["events"]
    protocol = json.loads((runs / "protocol.json").read_bytes())
    assert digest(out / "public.json") == protocol["input"]
    events = [json.loads(line) for line in (runs / "events.jsonl").read_bytes().splitlines()]
    assert len(events) == len({event["key"] for event in events}) == 8
    logs = out / "validation"
    logs.mkdir(exist_ok=True)
    rows = []
    for index, row in enumerate(dataset()):
        failing = len(row["FAIL_TO_PASS"])
        passing = len(row["PASS_TO_PASS"])
        baseline = validate(index, row, b"", logs, f"{index}-baseline")
        reference = validate(index, row, row["patch"].encode(), logs, f"{index}-reference")
        assert reference["exit"] == 0 and reference["failToPass"] == failing and reference["passToPass"] == passing
        assert baseline["exit"] == 1 and baseline["failToPass"] == 0 and baseline["passToPass"] == passing
        record = {"id": row["instance_id"], "failToPass": failing, "passToPass": passing,
                  "baseline": baseline, "reference": reference}
        for arm in ("native", "rereact"):
            key = f"{index}-{arm}"
            event = next(item for item in events if item["key"] == key)
            assert event["id"] == row["instance_id"]
            transcript = runs / (key + ".jsonl")
            patch = runs / (key + ".patch")
            assert digest(transcript) == event["transcript"] and digest(patch) == event["patch"]
            stream = [json.loads(line) for line in transcript.read_bytes().splitlines()]
            tools = [item["tool"] for item in stream if item["type"] == "tool_call"]
            diff = patch.read_bytes()
            test = validate(index, row, diff, logs, key) if diff else baseline
            resolved = bool(diff and failing and test.get("exit") == 0 and baseline.get("failToPass") == 0 and
                            reference.get("failToPass") == test.get("failToPass") == failing and
                            reference.get("passToPass") == test.get("passToPass") == passing)
            record[arm] = {"resolved": resolved, "test": test, "status": event["status"],
                           "timeout": event["timeout"], "ms": event["ms"], "requests": len(event["requests"]),
                           "patchBytes": len(diff), "patch": event["patch"], "tools": tools,
                           "progress": progress(stream)}
        print(record["id"], failing, passing, baseline, reference, flush=True)
        rows.append(record)
    result = {"audit": audit, "protocol": protocol, "rows": rows}
    if compare:
        result["public"] = public_results()
    report.write_text(json.dumps(result, indent=2) + "\n", encoding="utf8")


if __name__ == "__main__":
    if sys.argv[1] == "prepare":
        prepare(Path(sys.argv[2]))
    elif sys.argv[1] == "score":
        score(Path(sys.argv[2]), Path(sys.argv[3]), "--compare-public" in sys.argv[4:])
