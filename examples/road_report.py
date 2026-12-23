"""Cross-check the runtime evaluations and emit aggregate metrics only."""

import hashlib
import json
import sys
from collections import Counter
from pathlib import Path

from examples import score_bfcl, score_online
from examples.continuation_report import (
    checksum,
    complete,
    memory,
    read,
    repositories,
    require,
    response,
    verify_run,
)
from examples.runtime_longbench import audited_events, summarize
from examples.runtime_metrics import compare, read_events


def fingerprint(data):
    return hashlib.sha256(json.dumps(data, separators=(",", ":")).encode()).hexdigest()


def totals(rows):
    passed = sum(item["passed"] for item in rows)
    tokens = sum(item["tokens"] for item in rows)
    elapsed = sum(item["ms"] for item in rows)
    return dict(n=len(rows), passed=passed, tokens=tokens, ms=elapsed,
                tokens_per_success=round(tokens / passed, 2) if passed else None,
                ms_per_success=round(elapsed / passed, 2) if passed else None)


def experience(directory):
    results = read(directory / "results.json")
    samples = read(directory / "experience.json")
    protocol = read(directory / "protocol.json")
    require(fingerprint(protocol) == results["protocol"] and fingerprint(samples) == results["samples"]
            and results["policy"] == read(directory / "policy.json"), "Experience seal mismatch")
    complete(results["rows"], 24)
    complete(samples, 12)
    output = {}
    for split in ("development", "held"):
        rows = [row for row in results["rows"] if row["split"] == split]
        complete(rows, 12)
        require(sum(row["available"] for row in rows) == 6, "Unbalanced evidence")
        if split == "development":
            for sample, row in zip(samples, rows, strict=True):
                require(sample["id"] == row["id"] and sample["split"] == split and sample["reason"] == "failed"
                        and all(sample[key] == {name: row[key][name] for name in ("passed", "tokens")}
                                for key in ("direct", "recursive")), "Unexpected learning data")
        arms = ["direct", "recursive"] + (["learned"] if split == "held" else [])
        output[split] = {}
        for arm in arms:
            runs = [row[arm] for row in rows]
            output[split][arm] = dict(**totals(runs), unsupported=sum(item["unsupportedCode"] for item in runs),
                                      events=dict(Counter(event for run in runs for event in run["events"])),
                                      finishes=dict(Counter(run["finish"] for run in runs)))
        if split == "held":
            output["vs_recursive"] = compare([(row["learned"]["passed"], row["recursive"]["passed"]) for row in rows])
    return dict(**output, policy=results["policy"], samples=results["samples"], events=checksum(directory / "results.json"))


def host_times(directory, audit):
    path = directory / "events.jsonl"
    require(checksum(path) == audit["events"] and checksum(directory / "protocol.json") == audit["protocol"],
            "Host log changed")
    events = [json.loads(line) for line in path.read_bytes().splitlines()]
    require([row["index"] for row in events] == list(range(164)), "Missing session")
    return [item["ms"] for item in events]


def repairs(root):
    data = read(root / "road-feedback.json")
    complete(data["rows"], 164)
    output = {}
    for arm, keys in (("native", ("native", "nativeAudit")), ("feedback", ("feedback", "audit"))):
        name, key = keys
        times = host_times(root / ("road-" + name), data[key])
        output[arm] = totals([dict(row["results"][arm], ms=ms)
                              for row, ms in zip(data["rows"], times, strict=True)])
    for mode in ("single", "general"):
        trial = read(root / ("road-pi-" + mode + ".json"))
        complete(trial["rows"], 164)
        require([row["id"] for row in data["rows"]] == [row["id"] for row in trial["rows"]], "Mismatched items")
        for arm in ("native", "rereact"):
            name = "native" if arm == "native" else mode
            protocol = trial["protocols"][arm]
            require(protocol["protocol"]["arm"] == name and
                    protocol["protocol"]["input"] == data["protocol"]["input"], "Unexpected host mode")
            times = host_times(root / ("road-pi-" + name), protocol["audit"])
            output["pi_" + name] = totals([dict(row[arm], ms=ms)
                                           for row, ms in zip(trial["rows"], times, strict=True)])
        output["pi_" + mode]["comparison"] = trial["comparison"]
    return dict(scores=output, feedback=data["summary"], paired=data["comparisons"])


