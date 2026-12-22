import json
import subprocess
import sys
from pathlib import Path

import duckdb
from swe_holdout import ARCHIVES, ROOT, checkout, digest


def strategy():
    return {
        "repos": ["psf/requests", "pydata/xarray", "sympy/sympy"],
        "count": 2, "exclude": sorted(ARCHIVES),
        "dataset": "438e281d80587aa7be470896ce410557002fde02d2ceee3e099331d308f62dd3",
        "sources": {path.name: digest(path) for path in sorted(Path("native").glob("*.mjs"))},
        "lock": digest(Path("native/package-lock.json")),
        "host": digest(Path("examples/swe_host.mjs")),
        "sampler": digest(Path(__file__)),
        "metric": "All FAIL_TO_PASS and PASS_TO_PASS, count all sampled tasks, report invalid controls",
    }


def select(policy):
    assert digest(ROOT / "swe-lite.parquet") == policy["dataset"]
    query = duckdb.execute("""
        SELECT repo, instance_id, version, base_commit, problem_statement
        FROM 'results/swe-lite.parquet'
        WHERE repo IN (SELECT unnest(?)) AND instance_id NOT IN (SELECT unnest(?))
        QUALIFY row_number() OVER (PARTITION BY repo ORDER BY sha256(instance_id)) <= ?
        ORDER BY repo, sha256(instance_id)
    """, [policy["repos"], policy["exclude"], policy["count"]])
    tasks = [dict(zip([column[0] for column in query.description], row, strict=True)) for row in query.fetchall()]
    assert len(tasks) == len(policy["repos"]) * policy["count"]
    assert not set(policy["exclude"]).intersection(task["instance_id"] for task in tasks)
    return tasks


def prepare(trial, out):
    policy = strategy()
    out.mkdir(exist_ok=True)
    assert not (out / "runs").exists()
    trial.mkdir(exist_ok=True)
    policy_file = out / "strategy.json"
    if not policy_file.exists():
        policy_file.write_text(json.dumps(policy, indent=2), encoding="utf8")
    assert policy == json.loads(policy_file.read_bytes())
    print("Strategy", digest(policy_file), flush=True)
    tasks = select(policy)
    manifest = out / "public.json"
    manifest.write_text(json.dumps(tasks), encoding="utf8")
    (trial / manifest.name).write_bytes(manifest.read_bytes())
    freeze = dict(policy, input=digest(manifest), trees={}, archives={})
    for index, task in enumerate(tasks):
        commit, key = task["base_commit"], task["instance_id"]
        archive = ROOT / (commit + ".zip")
        if not archive.exists():
            subprocess.run(["curl.exe", "-fsSL", "--retry", "3", "--remove-on-error",
                            f"https://codeload.github.com/{task['repo']}/zip/{commit}", "-o", str(archive)], check=True)
        freeze["archives"][key] = digest(archive)
        for arm in ("native", "rereact"):
            directory = trial / f"{index}-{arm}"
            project = checkout(directory, task, freeze["archives"])
            tree = subprocess.check_output(["git", "write-tree"], cwd=project).decode().strip()
            assert freeze["trees"].setdefault(key, tree) == tree
        print("Prepared pair", index, flush=True)
    assert strategy() == policy
    (out / "freeze.json").write_text(json.dumps(freeze, indent=2), encoding="utf8")
    print("Frozen", digest(out / "freeze.json"), flush=True)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]), Path(sys.argv[2]))
