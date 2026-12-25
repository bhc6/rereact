"""Freeze public-only generation inputs and compare sealed paired decisions."""
import argparse
import hashlib
import json
import random
import re
from pathlib import Path
from statistics import mean

from examples.runtime_metrics import compare, interval

ROOT = Path("results")
DATA = "438e281d80587aa7be470896ce410557002fde02d2ceee3e099331d308f62dd3"
ARMS = ["native", "repeat", "single", "feedback", "rr", "learned"]
MULTIPLIERS = [1, 2, 4, 8]


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write(path, value):
    with path.open("x", encoding="utf8") as output:
        json.dump(value, output, ensure_ascii=False, indent=2)
        output.write("\n")


def exclusions():
    history = set()
    for path in sorted(ROOT.glob("*/public.json")):
        for item in json.loads(path.read_bytes()):
            if isinstance(item, dict) and "instance_id" in item:
                if path.parent.name.startswith("scaling-") and not (path.parent / item["instance_id"]).exists():
                    continue
                history.add(item["instance_id"])
    for path in [*Path("docs").glob("*.json"), Path("examples/swe_holdout.py")]:
        history.update(re.findall(r"[\w-]+__[\w-]+-\d+", path.read_text(encoding="utf8")))
    return history


def freeze(out, experience=ROOT / "road-experience/experience.json", discovery=False, all_repositories=False):
    import duckdb
    dataset = ROOT / "swe-lite.parquet"
    if sha(dataset) != DATA:
        raise ValueError("Dataset changed")
    exclude = exclusions()
    if discovery or all_repositories:
        for path in ROOT.glob("*/public.json"):
            exclude.update(item["instance_id"] for item in json.loads(path.read_bytes())
                           if isinstance(item, dict) and "instance_id" in item)
    rows = duckdb.execute("""
        SELECT repo, instance_id, version, base_commit, problem_statement
        FROM 'results/swe-lite.parquet'
        WHERE (? OR repo IN ('sympy/sympy', 'django/django', 'sphinx-doc/sphinx'))
          AND instance_id NOT IN (SELECT unnest(?))
        ORDER BY row_number() OVER (PARTITION BY repo ORDER BY sha256('scale-v1-'||instance_id)), repo
        LIMIT 65
    """, [all_repositories, sorted(exclude)])
    tasks = [dict(zip([column[0] for column in rows.description], row, strict=True)) for row in rows.fetchall()]
    if len(tasks) < 50 or len({task["repo"] for task in tasks}) < 2:
        raise ValueError("Insufficient independent tasks")
    out.mkdir()
    write(out / "public.json", tasks)
    files = [*Path("native").glob("*.mjs"), *Path("examples").glob("scaling*.*"),
             Path("examples/repo_trials.mjs"), Path("examples/repo_hosts.mjs"),
             Path("examples/repo_guard.mjs"), Path("examples/repo_pi_guard.mjs"),
             ROOT / "local-llm/Qwen3-0.6B-Q8_0.gguf", ROOT / "swe-agentless-lite-pin.json",
             ROOT / "swe-agentless-lite.json", ROOT / "pi-control/package-lock.json", Path("native/package-lock.json")]
    native = json.loads((ROOT / "gain-flask.json").read_bytes())["rows"]
    ceilings = {}
    for host in ("dsh", "pi"):
        samples = [row[host + "-native"] for row in native]
        ceilings[host] = dict(tokens=max(item["tokens"] for item in samples),
                              tools=max(len(item["attempts"]) for item in samples),
                              ms=max(item["ms"] for item in samples))
    files.extend([ROOT / "gain-flask.json", experience, Path("examples/paired_audit.py"),
                  Path("examples/swe_holdout.py"), Path("examples/swe_flask.py"),
                  ROOT / "local-llm/package-lock.json", Path("examples/runtime_metrics.py")])
    manifest = dict(version=2, experience=experience.as_posix(), dataset=DATA, excluded=sorted(exclude),
                    input=sha(out / "public.json"), ceilings=ceilings,
                    files={path.as_posix(): sha(path) for path in sorted(files)},
                    hosts=["dsh", "pi"], arms=ARMS, multipliers=MULTIPLIERS,
                    ids=[item["instance_id"] for item in tasks], target=50,
                    metric="First 50 valid pairs in order. Exclude only infrastructure or invalid baseline/gold controls. "
                           "Empty patches, agent timeouts, invalid outputs count as failures.",
                    controls="SWE-bench Lite, swebench 5.0.2, local Docker, max_workers=1",
                    budget="Per-host native development maximum. Charge all inferences and final host tool batches. "
                           "Time includes host startup through exit and pending inference, excluding patch collection. "
                           "Repeat uses native 1x plus a shared prefix of seven independent 1x trials.",
                    policy="Frozen development outcomes only. No location oracle, gold patches or evaluation tests.")
    if all_repositories:
        manifest.update(repository_scope="All Lite repositories, excluding every historical registration.")
    if discovery:
        manifest.update(arms=["native", "rr"], multipliers=[1],
                        host_failure="Any nonzero exit before the first request counts as unsuccessful. No retry.",
                        budget="Same per-host native development maximum for both arms. One trial per task.",
                        study="Dual-host repository control. No JavaScript-only verification on Python projects.")
    write(out / "registration.json", manifest)
    print(sha(out / "registration.json"), len(tasks))


def paired(rows, first, second):
    differences = [int(row[first]["passed"]) - int(row[second]["passed"]) for row in rows]
    if not differences:
        raise ValueError("Missing pairs")
    rng = random.Random(1917)
    bootstrap = sorted(100 * mean(rng.choices(differences, k=len(differences))) for _ in range(5000))
    return dict(**compare([(row[first]["passed"], row[second]["passed"]) for row in rows]),
                paired_bootstrap_95_pp=[bootstrap[124], bootstrap[4874]])


def summarize(rows, arms):
    if len({item["id"] for item in rows}) != len(rows) or not rows:
        raise ValueError("Expected distinct tasks")
    result = {}
    for arm in arms:
        items = [row[arm] for row in rows]
        if any(type(item["passed"]) is not bool or item["tokens"] < 0 or item["ms"] < 0 for item in items):
            raise ValueError("Invalid measurement")
        successes = sum(item["passed"] for item in items)
        tokens = sum(item["tokens"] for item in items)
        elapsed = sum(item["ms"] for item in items)
        result[arm] = dict(passed=successes, count=len(items), interval=interval(successes, len(items)),
                           tokens=tokens, total_ms=elapsed, tokens_per_success=tokens / successes if successes else None,
                           ms_per_success=elapsed / successes if successes else None,
                           wrong_delivery=sum(item.get("delivered", False) and not item["passed"] for item in items))
    return dict(arms=result, comparisons={arm: paired(rows, "rr", arm) for arm in arms if arm != "rr"})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument("--experience", type=Path, default=ROOT / "road-experience/experience.json")
    parser.add_argument("--discovery", action="store_true")
    parser.add_argument("--all-repositories", action="store_true")
    freeze(**vars(parser.parse_args()))
