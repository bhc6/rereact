"""Read-only preflight for scaling_queue, with no access to evaluation labels."""
import argparse
import hashlib
import json
import re
from collections import Counter
from pathlib import Path

from examples.scaling_queue import groups, schedule, validate
from examples.scaling_score import read_arm
from examples.scaling_study import sha


def load(path):
    return json.loads(path.read_bytes())


def check(condition, message):
    if not condition:
        raise ValueError(message)


def read_failure(output):
    message = str(output).strip().removeprefix("Error: ")
    if message == "Outside trial scope":
        return "scope"
    if message == "File not found":
        return "missing"
    if re.fullmatch(r"invalid arguments: limit must be less than or equal to \d+", message):
        return "limit"
    if message.startswith("invalid arguments:"):
        return "arguments"
    if "EISDIR" in message:
        return "directory"
    return "other"


def stages(path, pi):
    calls, counts, observed = {}, Counter(), set()
    terminal = None
    for line in path.read_bytes().splitlines():
        try:
            item = json.loads(line)
        except ValueError:
            counts["invalid_records"] += 1
            continue
        kind = item["type"]
        if pi and kind == "message_end" and item["message"].get("role") == "assistant":
            terminal = item["message"].get("stopReason")
        elif not pi and kind == "final":
            reason = item.get("reason")
            terminal = reason.get("kind") if isinstance(reason, dict) else None
        if kind == ("tool_execution_start" if pi else "tool_call"):
            action = item["toolName" if pi else "tool"]
            calls[item["toolCallId" if pi else "callId"]] = action
            counts["attempted_" + action] += 1
        if kind != ("tool_execution_end" if pi else "tool_result"):
            continue
        action = calls.get(item["toolCallId" if pi else "callId"])
        if not action:
            counts["orphan_results"] += 1
            continue
        success = item.get("isError") is False if pi else item.get("status") == "completed"
        output = item["result"]
        if pi:
            output = "\n".join(part.get("text", "") for part in output.get("content", []))
        if not success:
            counts["failed_" + action] += 1
            if action == "read":
                counts["read_failure_" + read_failure(output)] += 1
        elif action == "edit":
            counts["applied_edits"] += 1
        elif isinstance(output, str) and output.strip() and not output.strip().lower().startswith(
                ("no matches", "no results", "no files", "error:", "file not found")):
            observed.add(output.strip())
    counts["distinct_observations"] = len(observed)
    if terminal == ("length" if pi else "max-tokens"):
        counts["output_truncated"] += 1
    elif pi and terminal == "error":
        counts["assistant_error"] += 1
    return counts


def measure(row, path):
    cap = row["cap"]
    counts = stages(path, row["arm"].startswith("pi-"))
    counts.update(runs=1, tokens=row["tokens"], ms=row["ms"], tools=row["actions"],
                  delivered=int(row["delivered"]), changed=int(bool(row["changed"])),
                  proposals=sum(len(review.get("attempts", [])) for review in row["reviews"]
                                if review.get("kind") == "edit-review"))
    for field, limit in [("actions", "tools"), ("tokens", "tokens"), ("ms", "ms")]:
        check(type(row[field]) is int and row[field] >= 0, "Invalid usage")
        counts["over_" + limit] += int(row[field] > cap[limit])
        counts["excess_" + limit] += max(0, row[field] - cap[limit])
    reason = row.get("exhausted") or (
        "timeout" if row["timeout"] or counts["over_ms"] else
        "output_limit" if counts["output_truncated"] else
        "assistant_error" if counts["assistant_error"] else
        "host_error" if row["status"] != 0 else
        "over_budget" if counts["over_tools"] or counts["over_tokens"] else
        "delivered" if row["delivered"] else "no_patch")
    counts["stop_" + reason] += 1
    return counts


