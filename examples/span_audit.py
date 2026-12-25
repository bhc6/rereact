"""Recompute task-level reach and a fixed delivery policy from sealed candidates."""
import argparse
import json
from collections import Counter
from pathlib import Path

from examples.reach_score import classify, summarize, unified
from examples.reach_study import digest
from examples.span_edit import check, read


def delivery(samples, verdicts, valid, arm):
    selected = {}
    for row in sorted(samples, key=lambda row: row["sample"]):
        if row["arm"] == arm and row["id"] in valid and row["status"] == "graded":
            key = row["id"] + "/" + row["tree"]
            selected.setdefault(row["id"], verdicts[key])
    return dict(correct=[key for key, value in selected.items() if value is True],
                incorrect=[key for key, value in selected.items() if value is False],
                unknown=[key for key, value in selected.items() if value is None],
                abstain=sorted(set(valid) - selected.keys()))


def audit(folder):
    registration = read(folder, "registration.json")
    result = read(folder, "score.json")
    seal = read(folder, "seal.json")
    check(folder / "seal.json", result["seal"])
    check(folder / "registration.json", seal["registration"])
    check(folder / "samples.jsonl", seal["samples"])
    check(folder / "tasks.json", registration["input"])
    for path, value in registration["files"].items():
        check(Path(path), value)
    tasks = {row["id"]: row for row in read(folder, "tasks.json")}
    samples = list(map(json.loads, (folder / "samples.jsonl").read_bytes().splitlines()))
    expected = {(task, arm, n) for task in tasks for arm in registration["arms"]
                for n in range(registration["samples"])}
    if len(samples) != len(expected) or {(r["id"], r["arm"], r["sample"]) for r in samples} != expected:
        raise ValueError("Missing or duplicated sample")
    unique = classify(samples, tasks)
    valid = set(result["valid"])
    if valid & result["rejected"].keys() or valid | result["rejected"].keys() != tasks.keys():
        raise ValueError("Invalid controls partition")
    cache = folder / "grading"
    for task in valid:
        for label, target in (("gold", True), ("base", False)):
            if read(cache, f"{task}.{label}.json")["resolved"] is not target:
                raise ValueError(f"Invalid control {task}/{label}")
    verdicts = {}
    for (identifier, tree), code in unique.items():
        if identifier in valid:
            task = tasks[identifier]
            item = read(cache, f"{identifier}.{tree[:16]}.json")
            patch = unified(task["path"], task["source"], code)
            if digest(patch.encode()) != item["patch"]:
                raise ValueError(f"Different patch for {identifier}/{tree}")
            verdicts[identifier + "/" + tree] = item["resolved"]
    if verdicts != result["verdicts"] or summarize(samples, verdicts, valid) != result["arms"]:
        raise ValueError("Summary mismatch")
    print(len(samples), "samples", len(valid), "valid", result["rejected"], Counter(verdicts.values()))
    for arm, summary in result["arms"].items():
        print(arm, summary)
        print(delivery(samples, verdicts, valid, arm))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    audit(parser.parse_args().folder)
