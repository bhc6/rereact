"""Grade sealed checkouts. Never feed official tests or results to generation."""
import argparse
import json
import os
import shutil
import subprocess
import sys
from collections import Counter
from pathlib import Path

from examples.scaling_queue import validate
from examples.scaling_study import ROOT, sha, summarize, write


def select(runs):
    votes = Counter(item["patch"] for item in runs if item["delivered"])
    winner = votes.most_common(1)[0][0] if votes else None
    choice = next((item for item in runs if item["patch"] == winner and item["delivered"]), runs[0])
    return dict(choice, tokens=sum(item["tokens"] for item in runs), ms=sum(item["ms"] for item in runs),
                tools=sum(item["actions"] for item in runs))


def trial_paths(root, manifest, host, arm, multiplier):
    if arm == "repeat" and manifest.get("version") == 2:
        yield root / "1-0", host + "-native"
        for attempt in range(1, multiplier):
            yield root / f"{max(manifest['multipliers'])}-{attempt}", host + "-repeat"
    else:
        for attempt in range(multiplier if arm == "repeat" else 1):
            yield root / f"{multiplier}-{attempt}", host + "-" + arm


def read_arm(directory, arm):
    row = json.loads((directory / f"0-{arm}.json").read_bytes())
    events = json.loads((directory / "events.json").read_bytes())
    if row not in events or sha(directory / (row["key"] + ".jsonl")) != row["transcript"]:
        raise ValueError("Mismatched transcript")
    patch = directory / f"0-{arm}.patch"
    if sha(patch) != row["patch"] or row["arm"] != arm:
        raise ValueError("Mismatched patch")
    cap = row["cap"]
    within = row["ms"] <= cap["ms"] and row["tokens"] <= cap["tokens"] and row["actions"] <= cap["tools"]
    delivered = within and not row.get("exhausted") and not row["timeout"] and row["status"] == 0 and bool(row["changed"])
    return dict(row, delivered=delivered, diff=patch.read_text(encoding="utf8") if delivered else "")


def official(directory, identifier, name, diff):
    directory.mkdir(exist_ok=True, parents=True)
    run = "rr-" + name + "-" + identifier
    report = directory / f"rereact.{run}.json"
    predictions = directory / "predictions.json"
    if diff == "gold":
        report = directory / f"gold.{run}.json"
        source = "gold"
    else:
        source = str(predictions.resolve())
        value = [{"instance_id": identifier, "model_name_or_path": "rereact", "model_patch": diff}]
        if predictions.exists():
            if value != json.loads(predictions.read_bytes()):
                raise ValueError("Predictions changed")
        else:
            write(predictions, value)
    if not report.exists():
        subprocess.run([sys.executable, str(Path("examples/scaling_official.py").resolve()),
                        "-d", str((ROOT / "swe-lite.parquet").resolve()), "-i", identifier, "-p", source,
                        "--max_workers", "1", "--run_id", run], cwd=directory, check=True,
                       env={**os.environ, "PYTHONUTF8": "1"})
    data = json.loads(report.read_bytes())
    if data["completed_instances"] != 1 or data["infra_failure_instances"] or data["error_instances"]:
        raise RuntimeError(f"Invalid official run {run}")
    return identifier in data["resolved_ids"]


def main(out):
    manifest = validate(out)
    seal = json.loads((out / "seal.json").read_bytes())
    files = {path.relative_to(out).as_posix() for path in out.rglob("*") if path.is_file()
             and path != out / "seal.json" and not path.is_relative_to(out / "grading")}
    if files != set(seal) or sha(ROOT / "swe-lite.parquet") != manifest["dataset"] or any(
            sha(out / file) != digest for file, digest in seal.items()):
        raise ValueError("Seal mismatch")
    import pyarrow.parquet as pq
    images = {row["instance_id"]: row["image"] for row in pq.read_table(
        ROOT / "swe-lite.parquet", columns=["instance_id", "image"]).to_pylist()}
    records, rejected = [], []
    for identifier in manifest["ids"]:
        folder = out / "grading" / identifier
        image = images[identifier]
        present = subprocess.run(["docker", "image", "inspect", image], capture_output=True).returncode == 0
        if shutil.disk_usage(out).free < 6 * 1024**3:
            raise OSError("Insufficient space for official images")
        try:
            if not official(folder / "gold", identifier, "gold", "gold") or official(
                    folder / "base", identifier, "base",
                    "diff --git a/rr_marker b/rr_marker\nnew file mode 100644\n--- /dev/null\n+++ b/rr_marker\n@@ -0,0 +1 @@\n+baseline\n"):
                rejected.append(identifier)
                continue
            cache = {}
            record = {"id": identifier}
            for multiplier in manifest["multipliers"]:
                for host in manifest["hosts"]:
                    for arm in manifest["arms"]:
                        key = f"{host}-{arm}"
                        trials = [read_arm(folder, name) for folder, name in
                                  trial_paths(out / identifier, manifest, host, arm, multiplier)]
                        result = select(trials)
                        diff = result.pop("diff")
                        if diff and result["patch"] not in cache:
                            cache[result["patch"]] = official(folder / result["patch"][:16], identifier,
                                                               result["patch"][:16], diff)
                        result["passed"] = bool(diff and cache[result["patch"]])
                        record[f"{key}-{multiplier}"] = result
            records.append(record)
        finally:
            if not present:
                subprocess.run(["docker", "image", "rm", image], capture_output=True)
        if len(records) == manifest["target"]:
            break
    if len(records) < manifest["target"]:
        raise ValueError(f"Only {len(records)} valid pairs")
    groups = {}
    for host in manifest["hosts"]:
        for multiplier in manifest["multipliers"]:
            rows = [{"id": row["id"], **{arm: row[f"{host}-{arm}-{multiplier}"]
                    for arm in manifest["arms"]}} for row in records]
            groups[f"{host}-{multiplier}"] = summarize(rows, manifest["arms"])
    write(out / "summary.json", dict(seal=sha(out / "seal.json"), rejected=rejected,
                                    ids=[row["id"] for row in records], groups=groups))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    main(parser.parse_args().out)