def batch(folder, manifest, task, multiple, attempt, experience):
    audit = load(folder / "audit.json")
    for name in ("events", "protocol"):
        check(sha(folder / (name + ".json")) == audit[name], "Audit mismatch")
    protocol, freeze = load(folder / "protocol.json"), load(folder / "freeze.json")
    check(protocol["manifest"] == sha(folder / "freeze.json"), "Manifest mismatch")
    files = manifest["files"]
    if "examples/repo_hosts.mjs" in files:
        check(protocol.get("launcher") == files["examples/repo_hosts.mjs"], "Launcher mismatch")
    expected = {Path(key).name: value for key, value in files.items() if key.startswith("native/") and key.endswith(".mjs")}
    check(protocol["sources"] == freeze["sources"] == expected, "Runtime mismatch")
    for key, filename in [("host", "examples/repo_trials.mjs"), ("guard", "examples/repo_guard.mjs"),
                          ("piGuard", "examples/repo_pi_guard.mjs"), ("weights", "results/local-llm/Qwen3-0.6B-Q8_0.gguf")]:
        check(protocol[key] == files[filename], "Runner mismatch")
    caps = groups(manifest, multiple, attempt)
    check(freeze["study"] == dict(caps=caps, seed=400 + attempt * 41, experience=experience, reset=True)
          and protocol["temperature"] == 0.2, "Study mismatch")
    check(list(caps) == freeze["arms"] == [row["arm"] for row in load(folder / "events.json")], "Missing arm")
    public = json.dumps([task], ensure_ascii=False, indent=2) + "\n"
    hashes = {hashlib.sha256(public.replace("\n", ending).encode()).hexdigest() for ending in ["\n", "\r\n"]}
    check(protocol["input"] == freeze["input"] and freeze["input"] in hashes, "Different task")
    identifier = task["instance_id"]
    fingerprint = [protocol[name] for name in ("node", "pi", "dsh", "locks")]
    results, goals = {}, set()
    for arm, cap in caps.items():
        row = read_arm(folder, arm)
        model = "rereact-local" if arm.endswith(("-native", "-repeat")) else "rereact"
        check(row["cap"] == cap and row["id"] == identifier and row["key"] == "0-" + arm and
              row["base"] == freeze["trees"][identifier] and row["model"] == model and
              len(row["requests"]) <= cap["requests"], "Invalid pairing")
        goals.add(row["goal"])
        results[arm] = measure(row, folder / (row["key"] + ".jsonl"))
        observed = sum(value for key, value in results[arm].items() if key.startswith("attempted_"))
        check(observed <= row["actions"] <= cap["tools"], "Uncharged tool call")
        results[arm]["charged_without_start"] = row["actions"] - observed
    check(len(goals) == 1, "Different goals")
    return fingerprint, (freeze["archives"][identifier], freeze["trees"][identifier], goals.pop()), results


def audit(out, registration):
    check(sha(out / "registration.json") == registration, "Registration mismatch")
    manifest = validate(out)
    tasks = load(out / "public.json")
    check([task["instance_id"] for task in tasks] == manifest["ids"] and
          len(set(manifest["ids"])) == len(tasks) and not set(manifest["ids"]).intersection(manifest["excluded"]),
          "Invalid split")
    experience = load(Path(manifest["experience"]))
    totals, by_group = Counter(), {}
    baseline = None
    expected = len(list(schedule(manifest)))
    for task in tasks:
        reference, finished = None, 0
        for multiple, attempt in schedule(manifest):
                folder = out / task["instance_id"] / f"{multiple}-{attempt}"
                if not folder.exists():
                    continue
                fingerprint, identity, rows = batch(folder, manifest, task, multiple, attempt, experience)
                baseline = baseline or fingerprint
                reference = reference or identity
                check(baseline == fingerprint and identity == reference, "Host or checkout drift")
                for arm, counts in rows.items():
                    totals.update(counts)
                    by_group.setdefault(f"{arm}-{multiple}", Counter()).update(counts)
                finished += 1
        totals["complete_tasks"] += int(finished == expected)
        totals["batches"] += finished
    return dict(registration=registration, expected_batches=expected * len(tasks), totals=totals,
                groups=by_group, generation_seal=(out / "seal.json").exists())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument("registration")
    parser.add_argument("--groups", action="store_true")
    args = parser.parse_args()
    report = audit(args.out, args.registration)
    if not args.groups:
        report.pop("groups")
    print(json.dumps(report, indent=2))
