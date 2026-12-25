"""Post-score read coverage of the original lines changed by a reference patch."""

import json
import re
import sys
from pathlib import Path

if __package__:
    from examples.swe_flask import dataset, digest
else:
    from swe_flask import dataset, digest


def changed_lines(patch):
    path = line = None
    targets = set()
    for text in patch.splitlines():
        if text.startswith("diff --git "):
            path = line = None
        elif line is None and text.startswith("--- a/"):
            path = text[6:]
        elif match := re.match(r"^@@ -(\d+)", text):
            line = int(match[1])
        elif path and line is not None:
            if text.startswith("-"):
                targets.add((path, line))
                line += 1
            elif text.startswith("+"):
                targets.add((path, max(1, line - 1)))
            elif text.startswith(" "):
                line += 1
    return targets


def read_lines(log, pi):
    calls = {}
    for raw in log.read_bytes().splitlines():
        event = json.loads(raw)
        if pi:
            if event["type"] == "tool_execution_start" and event["toolName"] == "read":
                calls[event["toolCallId"]] = event["args"]
            if (event["type"] != "tool_execution_end" or event.get("isError") is not False or
                    event["toolCallId"] not in calls):
                continue
            params = calls[event["toolCallId"]]
            body = "\n".join(part.get("text", "") for part in event["result"]["content"])
            body = re.split(r"\n\n\[(?:\d+ more lines|Showing lines)", body)[0]
            start = params.get("offset", 1)
            for number in range(start, start + len(body.splitlines())):
                yield params["path"], number
        else:
            if event["type"] == "tool_call" and event["tool"] == "read":
                calls[event["callId"]] = event["input"]
            if (event["type"] != "tool_result" or event["status"] != "completed" or
                    event["callId"] not in calls):
                continue
            for number in re.findall(r"^(\d+): ", event["result"], re.MULTILINE):
                yield calls[event["callId"]]["file_path"], int(number)


def measure(directory):
    runs = directory / "runs"
    audit = json.loads((runs / "audit.json").read_bytes())
    assert digest(runs / "events.json") == audit["events"]
    events = json.loads((runs / "events.json").read_bytes())
    references = {row["instance_id"]: changed_lines(row["patch"]) for row in dataset()}
    totals = {}
    for event in events:
        log = runs / (event["key"] + ".jsonl")
        assert digest(log) == event["transcript"]
        target = references[event["id"]]
        assert target
        observed = set(read_lines(log, event["arm"].startswith("pi-")))
        counts = totals.setdefault(event["arm"], {"tasks": 0, "file": 0, "range": 0})
        counts["tasks"] += 1
        counts["file"] += bool({path for path, _ in target} & {path for path, _ in observed})
        counts["range"] += bool(target & observed)
    return totals


def sealed_ranges(directory):
    from collections import Counter

    import duckdb

    from examples.scaling_score import read_arm, select, trial_paths

    summary = json.loads((directory / "summary.json").read_bytes())
    seal = json.loads((directory / "seal.json").read_bytes())
    if digest(directory / "seal.json") != summary["seal"] or any(
            not (directory / name).resolve().is_relative_to(directory.resolve()) or
            digest(directory / name) != expected for name, expected in seal.items()):
        raise ValueError("Sealed inputs changed")
    manifest = json.loads((directory / "registration.json").read_bytes())
    parquet = directory.parent / "swe-lite.parquet"
    if digest(parquet) != manifest["dataset"]:
        raise ValueError("Dataset mismatch")
    identifiers = summary["ids"]
    order = [name for name in manifest["ids"] if name not in summary["rejected"]]
    if identifiers != order[:manifest["target"]] or len(set(identifiers)) != manifest["target"]:
        raise ValueError("Unexpected evaluation cohort")
    with duckdb.connect() as connection:
        references = {name: changed_lines(patch) for name, patch in connection.execute(
            "SELECT instance_id, patch FROM read_parquet(?)", [str(parquet)]).fetchall() if name in identifiers}
    totals = {}
    for identifier in identifiers:
        root = directory / identifier
        targets = references[identifier]
        if not targets:
            raise ValueError("Missing reference locations")
        paths = {path for path, _ in targets}
        for host in manifest["hosts"]:
            for arm in manifest["arms"]:
                for multiple in manifest["multipliers"]:
                    counts = totals.setdefault(f"{host}-{arm}-{multiple}", Counter())
                    runs, observations = [], set()
                    for folder, name in trial_paths(root, manifest, host, arm, multiple):
                        if any((folder / filename).relative_to(directory).as_posix() not in seal for filename in
                               ("events.json", f"0-{name}.json", f"0-{name}.jsonl", f"0-{name}.patch")):
                            raise ValueError("Unsealed run")
                        runs.append(read_arm(folder, name))
                        observations.update(read_lines(folder / (runs[-1]["key"] + ".jsonl"), host == "pi"))
                    result = select(runs)
                    edits = changed_lines(result["diff"])
                    counts.update(tasks=1, read_file=int(any(path in paths for path, _ in observations)),
                                  read_range=int(bool(observations & targets)), delivered=int(result["delivered"]),
                                  edited_file=int(any(path in paths for path, _ in edits)),
                                  edited_range=int(bool(edits & targets)))
    return totals


if __name__ == "__main__" and sys.argv[1:2] == ["--sealed"]:
    print(json.dumps(sealed_ranges(Path(sys.argv[2]))))
elif __name__ == "__main__":
    for folder in sys.argv[1:]:
        print(folder, measure(Path(folder)))
