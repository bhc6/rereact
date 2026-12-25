"""Build alternative edit regions from public Python source, at fixed anchors."""
import argparse
import ast
from pathlib import Path

from examples.reach_study import DATA, digest, write
from examples.span_edit import check, read


def regions(source, anchors, limit=15):
    """Expand a split statement. For prose or signatures, focus on nearby executable code."""
    tree = ast.parse(source)
    functions = {node.lineno: node for node in ast.walk(tree)
                 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))}
    selected = set()
    result = []
    for anchor in anchors:
        start, end, line = (anchor[key] for key in ("start", "end", "line"))
        function = functions[start]
        if function.end_lineno != end or not start <= line <= end:
            raise ValueError("Anchor outside function")
        choices = []
        pending = list(function.body)
        while pending:
            node = pending.pop()
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
                continue
            if isinstance(node, ast.stmt) and node.end_lineno - node.lineno < limit:
                distance = max(node.lineno - line, line - node.end_lineno, 0)
                choices.append((distance, node.end_lineno - node.lineno, node.lineno, node.end_lineno))
            pending.extend(ast.iter_child_nodes(node))
        # Prefer the smallest covering statement, then untried neighbours.
        bounds = next(((a, b) for _, _, a, b in sorted(choices) if (a, b) not in selected), (line, line))
        selected.add(bounds)
        result.append(dict(start=start, end=end, anchor=line, first=bounds[0], last=bounds[1]))
    return result


def prepare(previous, out):
    plan = read(previous, "registration.json")
    seal = read(previous, "seal.json")
    check(previous / "registration.json", seal["registration"])
    check(previous / "samples.jsonl", seal["samples"])
    check(previous / "tasks.json", plan["input"])
    for name, expected in plan["files"].items():
        check(Path(name), expected)
    rows = []
    for task in read(previous, "tasks.json"):
        anchors = task["rotate"]
        clean = {key: task[key] for key in ("id", "path", "source", "issue")}
        clean["line"] = [dict(start=a["start"], end=a["end"], anchor=a["line"],
                              first=a["line"], last=a["line"]) for a in anchors]
        clean["statement"] = regions(task["source"], anchors)
        rows.append(clean)
    out.mkdir()
    write(out / "tasks.json", rows)
    files = ["examples/region_trial.py", "examples/region_generate.mjs", "examples/region_probe.py",
             "examples/region_report.py", "examples/region_score.py", "examples/span_audit.py"]
    write(out / "registration.json", dict(
        dataset=DATA, source=seal, input=digest((out / "tasks.json").read_bytes()),
        files={**plan["files"], **{name: digest(Path(name).read_bytes()) for name in files}},
        arms=["line", "statement"], samples=3, seed=7300, limit=1536,
        primary="20 development tasks, file given. Paired official reach at three. Same rotated anchors.",
        secondary="First changed AST vs first non-regressing, preferring reproduced issue exceptions cleared. "
                  "No usable probe falls back to original order. All rejected means abstain.",
        budget="Greedy, same three calls per arm, share identical edits. Charge full standalone cost.",
        exclusions="Reference must pass, base must fail. Missing verdicts remain unknown."))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("previous", type=Path)
    parser.add_argument("out", type=Path)
    prepare(**vars(parser.parse_args()))
