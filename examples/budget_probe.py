"""Compare task token caps on the four public Flask development tasks."""
import argparse
import json
import shutil
import subprocess
import tempfile
from collections import Counter
from pathlib import Path

from examples.paired_audit import stages
from examples.scaling_study import ROOT, sha, write
from examples.swe_flask import checkout

INPUT = "e313e0ee0c94d12185343b3775ef9119bd0d2ab47bf64735b91edd091e156015"
LIMITS = {"dsh": 34238, "pi": 7959}


def budgets():
    return {f"{host}-{mode}-rr": dict(tokens=limit if mode == "fixed" else None,
                                      tools=12, requests=13, ms=45000)
            for host, limit in LIMITS.items() for mode in ("fixed", "open")}


def generate(out, line_recovery=False):
    public = ROOT / "gain-flask/public.json"
    if sha(public) != INPUT:
        raise ValueError("Unexpected development input")
    tasks = json.loads(public.read_bytes())
    caps = budgets()
    out.mkdir()
    shutil.copyfile(public, out / "public.json")
    with tempfile.TemporaryDirectory(dir=out) as directory:
        trial = Path(directory) / "trial"
        trial.mkdir()
        shutil.copyfile(public, trial / "public.json")
        trees = {}
        for index, task in enumerate(tasks):
            project = checkout(trial.parent / "workspace", index, task)
            trees[task["instance_id"]] = subprocess.check_output(["git", "write-tree"], cwd=project).decode().strip()
            for arm in caps:
                (trial / f"{index}-{arm}").mkdir()
        write(out / "freeze.json", dict(arms=list(caps), input=INPUT, trees=trees,
              runner=sha(Path(__file__)), sources={path.name: sha(path) for path in Path("native").glob("*.mjs")},
              host=sha(Path("examples/repo_trials.mjs")), study=dict(caps=caps, seed=400, experience=[],
              reset=True, development="flask-budget", lineRecovery=line_recovery)))
        shutil.copyfile(out / "freeze.json", trial / "freeze.json")
        subprocess.run(["node", "examples/repo_trials.mjs", str(trial), "results/local-llm",
                        "results/local-llm/Qwen3-0.6B-Q8_0.gguf", "results/pi-control", "--held", "--zero-domain"],
                       check=True)
        (trial / "runs").rename(out / "runs")
    write(out / "seal.json", {file.relative_to(out).as_posix(): sha(file)
                              for file in sorted(out.rglob("*")) if file.is_file()})


def truncated(path, pi):
    for line in reversed(path.read_bytes().splitlines()):
        event = json.loads(line)
        if pi and event["type"] == "message_end" and event["message"]["role"] == "assistant":
            return event["message"].get("stopReason") == "length"
        if not pi and event["type"] == "final":
            return event["reason"]["kind"] == "max-tokens"
    return False


def report(out):
    seal = json.loads((out / "seal.json").read_bytes())
    required = {"public.json", "freeze.json", "runs/events.json", "runs/audit.json", "runs/protocol.json"}
    if not required.issubset(seal):
        raise ValueError("Incomplete seal")
    if any(sha(out / name) != digest for name, digest in seal.items()):
        raise ValueError("Seal mismatch")
    runs = out / "runs"
    tasks = json.loads((out / "public.json").read_bytes())
    rows = json.loads((runs / "events.json").read_bytes())
    audit = json.loads((runs / "audit.json").read_bytes())
    protocol = json.loads((runs / "protocol.json").read_bytes())
    if (any(audit[key] != sha(runs / (key + ".json")) for key in ("events", "protocol")) or
            protocol["input"] != INPUT or protocol["manifest"] != sha(out / "freeze.json")):
        raise ValueError("Mismatched protocol")
    caps = budgets()
    expected = {f"{index}-{arm}": (task["instance_id"], arm) for index, task in enumerate(tasks) for arm in caps}
    if sha(out / "public.json") != INPUT or len(rows) != len(expected):
        raise ValueError("Incomplete development set")
    result = {arm: Counter() for arm in caps}
    identities = {}
    for row in rows:
        arm, key = row["arm"], row["key"]
        path, patch = runs / (key + ".jsonl"), runs / (key + ".patch")
        identity = (row["goal"], row["base"])
        if (expected.pop(key, None) != (row["id"], arm) or row["cap"] != caps[arm] or
                identities.setdefault(row["id"], identity) != identity or
                sha(path) != row["transcript"] or sha(patch) != row["patch"]):
            raise ValueError("Invalid pair")
        stats = result[arm]
        stats.update(stages(path, arm.startswith("pi-")))
        stats.update(tokens=row["tokens"], ms=row["ms"], tools=row["actions"], runs=1)
        reason = stop(row)
        if reason in ("no_patch", "host_error") and truncated(path, arm.startswith("pi-")):
            reason = "output_limit"
        stats["line_references"] += sum(event.get("kind") == "line-reference" for event in row["reviews"])
        stats[reason] += 1
    return result


def stop(row):
    cap = row["cap"]
    if row.get("exhausted"):
        return "stop_" + row["exhausted"]
    if row["timeout"] or row["ms"] > cap["ms"]:
        return "timeout"
    if cap["tokens"] is not None and row["tokens"] > cap["tokens"]:
        return "stop_tokens"
    if row["actions"] > cap["tools"]:
        return "stop_tools"
    if row["status"] != 0:
        return "host_error"
    return "delivered" if row["changed"] else "no_patch"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument("--report", action="store_true")
    parser.add_argument("--line-recovery", action="store_true")
    args = parser.parse_args()
    if not args.report:
        generate(args.out, args.line_recovery)
    print(json.dumps(report(args.out), indent=2))
