"""Compare paired execution checks and sealed host runs without exporting private transcripts."""

import json
import sys
from pathlib import Path

from examples.continuation_report import (
    checksum,
    diagnostic,
    memory,
    read,
    repositories,
    require,
    verify_run,
)
from examples.runtime_metrics import compare


def checks(data):
    total = repeated = affected = 0
    for row in data["rows"]:
        checked = [attempt for event in row["rereact"]["reviews"] for attempt in event.get("attempts", [])
                   if "execution" in attempt]
        duplicates = len(checked) - len({attempt["candidate"] for attempt in checked})
        total += len(checked)
        repeated += duplicates
        affected += duplicates > 0
    return dict(executions=total, repeated_edits=repeated, rows_with_repeats=affected)


def compare_diagnostics(before, after):
    require(before["seal"] == after["seal"] and before["protocol"]["script"] == after["protocol"]["script"]
            and before["protocol"]["model"] == after["protocol"]["model"], "Diagnostic protocol mismatch")
    pairs = []
    for previous, current in zip(before["rows"], after["rows"], strict=True):
        require(all(previous[key] == current[key] for key in ("name", "source", "goal", "tests")),
                "Diagnostic pairing mismatch")
        pairs.append((current["rereact"]["passed"], previous["rereact"]["passed"]))
    return dict(before=diagnostic(before), after=diagnostic(after), vs_previous=compare(pairs),
                checks_before=checks(before), checks_after=checks(after))


def build(root):
    inputs = {name: root / (name + ".json") for name in
              ("continuation-post", "gain-diagnostic", "gain-flask", "gain-held", "gain-final")}
    current = read(inputs["gain-diagnostic"])
    final = read(inputs["gain-final"])
    protocol = current["protocol"]
    result = dict(diagnostic=compare_diagnostics(read(inputs["continuation-post"]), current),
                  final=compare_diagnostics(read(inputs["continuation-post"]), final),
                  final_protocol=final["protocol"],
                  inputs={name: checksum(path) for name, path in inputs.items()},
                  protocol=protocol, memory=memory(root / "gain-memory.csv"))
    isolated = read(root / "gain-isolated.json")
    verify_run(root / "gain-held/runs", isolated)
    result["isolated_controls"] = {row["id"]: {key: row[key] for key in
                                   ("baseline", "reference", "controlsValid")} for row in isolated["rows"]}
    result["inputs"]["gain-isolated"] = checksum(root / "gain-isolated.json")
    for dataset in ("flask", "held"):
        directory = root / ("gain-" + dataset)
        report = read(inputs["gain-" + dataset])
        verify_run(directory / "runs", report)
        config = report["protocol"]
        require(config["general"] and config["ablate"] and config["weights"] == protocol["model"]
                and config["sources"] == protocol["sources"] and checksum(directory / "public.json") == config["input"],
                "Host trial configuration mismatch")
        if dataset == "held":
            previous = set()
            for run in ("swe-generalize", "continuation-held"):
                previous.update(task["instance_id"] for task in read(root / run / "public.json"))
            require(previous.issubset(report["frozen"]["exclude"]) and
                    not previous.intersection(row["id"] for row in report["rows"]), "Overlapping holdout")
            result["controls"] = {row["id"]: {key: row[key] for key in
                                  ("baseline", "reference", "failures", "regressions")} for row in report["rows"]}
        result[dataset] = repositories(report, dataset == "held")
        result[dataset]["protocol"] = {key: value for key, value in config.items() if key != "sources"}
    return result


if __name__ == "__main__":
    print(json.dumps(build(Path(sys.argv[1])), indent=2, sort_keys=True))
