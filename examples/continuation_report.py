"""Build an aggregate-only report from the continuation experiment artifacts."""

import csv
import hashlib
import json
import sys
from collections import Counter
from pathlib import Path

from examples import score_bfcl, score_online
from examples.runtime_longbench import audited_events, summarize
from examples.runtime_metrics import compare, read_events, unique_fields


def read(path):
    return json.loads(path.read_bytes(), object_pairs_hook=unique_fields)


def checksum(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def complete(rows, count, key="id"):
    require(len(rows) == len({item[key] for item in rows}) == count, "Incomplete or duplicate trials")


def paired(rows, arm, control, field):
    return compare([(item[arm][field], item[control][field]) for item in rows])


def verify_run(directory, report):
    audit = read(directory / "audit.json")
    require(report["audit"] == audit and report["protocol"] == read(directory / "protocol.json")
            and all(checksum(directory / (name + ".json")) == audit[name] for name in ("protocol", "events")),
            "Changed repository log")


def response(event):
    return event["status"], event.get("content"), event["calls"]


def bfcl(root, sources, weights):
    wheel = root / "bfcl-board-scoring"
    tasks, checker = score_bfcl.reference(wheel, root)
    baseline = {}
    groups = {}
    for mode in ("bfcl", "zero-domain", "no-recursion"):
        directory = root / ("continuation-" + mode)
        sealed = mode != "bfcl"
        if sealed:
            protocol = read(directory / "protocol.json")
            require(protocol["sources"] == sources and protocol["weights"] == weights
                    and protocol["blind"] == score_bfcl.BLIND
                    and protocol["options"] == {"zeroDomain": True, "recursion": mode == "zero-domain"},
                    "Unexpected BFCL protocol")
        report = score_bfcl.evaluate(directory, tasks, checker)
        require(report == read(directory / "summary.json"), "BFCL rescore mismatch")
        events, _ = read_events(directory)
        control = {item["id"]: response(item) for item in events if item["model"] == "rereact-local"}
        enhanced = [item for item in events if item["model"] == "rereact"]
        if not baseline:
            baseline = control
        require(control.keys() == baseline.keys() and len(control) == len(enhanced) == 440, "Missing pairs")
        groups[mode] = dict(
            audit=report["audit"], scores=report["scores"],
            seal=read(directory / "seal.json") if sealed else None,
            changed_controls=sum(value != baseline[key] for key, value in control.items()),
            changed_responses=sum(response(item) != control[item["id"]] for item in enhanced),
            final_events=dict(Counter(item.get("reasoning", "none") for item in enhanced)) if sealed else None,
        )
    directory = root / "continuation-bfcl"
    online = score_online.evaluate(wheel, root, directory, "qwen3.6-flash")
    require(online == read(directory / "qwen3.6-flash.summary.json"), "Online rescore mismatch")
    return {**groups, "online": online}


def repositories(data, held):
    rows = data["rows"]
    complete(rows, 2 if held else 4)
    valid = [row for row in rows if row["controlsValid"]] if held else rows
    if not held:
        require(all(row["reference"]["exit"] == 0 and row["baseline"]["exit"] != 0 for row in valid),
                "Invalid repository controls")
    summary = {}
    for host in ("dsh", "pi"):
        for variant in ("native", "single", "rr"):
            arm = host + "-" + variant
            results = [row[arm] for row in valid]
            summary[arm] = {key: sum(item[key] for item in results) for key in
                            ("resolved", "readReferenceFile", "finished", "tokens", "ms", "inferences", "timeout")}
            summary[arm]["patches"] = sum(item["bytes"] > 0 for item in results)
        for baseline in ("native", "single"):
            summary[host + "-rr"]["vs_" + baseline] = paired(valid, host + "-rr", host + "-" + baseline, "resolved")
    return dict(audit=data["audit"], valid=[item["id"] for item in valid], summary=summary,
                invalid=[item["id"] for item in rows if item not in valid], public=data["public"],
                public_matched=[row["id"] for row in rows if row["publicResolved"]] if held else None,
                details=None if held else data["summary"])


def diagnostic(data):
    rows = data["rows"]
    complete(rows, 12, "name")
    report = {}
    for arm in ("rereact-local", "single", "rereact"):
        summary = {key: sum(row[arm][key] for row in rows) for key in ("passed", "ms", "tokens")}
        summary["events"] = dict(Counter(event["kind"] for row in rows for event in row[arm]["reviews"]))
        report[arm] = summary
    report["vs_single"] = paired(rows, "rereact", "single", "passed")
    report["vs_direct"] = paired(rows, "rereact", "rereact-local", "passed")
    return report


def memory(path):
    with path.open(encoding="utf-8-sig") as stream:
        used = [int(row[1]) for row in csv.reader(stream)]
    return dict(samples=len(used), peak_mib=max(used), last_mib=used[-1], sha256=checksum(path))


def build(root):
    inputs = {name: root / ("continuation-" + name + ".json")
              for name in ("held", "final", "ablation", "feedback", "post")}
    final, held, ablation, feedback = (read(inputs[key]) for key in ("final", "held", "ablation", "feedback"))
    post = read(inputs["post"])
    verify_run(root / "continuation-final/runs", final)
    verify_run(root / "continuation-held/runs", held)
    require(ablation["seal"] == post["seal"] and ablation["protocol"]["model"] == post["protocol"]["model"]
            and ablation["protocol"]["script"] == post["protocol"]["script"], "Diagnostic inputs changed")
    sources = final["protocol"]["sources"]
    weights = final["protocol"]["weights"]
    require(ablation["protocol"]["sources"] == sources and ablation["protocol"]["model"] == weights
            and held["protocol"]["weights"] == feedback["protocol"]["weights"] == weights,
            "Inconsistent local engines")
    complete(feedback["rows"], 164)
    for group in feedback["summary"]:
        for field in ("calls", "tokens", "passed"):
            require(group[field] == sum(row["results"][group["arm"]][field] for row in feedback["rows"]),
                    "Repair score mismatch")
    directory = root / "continuation-long"
    longbench = read(directory / "summary.json")
    complete(longbench["trials"], 180)
    audit, records = audited_events(directory, read(directory / "manifest.json"))
    require(audit == longbench["audit"] and len(records) == 540
            and longbench["all"] == summarize(longbench["trials"], ("none", "ends", "rereact")),
            "Invalid LongBench run")
    return dict(
        weights=weights, sources=sources, inputs={key: checksum(path) for key, path in inputs.items()},
        longbench={key: longbench[key] for key in ("all", "over_window", "recursive", "audit", "manifest")},
        bfcl=bfcl(root, sources, weights), diagnostic=diagnostic(ablation),
        post_feedback_fix=dict(diagnostic=diagnostic(post), sources=post["protocol"]["sources"]),
        flask=repositories(final, False), earlier_holdout=repositories(held, True),
        feedback={key: feedback[key] for key in ("summary", "comparisons", "audit", "nativeAudit")},
        memory=[memory(root / ("continuation-" + prefix + "memory.csv")) for prefix in ("", "repeat-")],
    )


if __name__ == "__main__":
    print(json.dumps(build(Path(sys.argv[1])), indent=2, sort_keys=True))
