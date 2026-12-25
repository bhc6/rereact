"""Independent corruption and fixed repair enumeration for the MBPP pilot."""

import ast
import random

OPS = [
    [ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod, ast.Pow],
    [ast.Lt, ast.LtE, ast.Gt, ast.GtE, ast.Eq, ast.NotEq],
    [ast.And, ast.Or],
    [ast.BitAnd, ast.BitOr, ast.BitXor],
    [ast.Is, ast.IsNot],
    [ast.In, ast.NotIn],
]
PAIRS = [(a, b) for group in OPS for a, b in zip(group[::2], group[1::2], strict=False)]
FLIP = {a: b for x, y in PAIRS for a, b in [(x, y), (y, x)]}


def variants(source, corrupt=False):
    tree = ast.parse(source)
    orig = ast.unparse(tree)
    seen = {orig}
    output = []

    def change(parent, key, value, kind, priority=1):
        old = getattr(parent, key)
        setattr(parent, key, value)
        try:
            code = ast.unparse(tree)
            if code not in seen:
                compile(code, "<proposal>", "exec")
                seen.add(code)
                output.append((priority, kind, code))
        except (SyntaxError, ValueError, TypeError):
            pass
        finally:
            setattr(parent, key, old)

    for n in ast.walk(tree):
        for field, child in ast.iter_fields(n):
            if field in ("op", "ops"):
                for j, op in enumerate(child if isinstance(child, list) else [child]):
                    for group in OPS:
                        if type(op) in group:
                            for t in group:
                                if t is type(op):
                                    continue
                                value = (
                                    child[:j] + [t()] + child[j + 1 :]
                                    if field == "ops"
                                    else t()
                                )
                                change(
                                    n,
                                    field,
                                    value,
                                    "operator",
                                    0 if t == FLIP.get(type(op)) else 2,
                                )
            if isinstance(child, ast.UnaryOp) and isinstance(child.op, (ast.Not, ast.USub)):
                change(n, field, child.operand, "unwrap", 0)
        if isinstance(n, ast.Constant) and type(n.value) is int:
            for x in (n.value - 1, n.value + 1):
                change(n, "value", x, "boundary")
        if isinstance(n, ast.Constant) and type(n.value) is bool:
            change(n, "value", not n.value, "boolean", 0)
        if isinstance(n, (ast.If, ast.IfExp)):
            change(n, "test", ast.UnaryOp(ast.Not(), n.test), "control")
        if (
            isinstance(n, ast.Subscript)
            and isinstance(n.slice, (ast.Name, ast.Constant))
            and not isinstance(n.slice, ast.Slice)
        ):
            for op in (ast.Add, ast.Sub):
                change(n, "slice", ast.BinOp(n.slice, op(), ast.Constant(1)), "index")
        if (
            isinstance(n, ast.Call)
            and isinstance(n.func, ast.Name)
            and n.func.id == "range"
            and n.args
        ):
            j = int(len(n.args) > 1)
            for op in (ast.Add, ast.Sub):
                args = n.args.copy()
                args[j] = ast.BinOp(n.args[j], op(), ast.Constant(1))
                change(n, "args", args, "range")
        if not corrupt:
            if (
                isinstance(n, ast.BinOp)
                and isinstance(n.right, ast.Constant)
                and n.right.value == 1
            ):
                for parent in ast.walk(tree):
                    for key, v in ast.iter_fields(parent):
                        if v is n:
                            change(parent, key, n.left, "simplify", 0)
                        elif isinstance(v, list) and n in v:
                            change(
                                parent,
                                key,
                                [n.left if a is n else a for a in v],
                                "simplify",
                                0,
                            )
            if isinstance(n, ast.Call) and len(n.args) == 2:
                change(n, "args", n.args[::-1], "swap", 3)
            if isinstance(n, ast.Return) and n.value:
                change(n, "value", ast.UnaryOp(ast.Not(), n.value), "negate", 3)
            if isinstance(n, ast.Name):
                for pair in [("min", "max"), ("all", "any"), ("sum", "len")]:
                    if n.id in pair:
                        change(n, "id", pair[1 - pair.index(n.id)], "method", 1)
    return [(k, c) for _, k, c in sorted(output, key=lambda r: r[0])]


def rename(code, tests):
    tree = ast.parse(code)
    fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef))
    mapping = {fn.name: "routine_x"}
    for arg in fn.args.args:
        mapping[arg.arg] = "value_" + str(len(mapping))

    class Rename(ast.NodeTransformer):
        def visit_Name(self, node):
            node.id = mapping.get(node.id, node.id)
            return node

        def visit_FunctionDef(self, node):
            node.name = mapping.get(node.name, node.name)
            return self.generic_visit(node)

        def visit_arg(self, node):
            node.arg = mapping.get(node.arg, node.arg)
            return node

        def visit_Call(self, node):
            if isinstance(node.func, ast.Name) and node.func.id == fn.name:
                for k in node.keywords:
                    k.arg = mapping.get(k.arg, k.arg)
            return self.generic_visit(node)

    def rewrite(s):
        return ast.unparse(Rename().visit(ast.parse(s)))

    return rewrite(code), [rewrite(s) for s in tests]


def choose(row, seed):
    source = ast.unparse(ast.parse(row["code"]))
    if (
        len(source) > 1200
        or len([n for n in ast.parse(source).body if isinstance(n, ast.FunctionDef)]) != 1
    ):
        return []
    choices = variants(source, True)
    random.Random(f"{seed}/{row['task_id']}").shuffle(choices)
    return choices[:8]
