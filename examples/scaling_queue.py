"""Run each holdout task in fresh isolated checkouts and seal before loading labels."""
import argparse
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from examples.scaling_study import ROOT, sha, write


def validate(out):
    manifest = json.loads((out / "registration.json").read_bytes())
    if (sha(out / "public.json") != manifest["input"] or
            any(sha(Path(path)) != digest for path, digest in manifest["files"].items())):
        raise ValueError("Registered inputs changed")
    return manifest


def groups(manifest, multiplier, attempt):
    result = {}
    for host in manifest["hosts"]:
        for arm in manifest["arms"]:
            if manifest.get("version") == 2 and arm == "repeat" and not attempt:
                continue
            if attempt and arm != "repeat":
                continue
            factor = 1 if arm == "repeat" else multiplier
            cap = {key: value * factor for key, value in manifest["ceilings"][host].items()}
            result[host + "-" + arm] = dict(**cap, requests=cap["tools"] + 1)
    return result


def schedule(manifest):
    for multiple in manifest["multipliers"]:
        for attempt in range(multiple):
            if manifest.get("version") != 2 or not attempt or multiple == max(manifest["multipliers"]):
                yield multiple, attempt


def generate(out, task, manifest, multiplier, attempt, work):
    import sys
    sys.path.insert(0, str(Path("examples").resolve()))
    from swe_holdout import checkout
    identifier = task["instance_id"]
    destination = out / identifier / f"{multiplier}-{attempt}"
    if (destination / "audit.json").exists():
        audit = json.loads((destination / "audit.json").read_bytes())
        if sha(destination / "events.json") != audit["events"] or sha(destination / "protocol.json") != audit["protocol"]:
            raise ValueError("Corrupt prior trial")
        return
    caps = groups(manifest, multiplier, attempt)
    archive = ROOT / (task["base_commit"] + ".zip")
    if not archive.exists():
        url = f"https://codeload.github.com/{task['repo']}/zip/{task['base_commit']}"
        subprocess.run(["curl.exe", "-fsSL", "--retry", "3", "--retry-all-errors", "--max-time", "120",
                        "--remove-on-error", url, "-o", str(archive)], check=True)
    archives = {identifier: sha(archive)}
    with tempfile.TemporaryDirectory(prefix="batch-", dir=work) as directory:
        trial = Path(directory)
        write(trial / "public.json", [task])
        workspace = work / "workspace"
        workspace.mkdir(exist_ok=True)
        project = workspace / (task["repo"].split("/")[1] + "-" + task["base_commit"])
        if not project.exists():
            project = checkout(workspace, task, archives)
        tree = subprocess.check_output(["git", "write-tree"], cwd=project).decode().strip()
        trees = {identifier: tree}
        for arm in caps:
            (trial / f"0-{arm}").mkdir()
        experience = json.loads(Path(manifest["experience"]).read_bytes())
        write(trial / "freeze.json", dict(arms=list(caps), input=sha(trial / "public.json"),
              sources={path.name: sha(path) for path in Path("native").glob("*.mjs")},
              host=sha(Path("examples/repo_trials.mjs")), trees=trees, archives=archives,
              study=dict(caps=caps, seed=400 + attempt * 41, experience=experience, reset=True)))
        subprocess.run(["node", "examples/repo_trials.mjs", str(trial), "results/local-llm",
                        "results/local-llm/Qwen3-0.6B-Q8_0.gguf", "results/pi-control", "--held", "--zero-domain"],
                       check=True)
        validate(out)
        destination.parent.mkdir(exist_ok=True)
        shutil.copyfile(trial / "freeze.json", trial / "runs/freeze.json")
        os.replace(trial / "runs", destination)


def main(out):
    manifest = validate(out)
    if manifest.get("version") != 2:
        raise ValueError("Use a v2 registration")
    tasks = json.loads((out / "public.json").read_bytes())
    if [task["instance_id"] for task in tasks] != manifest["ids"]:
        raise ValueError("Task order changed")
    for task in tasks:
        with tempfile.TemporaryDirectory(prefix="rr-holdout-", dir=out) as directory:
            for multiplier, attempt in schedule(manifest):
                if shutil.disk_usage(out).free < 5 * 1024**3:
                    raise OSError("Insufficient space for isolated trials")
                generate(out, task, manifest, multiplier, attempt, Path(directory))
        print("Sealed", task["instance_id"], flush=True)
    validate(out)
    from examples.paired_audit import audit
    report = audit(out, sha(out / "registration.json"))
    if report["totals"]["complete_tasks"] != len(tasks):
        raise ValueError("Incomplete generation")
    write(out / "seal.json", {file.relative_to(out).as_posix(): sha(file)
                              for file in sorted(out.rglob("*")) if file.is_file()})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    main(parser.parse_args().out)
