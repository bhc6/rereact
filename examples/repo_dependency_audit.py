"""Measure static signature coverage on source snapshots without importing their code."""

import ast
import json
import subprocess
import sys
from collections import Counter
from pathlib import Path

BOUNDS = """
import {readFileSync} from 'node:fs'
import {dependencyPlan, positionalBounds} from './native/dependencies.mjs'
const cases = JSON.parse(readFileSync(0, 'utf8'))
console.log(JSON.stringify(cases.map(({header, probe}) => {
  const bounds = positionalBounds(header)
  if (!bounds || !probe) return {bounds}
  const {view, path, owner, local, definition, binding} = probe
  const reaches = sites => {
    const lookup = names => ({hits: sites.filter(site => names.some(name =>
      site.text.includes('import ' + name) || site.text.includes('def ' + name + '(')))})
    const plan = dependencyPlan(view, path, owner + '()', lookup)
    return plan?.contracts.has(local) ?? false
  }
  return {bounds, direct: reaches([definition]), linked: reaches([binding, definition])}
})))
"""


def probe_for(module, source, tree, call, line, target, definition, header):
    owners = [node for node in ast.walk(tree) if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
              and node.lineno <= call.lineno <= node.end_lineno]
    if not owners:
        return None
    owner = max(owners, key=lambda node: node.lineno)
    lines = source.splitlines()
    offset = max(1, owner.lineno - 16)
    if call.lineno >= offset + 96:
        return None
    path = f"src/{module}.py"
    return {
        "view": {"source": "\n".join(lines[offset - 1:offset + 95]), "offset": offset,
                 "eof": len(lines) < offset + 96},
        "path": path, "owner": owner.name, "local": call.func.id,
        "definition": {"path": f"src/{target}.py", "line": definition.lineno, "text": header},
        "binding": {"path": path, "line": line, "text": lines[line - 1]},
    }


def audit(root: Path) -> Counter:
    sources = {path.stem: path.read_text(encoding="utf8") for path in root.glob("*.py")}
    if not sources:
        raise ValueError(f"No Python modules in {root}")
    modules = {name: ast.parse(source) for name, source in sources.items()}
    stats = Counter(modules=len(modules))
    calls = []
    cases = []
    for caller, tree in modules.items():
        imported = {
            alias.asname or alias.name: (statement.module, alias.name, statement.lineno)
            for statement in tree.body
            if isinstance(statement, ast.ImportFrom) and statement.level == 1 and statement.module in modules
            for alias in statement.names
        }
        for call in ast.walk(tree):
            if not isinstance(call, ast.Call):
                continue
            if isinstance(call.func, ast.Attribute):
                stats["attribute_calls"] += 1
            if not isinstance(call.func, ast.Name) or call.func.id not in imported:
                continue
            module, name, line = imported[call.func.id]
            definitions = [node for node in modules[module].body
                           if isinstance(node, ast.FunctionDef) and node.name == name]
            if len(definitions) != 1:
                continue
            definition = definitions[0]
            header = sources[module].splitlines()[definition.lineno - 1]
            calls.append((header, definition, call, line))
            cases.append({"header": header, "probe": probe_for(
                caller, sources[caller], tree, call, line, module, definition, header)})
    stats["direct_calls"] = len(calls)
    process = subprocess.run(
        ["node", "--input-type=module", "-e", BOUNDS],
        cwd=Path(__file__).resolve().parents[1], capture_output=True, check=True,
        input=json.dumps(cases).encode(), timeout=30,
    )
    for result, (_, definition, call, line) in zip(json.loads(process.stdout), calls, strict=True):
        bounds = result.get("bounds")
        if bounds is None:
            continue
        stats["parsed_headers"] += 1
        if definition.decorator_list or call.keywords or any(isinstance(arg, ast.Starred) for arg in call.args):
            continue
        stats["simple_calls"] += 1
        stats["definition_only"] += int(result.get("direct", False))
        stats["with_import"] += int(result.get("linked", False))
        if abs(call.lineno - line) < 96:
            stats["same_96_line_window_possible"] += 1
        if not bounds["minimum"] <= len(call.args) <= bounds["maximum"]:
            stats["incompatible"] += 1
    return stats


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("Pass one or more Python package directories.")
    total = Counter()
    for directory in sys.argv[1:]:
        total.update(audit(Path(directory)))
    print(json.dumps(total, indent=2))
