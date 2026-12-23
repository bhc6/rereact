import json
import subprocess
import sys
from pathlib import Path

from swe_freeze import select, strategy
from swe_holdout import ROOT, checkout, digest

ARMS = [host + "-" + mode for host in ("dsh", "pi") for mode in ("native", "single", "rr")]


def prepare(out, previous_runs=()):
    policy = strategy()
    previous = json.loads((ROOT / "swe-generalize/public.json").read_bytes())
    policy.update(repos=["psf/requests", "sympy/sympy"], count=1, arms=ARMS,
                  host=digest(Path("examples/repo_trials.mjs")), sampler=digest(Path(__file__)))
    for directory in previous_runs:
        previous.extend(json.loads((directory / "public.json").read_bytes()))
    policy["exclude"] = sorted(set(policy["exclude"]).union(task["instance_id"] for task in previous))
    out.mkdir(exist_ok=True)
    policy_file = out / "strategy.json"
    if not policy_file.exists():
        policy_file.write_text(json.dumps(policy, indent=2), encoding="utf8")
    assert not (out / "runs").exists() and policy == json.loads(policy_file.read_bytes())
    tasks = select(policy)
    public = out / "public.json"
    public.write_text(json.dumps(tasks), encoding="utf8")
    manifest = dict(policy, input=digest(public), trees={}, archives={})
    for index, task in enumerate(tasks):
        key = task["instance_id"]
        commit = task["base_commit"]
        archive = ROOT / (commit + ".zip")
        if not archive.exists():
            subprocess.run(["curl.exe", "-fsSL", "--retry", "2", "--remove-on-error",
                            f"https://codeload.github.com/{task['repo']}/zip/{commit}", "-o", str(archive)], check=True)
        manifest["archives"][key] = digest(archive)
        for arm in ARMS:
            project = checkout(out / f"{index}-{arm}", task, manifest["archives"])
            tree = subprocess.check_output(["git", "write-tree"], cwd=project).decode().strip()
            assert manifest["trees"].setdefault(key, tree) == tree
        print("Prepared", index, flush=True)
    (out / "freeze.json").write_text(json.dumps(manifest, indent=2), encoding="utf8")


if __name__ == "__main__":
    prepare(Path(sys.argv[1]), [Path(argument) for argument in sys.argv[2:]])
