import json
import re
import sys
from pathlib import Path

from swe_flask import dataset, digest, prepare, public_results, validate

ARMS = ("dsh-native", "dsh-rr", "pi-native", "pi-rr")
ABLATION = (*ARMS, "dsh-single", "pi-single")


def progress(path, pi, project, targets):
    stream = [json.loads(line) for line in path.read_bytes().splitlines()]
    if pi:
        inputs = {event["toolCallId"]: event["args"] for event in stream if event["type"] == "tool_execution_start"}
        reads = [inputs[event["toolCallId"]].get("path") for event in stream if event["type"] == "tool_execution_end"
                 and event["toolName"] == "read" and event.get("isError") is False]
        calls = [event["toolName"] for event in stream if event["type"] == "tool_execution_start"]
        successes = [event["toolName"] for event in stream if event["type"] == "tool_execution_end"
                     and event.get("isError") is False]
        searches = ["\n".join(part.get("text", "") for part in event["result"]["content"])
                    for event in stream if event["type"] == "tool_execution_end" and
                    event["toolName"] == "grep" and event.get("isError") is False]
        messages = [event["message"] for event in stream if event["type"] == "message_end"
                    and event["message"]["role"] == "assistant"]
        tokens = sum(message.get("usage", {}).get("totalTokens", 0) for message in messages)
        finished = bool(messages and messages[-1].get("stopReason") == "stop")
    else:
        by_id = {event["callId"]: event["tool"] for event in stream if event["type"] == "tool_call"}
        inputs = {event["callId"]: event["input"] for event in stream if event["type"] == "tool_call"}
        reads = [inputs[event["callId"]].get("file_path") for event in stream if event["type"] == "tool_result"
                 and by_id[event["callId"]] == "read" and event["status"] == "completed"]
        calls = list(by_id.values())
        successes = [by_id[event["callId"]] for event in stream
                     if event["type"] == "tool_result" and event["status"] == "completed"]
        searches = [event["result"] for event in stream if event["type"] == "tool_result" and
                    by_id[event["callId"]] == "grep" and event["status"] == "completed"]
        tokens = sum(event["usage"]["totalTokens"] for event in stream if event.get("phase") == "step_end")
        finished = any(event["type"] == "final" and event["reason"]["kind"] == "completed" for event in stream)
    assert set(calls) <= {"read", "grep", "edit"}
    paths = sorted({(project / name).resolve().relative_to(project.resolve()).as_posix() for name in reads})
    hit = re.compile(r"^[^:\r\n]+:[1-9]\d*: " if pi else r"^Line [1-9]\d*: ", re.MULTILINE)
    return {"attempts": calls, "completed": successes, "tokens": tokens, "finished": finished,
            "searchHit": any(hit.search(output) for output in searches),
            "readPaths": paths, "readReferenceFile": bool(targets.intersection(paths)),
            "proposedEdit": "edit" in calls}