def function_calls(root, sources):
    wheel = root / "bfcl-board-scoring"
    tasks, check = score_bfcl.reference(wheel, root)
    groups, baseline = {}, {}
    for mode in ("single", "general"):
        directory = root / ("road-zero-domain" if mode == "general" else "road-no-recursion")
        protocol = read(directory / "protocol.json")
        require(protocol["sources"] == sources and protocol["options"] ==
                {"zeroDomain": True, "recursion": mode == "general"}, "Unexpected BFCL protocol")
        report = score_bfcl.evaluate(directory, tasks, check)
        require(report == read(directory / "summary.json"), "BFCL score changed")
        events, _ = read_events(directory)
        controls = {row["id"]: response(row) for row in events if row["model"] == "rereact-local"}
        if not baseline:
            baseline = controls
        require(controls == baseline and len(controls) == 440, "BFCL control drift")
        scores = {}
        for name, rows in report["trials"].items():
            scores[name] = {}
            for arm in ("rereact", "rereact-local"):
                scores[name][arm] = dict(**totals([dict(passed=row[arm], tokens=row[arm + "_tokens"],
                                                        ms=row[arm + "_ms"]) for row in rows]),
                                         strict=sum(row[arm + "_strict"] for row in rows),
                                         status=report["scores"][name]["status"][arm])
            scores[name]["public"] = report["scores"][name]["correct"]["public"]
            scores[name]["vs_control"] = report["scores"][name]["paired"]["rereact-local"]
        groups[mode] = dict(scores=scores, seal=read(directory / "seal.json"),
                            events=dict(Counter(row.get("reasoning", "none") for row in events
                                                if row["model"] == "rereact")))
    groups["prior_online"] = score_online.evaluate(wheel, root, root / "continuation-bfcl", "qwen3.6-flash")
    return groups


def build(root):
    held = read(root / "road-held.json")
    verify_run(root / "road-held/runs", held)
    excluded = set(held["frozen"]["exclude"])
    for directory in ("swe-generalize", "continuation-held", "gain-held"):
        require(all(task["instance_id"] in excluded for task in read(root / directory / "public.json")),
                "Prior instance missing from exclusions")
    require(not excluded.intersection(row["id"] for row in held["rows"]), "Holdout overlap")
    events = read(root / "road-held/runs/events.json")
    require(len(events) == 12 and all(event["requests"] and all(request["model"] == event["model"]
            for request in event["requests"]) for event in events), "Host model mismatch")
    sources = held["protocol"]["sources"]
    require(sources == read(root / "road-experience/protocol.json")["sources"], "Runtime drift")
    directory = root / "road-long"
    longbench = read(directory / "summary.json")
    audit, records = audited_events(directory, read(directory / "manifest.json"))
    complete(longbench["trials"], 180)
    require(len(records) == 540 and audit == longbench["audit"] and
            longbench["all"] == summarize(longbench["trials"], ("none", "ends", "rereact")), "LongBench mismatch")
    return dict(protocol=held["protocol"], held=repositories(held, True),
                longbench=dict(scores=longbench["all"], over_window=longbench["over_window"], audit=audit),
                bfcl=function_calls(root, sources), human_eval_fix=repairs(root),
                learning=experience(root / "road-experience"), recheck=experience(root / "road-recheck"),
                recheck_protocol=read(root / "road-recheck/protocol.json"),
                memory=[memory(root / name) for name in ("road-memory.csv", "road-extra-memory.csv")],
                reports={path.name: checksum(path) for path in root.glob("road-*.json")})


if __name__ == "__main__":
    print(json.dumps(build(Path(sys.argv[1])), indent=2, sort_keys=True))
