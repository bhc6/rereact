"""Grade sealed reachability samples with the official evaluator, one image at a time."""
import argparse
import ast
import difflib
import json
import os
import shutil
from collections import Counter
from pathlib import Path
from unittest.mock import patch

from examples.reach_study import DATA, SOURCE, digest, write

BASELINE = ("diff --git a/rr_marker b/rr_marker\nnew file mode 100644\n--- /dev/null\n+++ b/rr_marker\n"
            "@@ -0,0 +1 @@\n+baseline\n")


def shape(source):
    """Syntax tree without positions, or ``None`` if the text does not parse."""
    try:
        return digest(ast.dump(ast.parse(source)).encode())
    except (SyntaxError, ValueError, RecursionError):
        return None


def unified(path, before, after):
    diff = difflib.unified_diff(before.splitlines(True), after.splitlines(True), "a/" + path, "b/" + path)
    lines = [line if line.endswith("\n") else line + "\n\\ No newline at end of file\n" for line in diff]
    return f"diff --git a/{path} b/{path}\n" + "".join(lines)


def classify(samples, tasks):
    """Label every sample and collect one representative per distinct behaviour."""
    unique = {}
    for sample in samples:
        task = tasks[sample["id"]]
        candidate = sample.get("candidate")
        sample["tree"] = tree = shape(candidate) if candidate else None
        if not candidate:
            sample["status"] = sample["reason"]
        elif tree is None:
            sample["status"] = "syntax"
        elif tree == shape(task["source"]):
            sample["status"] = "unchanged"
        else:
            sample["status"] = "graded"
            unique.setdefault((sample["id"], tree), candidate)
    return unique


def summarize(samples, verdicts, valid):
    arms = {}
    for sample in samples:
        if sample["id"] not in valid:
            continue
        arm = arms.setdefault(sample["arm"], dict(status=Counter(), solved={}, distinct=set(), tokens=0, ms=0))
        status = sample["status"]
        if status == "graded":
            verdict = verdicts[sample["id"] + "/" + sample["tree"]]
            arm["distinct"].add((sample["id"], sample["tree"]))
            status = {True: "pass", False: "fail", None: "ungraded"}[verdict]
            if verdict:
                arm["solved"].setdefault(sample["id"], []).append(sample["sample"])
        arm["status"][status] += 1
        arm["tokens"] += sample["tokens"]
        arm["ms"] += sample["ms"]
    return {name: dict(tasks=len(valid), reached=len(arm["solved"]), solved=arm["solved"],
                       first_sample=sum(0 in hits for hits in arm["solved"].values()),
                       distinct_candidates=len(arm["distinct"]), status=dict(arm["status"]),
                       tokens=arm["tokens"], ms=arm["ms"]) for name, arm in arms.items()}


class Grader:
    def __init__(self, folder):
        import docker
        import duckdb
        if digest(SOURCE.read_bytes()) != DATA:
            raise ValueError("Dataset changed")
        self.cursor = duckdb.connect().execute("SELECT * FROM read_parquet(?)", [str(SOURCE.resolve())])
        columns = [item[0] for item in self.cursor.description]
        self.rows = {row[columns.index("instance_id")]: dict(zip(columns, row, strict=True))
                     for row in self.cursor.fetchall()}
        self.client = docker.from_env(timeout=600)
        self.folder = folder.resolve()
        self.folder.mkdir(parents=True, exist_ok=True)

    def image(self, identifier):
        return self.rows[identifier]["image"]

    def present(self, identifier):
        import docker
        try:
            self.client.images.get(self.image(identifier))
            return True
        except docker.errors.ImageNotFound:
            return False

    def grade(self, identifier, name, diff):
        """True or False from the official report, ``None`` if the run was invalid."""
        cached = self.folder / f"{identifier}.{name}.json"
        if cached.exists():
            return json.loads(cached.read_bytes())["resolved"]
        from swebench.harness.run_evaluation import run_instance
        from swebench.harness.utils import make_test_spec
        original = Path.write_text

        def linux(path, data, *args, **kwargs):
            if path.name in {"eval.sh", "patch.diff"}:
                kwargs["newline"] = "\n"
            return original(path, data, *args, **kwargs)

        previous = Path.cwd()
        os.chdir(self.folder)  # the evaluator logs below the working directory
        try:
            with patch.object(Path, "write_text", linux):
                run_instance(make_test_spec(self.rows[identifier]), dict(
                    instance_id=identifier, model_name_or_path="reach", model_patch=diff), self.client, name, 900)
            report = Path("logs/run_evaluation") / name / "reach" / identifier / "report.json"
            data = json.loads(report.read_bytes())[identifier] if report.exists() else None
        finally:
            os.chdir(previous)
        resolved = None if data is None or data.get("infra_failure") else bool(data["resolved"])
        write(cached, dict(resolved=resolved, patch=digest(diff.encode())))
        return resolved


def main(out, reserve):
    registration = json.loads((out / "registration.json").read_bytes())
    seal = json.loads((out / "seal.json").read_bytes())
    if (digest((out / "registration.json").read_bytes()) != seal["registration"]
            or digest((out / "samples.jsonl").read_bytes()) != seal["samples"]
            or digest((out / "tasks.json").read_bytes()) != registration["input"]
            or any(digest(Path(path).read_bytes()) != value for path, value in registration["files"].items())):
        raise ValueError("Sealed inputs changed")
    tasks = {task["id"]: task for task in json.loads((out / "tasks.json").read_bytes())}
    samples = [json.loads(line) for line in (out / "samples.jsonl").read_text("utf8").splitlines()]
    if len(samples) != len(tasks) * len(registration["arms"]) * registration["samples"]:
        raise ValueError("Incomplete generation")
    unique = classify(samples, tasks)
    grader = Grader(out / "grading")
    verdicts, valid, rejected = {}, [], {}
    for identifier, task in tasks.items():
        if min(shutil.disk_usage(path).free for path in (out, Path.home())) < reserve * 1024**3:
            raise OSError("Insufficient space for another official image")
        keep = grader.present(identifier)
        try:
            gold = grader.grade(identifier, "gold", grader.rows[identifier]["patch"])
            base = grader.grade(identifier, "base", BASELINE)
            if gold is not True or base is not False:
                rejected[identifier] = dict(gold=gold, base=base)
                continue
            valid.append(identifier)
            for (owner, tree), candidate in unique.items():
                if owner == identifier:
                    verdicts[identifier + "/" + tree] = grader.grade(
                        identifier, tree[:16], unified(task["path"], task["source"], candidate))
        finally:
            if not keep and grader.present(identifier):
                grader.client.images.remove(grader.image(identifier), force=True)
        print(identifier, sum(bool(value) for key, value in verdicts.items() if key.startswith(identifier + "/")),
              "of", sum(owner == identifier for owner, _ in unique), flush=True)
    result = dict(seal=digest((out / "seal.json").read_bytes()), valid=valid, rejected=rejected,
                  arms=summarize(samples, verdicts, set(valid)), verdicts=verdicts)
    write(out / "score.json", result)
    print(json.dumps(result["arms"], indent=1))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument("--reserve", type=float, default=6, help="GiB that must stay free on both drives")
    main(**vars(parser.parse_args()))
