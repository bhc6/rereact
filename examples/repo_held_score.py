import json
import sys
from pathlib import Path

import duckdb
from repo_held import ARMS
from repo_score import progress
from swe_freeze import select
from swe_generalization import verify
from swe_holdout import ROOT, digest


def score(out, target):
    if not __debug__:
        raise RuntimeError("Audit requires assertions")
    runs = out / "runs"
    audit = json.loads((runs / "audit.json").read_bytes())
    for name in ("protocol", "events"):
        assert digest(runs / (name + ".json")) == audit[name]
    protocol = json.loads((runs / "protocol.json").read_bytes())
    manifest = json.loads((out / "freeze.json").read_bytes())
    assert protocol["manifest"] == digest(out / "freeze.json")
    assert protocol["input"] == manifest["input"] == digest(out / "public.json")
    assert protocol["sources"] == manifest["sources"]
    assert manifest["arms"] == ARMS
    tasks = select(manifest)
    assert tasks == json.loads((out / "public.json").read_bytes())
    events = json.loads((runs / "events.json").read_bytes())
    records = {entry["key"]: entry for entry in events}
    assert len(records) == len(events) == len(tasks) * len(ARMS)
    public = ROOT / "swe-agentless-lite-pin.json"
    assert digest(public) == "b38533bcb21bd9f6a750712e71ce92e6502fe08b25db36d40c16b889d66204af"
    resolved = set(json.loads(public.read_bytes())["resolved"])
    rows = []
    for index, task in enumerate(tasks):
        key = task["instance_id"]
        tests, reference, failures, regressions = duckdb.execute(
            "SELECT test_patch, patch, FAIL_TO_PASS, PASS_TO_PASS FROM 'results/swe-lite.parquet' WHERE instance_id=?",
            [key]).fetchone()
        failures, regressions = [json.loads(items) if isinstance(items, str) else items
                                 for items in (failures, regressions)]
        targets = {line[6:] for line in reference.splitlines() if line.startswith("+++ b/")}

        def check(patch, label, task=task, tests=tests, failures=failures, regressions=regressions, index=index):
            return verify(task, manifest["archives"], patch, tests.encode(), failures, regressions,
                          out / f"{index}-{label}.log")

        def passed(result, failures=failures, regressions=regressions):
            return (result.get("exit") == 0 and result.get("passed") == len(failures)
                    and result.get("regressionsPassed") == len(regressions))

        baseline = check(b"", "baseline")
        gold = check(reference.encode(), "reference")
        valid = (baseline.get("exit") == 1 and baseline.get("failed") == len(failures)
                 and baseline.get("regressionsPassed") == len(regressions) and passed(gold))
        row = dict(id=key, publicResolved=key in resolved, baseline=baseline, reference=gold,
                   controlsValid=valid, failures=len(failures), regressions=len(regressions))
        assert len({records[f"{index}-{arm}"]["goal"] for arm in ARMS}) == 1
        for arm in ARMS:
            name = f"{index}-{arm}"
            event = records[name]
            assert event["base"] == manifest["trees"][key] and event["id"] == key and event["arm"] == arm
            assert event["model"] == ("rereact-local" if arm.endswith("-native") else "rereact")
            assert 0 < len(event["requests"]) <= protocol["limit"]
            assert all(set(req["tools"]) == {"grep", "read", "edit"} or arm.startswith("pi-") and not req["tools"]
                       for req in event["requests"])
            transcript = runs / (name + ".jsonl")
            patch = runs / (name + ".patch")
            assert digest(patch) == event["patch"] and digest(transcript) == event["transcript"]
            diff = patch.read_bytes()
            result = check(diff, arm) if diff else baseline
            project = out / name / (task["repo"].split("/")[1] + "-" + task["base_commit"])
            row[arm] = {**progress(transcript, arm.startswith("pi-"), project, targets),
                        **{field: event[field] for field in ("reviews", "inferences", "patch", "transcript",
                                                            "status", "timeout", "ms")},
                        "test": result, "requests": len(event["requests"]), "bytes": len(diff),
                        "resolved": bool(valid and diff and passed(result) and not event["timeout"]
                                         and not event.get("exhausted") and event["status"] == 0)}
        rows.append(row)
        print(key, valid, row["publicResolved"], [row[arm]["resolved"] for arm in ARMS], flush=True)
    with target.open("x", encoding="utf8") as report:
        json.dump(dict(audit=audit, protocol=protocol, frozen=manifest, scorer=digest(Path(__file__)),
                       validator=digest(Path(__file__).with_name("swe_generalization.py")),
                       public="20241028_agentless-1.5_gpt4o", publicHash=digest(public), rows=rows), report, indent=2)
        report.write("\n")


if __name__ == "__main__":
    score(Path(sys.argv[1]), Path(sys.argv[2]))