def score(root, target):
    if not __debug__:
        raise RuntimeError("Scoring requires assertions")
    runs = root / "runs"
    audit = json.loads((runs / "audit.json").read_bytes())
    for name in ("protocol", "events"):
        assert digest(runs / (name + ".json")) == audit[name]
    protocol = json.loads((runs / "protocol.json").read_bytes())
    assert digest(root / "public.json") == protocol["input"]
    events = json.loads((runs / "events.json").read_bytes())
    records = {entry["key"]: entry for entry in events}
    arms = ABLATION if protocol.get("ablate") else ARMS
    assert len(records) == len(events) == len(arms) * 4
    logs = root / "validation"
    logs.mkdir(exist_ok=True)
    rows = []
    for index, item in enumerate(dataset()):
        group = [records[f"{index}-{arm}"] for arm in arms]
        assert len({(event["goal"], event["base"]) for event in group}) == 1
        baseline = validate(index, item, b"", logs, f"{index}-base")
        reference = validate(index, item, item["patch"].encode(), logs, f"{index}-reference")
        assert baseline["exit"] == 1 and baseline["failToPass"] == 0
        assert reference["exit"] == 0 and reference["failToPass"] == len(item["FAIL_TO_PASS"]) > 0
        assert baseline["passToPass"] == reference["passToPass"] == len(item["PASS_TO_PASS"])
        row = {"id": item["instance_id"], "baseline": baseline, "reference": reference}
        for arm, event in zip(arms, group, strict=True):
            assert event["id"] == row["id"] and event["arm"] == arm
            assert event["model"] == ("rereact-local" if arm.endswith("-native") else "rereact")
            assert 0 < len(event["requests"]) <= protocol["limit"]
            tools = {"read", "grep", "edit"}
            assert set(event["requests"][0]["tools"]) == tools
            assert all(set(req["tools"]) == tools or arm.startswith("pi-") and not req["tools"]
                       for req in event["requests"])
            patch = runs / (event["key"] + ".patch")
            transcript = runs / (event["key"] + ".jsonl")
            assert digest(patch) == event["patch"] and digest(transcript) == event["transcript"]
            diff = patch.read_bytes()
            result = validate(index, item, diff, logs, event["key"]) if diff else baseline
            passed = bool(diff and not event["timeout"] and event["status"] == 0 and not event.get("exhausted")
                          and result.get("exit") == 0 and all(
                result[field] == reference[field] for field in ("failToPass", "passToPass")))
            targets = {line[6:] for line in item["patch"].splitlines() if line.startswith("+++ b/")}
            project = root / event["key"] / ("flask-" + item["base_commit"])
            reviews = [review for review in event["reviews"] if review.get("kind") == "edit-review"]
            row[arm] = {**progress(transcript, arm.startswith("pi-"), project, targets),
                        "reviewedEdits": len(reviews),
                        "approvedEdits": sum(review["accepted"] for review in reviews),
                        "revisedEdits": sum(len(review["attempts"]) > 1 for review in reviews),
                        "reviewOutcomes": [[attempt.get("reason", "accepted") for attempt in review["attempts"]]
                                           for review in reviews],
                        "selections": sum(review.get("kind") == "reference" for review in event["reviews"]),
                        "merges": sum(len(review.get("nodes", [])) for review in event["reviews"]
                                      if review.get("kind") == "reasoning"),
                        "resolved": passed, "test": result, "bytes": len(diff), "requests": len(event["requests"]),
                        "exhausted": event.get("exhausted", False),
                        **{key: event[key] for key in ("status", "timeout", "inferences", "ms", "patch", "transcript")}}
        rows.append(row)
        print(row["id"], [row[arm]["resolved"] for arm in arms], flush=True)
    summary = {}
    for arm in arms:
        entries = [row[arm] for row in rows]
        summary[arm] = {key: sum(bool(entry[key]) if key == "exhausted" else entry[key] for entry in entries)
                        for key in ("resolved", "finished", "inferences", "tokens", "ms", "exhausted", "timeout",
                                    "readReferenceFile", "proposedEdit", "searchHit", "selections", "merges",
                                    "reviewedEdits", "approvedEdits", "revisedEdits")}
        summary[arm]["patches"] = sum(bool(entry["bytes"]) for entry in entries)
        for tool in ("grep", "read", "edit"):
            summary[arm][tool] = sum(tool in entry["completed"] for entry in entries)
    with target.open("x", encoding="utf8") as output:
        json.dump({"protocol": protocol, "audit": audit, "scorer": digest(Path(__file__)),
                   "validator": digest(Path(__file__).with_name("swe_flask.py")),
                   "public": public_results(), "summary": summary, "rows": rows}, output, indent=2)
        output.write("\n")
    print(summary)


if __name__ == "__main__":
    if sys.argv[1] == "prepare":
        prepare(Path(sys.argv[2]), ABLATION if "--ablate" in sys.argv else ARMS)
    elif sys.argv[1] == "score":
        score(Path(sys.argv[2]), Path(sys.argv[3]))
