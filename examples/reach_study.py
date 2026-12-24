"""Freeze unseen repository tasks for an oracle-location reachability diagnostic.

The question is whether a correct edit ever appears in the candidate pool when
retrieval is taken out of the picture. The reference patch therefore selects the
function and, in one arm, the lines. Results are an upper bound on generation
under these prompts and never a repository-repair score.
"""
import argparse
import ast
import hashlib
import json
import re
import urllib.request
from pathlib import Path

ROOT = Path("results")
SOURCE = ROOT / "swe-verified-src/official.parquet"
DATA = "030cfd7f2a704c4c0226e7f104c725a3b41230b1d3517f9c915ad7ea5be3fa25"
REVISION = "78f471bf655a3137b2e8a75af1501690ec009ec3"
IDENTIFIER = re.compile(r"[\w-]+__[\w.-]+-\d+")
ARMS = {
    "function": "Issue and the enclosing function. Return the complete function.",
    "lines": "Issue and the numbered function. Choose a line range and return its replacement.",
    "region": "Issue, the function and the reference lines. Return the replacement for those lines.",
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def write(path, value):
    with path.open("x", encoding="utf8", newline="\n") as output:
        json.dump(value, output, ensure_ascii=False, indent=2)
        output.write("\n")


def seen():
    """Every task identifier in a local run, protocol, document, example or test."""
    files = [*ROOT.glob("*.json"), *ROOT.glob("*/public.json"), *ROOT.glob("*/registration.json"),
             *ROOT.glob("*/freeze.json"), *Path("docs").glob("*.*"), *Path("examples").glob("*.*"),
             *Path("tests").glob("*.py")]
    history = set()
    for path in files:
        # Leaderboard listings name tasks we never ran.
        if path.name.startswith("swe-agentless") or path.parent.name.startswith("reach-"):
            continue
        history.update(IDENTIFIER.findall(path.read_text("utf8", "replace")))
    return history


def changed_region(patch):
    """The only changed file and the base lines it touches, or ``None``."""
    files = re.findall(r"^diff --git a/(\S+) b/\S+$", patch, re.M)
    if len(files) != 1 or not files[0].endswith(".py") or not re.search(r"^--- a/", patch, re.M):
        return None
    touched, line, inside = set(), 0, False
    for text in patch.splitlines():
        header = re.match(r"@@ -(\d+)(?:,\d+)? \+", text)
        if header:
            line, inside = int(header[1]), True
        elif inside and text.startswith("-"):
            touched.add(line)
            line += 1
        elif inside and text.startswith("+"):
            touched.add(max(1, line - 1))  # an insertion belongs to the line above it
        elif inside and not text.startswith("\\"):
            line += 1
    return files[0], min(touched), max(touched)


def enclosing(source, first, last):
    """Innermost function holding every changed line, as one-based line bounds."""
    found = None
    for node in ast.walk(ast.parse(source)):
        if (isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.lineno <= first
                and last <= node.end_lineno and (found is None or node.lineno > found.lineno)):
            found = node
    return found and (found.name, found.lineno, found.end_lineno)


def eligible(row, source):
    region = changed_region(row["patch"])
    if not region:
        return None
    path, first, last = region
    unit = enclosing(source, first, last)
    if not unit or last - first + 1 > 15 or len(row["problem_statement"]) > 12000:
        return None
    name, start, end = unit
    if len("\n".join(source.split("\n")[start - 1:end])) > 4000:
        return None
    return dict(path=path, name=name, start=start, end=end, first=first, last=last)


def freeze(out, target, samples):
    import duckdb
    if digest(SOURCE.read_bytes()) != DATA:
        raise ValueError("Dataset changed")
    connection = duckdb.connect()
    lite = {row[0] for row in connection.execute("SELECT instance_id FROM 'results/swe-lite.parquet'").fetchall()}
    exclude = seen() | lite
    cursor = connection.execute(
        "SELECT repo, instance_id, base_commit, problem_statement, patch, difficulty FROM read_parquet(?)", [str(SOURCE)])
    columns = [item[0] for item in cursor.description]
    queues = {}
    for values in cursor.fetchall():
        row = dict(zip(columns, values, strict=True))
        if row["instance_id"] not in exclude:
            queues.setdefault(row["repo"], []).append(row)
    pool = sum(map(len, queues.values()))
    for queue in queues.values():
        queue.sort(key=lambda row: digest(("reach-v1-" + row["instance_id"]).encode()))
    tasks, considered = [], []
    while len(tasks) < target and any(queues.values()):
        for repo in sorted(queues):  # one task per repository in turn
            while queues[repo] and len(tasks) < target:
                row = queues[repo].pop(0)
                region = changed_region(row["patch"])
                url = region and f"https://raw.githubusercontent.com/{repo}/{row['base_commit']}/{region[0]}"
                source = url and urllib.request.urlopen(url, timeout=60).read().decode("utf8")
                unit = eligible(row, source) if url and "\r" not in source else None
                considered.append(dict(id=row["instance_id"], eligible=bool(unit)))
                if unit:
                    tasks.append(dict(id=row["instance_id"], repo=repo, commit=row["base_commit"],
                                      difficulty=row["difficulty"], issue=row["problem_statement"],
                                      source=source, **unit))
                    break
    if len(tasks) < target:
        raise ValueError(f"Only {len(tasks)} eligible tasks")
    out.mkdir()
    write(out / "tasks.json", tasks)
    write(out / "registration.json", dict(
        study="Oracle-location reachability. Diagnostic only.", dataset=DATA, revision=REVISION, pool=pool,
        excluded=len(exclude), considered=considered, ids=[task["id"] for task in tasks],
        input=digest((out / "tasks.json").read_bytes()), arms=ARMS, samples=samples, seed=7300,
        temperature="0 for the first sample, 0.6 afterwards", max_tokens=1536,
        files={path: digest(Path(path).read_bytes()) for path in (
            "examples/reach_study.py", "examples/reach_generate.mjs", "examples/reach_score.py", "native/local.mjs",
            "results/local-llm/Qwen3-0.6B-Q8_0.gguf", "results/local-llm/package-lock.json")},
        eligibility="Reference patch touches one Python file inside one function of at most 4000 characters "
                    "and spans at most 15 base lines. Issue at most 12000 characters.",
        primary="Tasks with at least one accepted candidate, per arm. A task counts only if the reference "
                "passes and the unmodified base fails official grading.",
        decision="Region reaches at most 1 task: stop treating autonomous repair by this model as the main "
                 "target. Region exceeds function by at least 3 tasks: change the edit unit. Function reaches at "
                 "least 3 tasks: work on retrieval, verification and selection. Otherwise inconclusive."))
    print(len(tasks), "tasks from", pool, "unseen;", len(considered), "considered")
    for task in tasks:
        print(task["id"], task["difficulty"], task["name"], task["end"] - task["start"] + 1, "lines, region",
              task["last"] - task["first"] + 1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument("--target", type=int, default=20)
    parser.add_argument("--samples", type=int, default=12)
    freeze(**vars(parser.parse_args()))
