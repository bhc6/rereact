"""Paired CPU generation probe for the isolated scaling_train adapter."""
import argparse
import ast
import hashlib
import json
import operator
import os
import random
import re
from contextlib import nullcontext
from pathlib import Path

from examples.scaling_study import paired, write

FAMILIES = ("same", "reworded", "quadratic")
ATTEMPTS = 4
SEED = 60191
OPERATORS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul}


def cases(previous):
    pool = [(factor, bias) for factor in range(2, 10) for bias in range(1, 17)
            if f"{factor} * x + {bias}" not in previous]
    coefficients = random.Random(SEED).sample(pool, 16)
    for family in FAMILIES:
        for index, (factor, bias) in enumerate(coefficients):
            name = f"f{68000 + index}"
            prompt = f"Replace the faulty return expression of def {name}(x): return x. Output only the expression."
            if family == "reworded":
                prompt = f"Fix {name}(x). The current body is return x. Write just the new expression in x."

            def target(value, factor=factor, family=family, bias=bias):
                return factor * (value * value if family == "quadratic" else value) + bias

            examples = [f"assert {name}({value}) == {target(value)}" for value in (0, 1, 4)]
            hidden = [(value, target(value)) for value in (-12, -3, -1, 2, 7, 13, 29)]
            yield dict(id=f"{family}-{index}", family=family, prompt="\n".join([prompt, *examples])), hidden


def assess(text, hidden):
    def interpret(node, value):
        if isinstance(node, ast.Name) and node.id == "x":
            return value
        if isinstance(node, ast.Constant) and type(node.value) is int and abs(node.value) <= 1000:
            return node.value
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            return -interpret(node.operand, value)
        if isinstance(node, ast.BinOp) and type(node.op) in OPERATORS:
            return OPERATORS[type(node.op)](interpret(node.left, value), interpret(node.right, value))
        if (isinstance(node, ast.BinOp) and isinstance(node.op, ast.Pow) and
                isinstance(node.right, ast.Constant) and type(node.right.value) is int and node.right.value == 2
                and isinstance(node.left, ast.Name)):
            return interpret(node.left, value) ** 2
        raise ValueError("Unsupported expression")

    expression = text.strip()
    if not 0 < len(expression) <= 128 or not re.fullmatch(r"[0-9x()*+ \t-]+", expression):
        return None
    try:
        tree = ast.parse(expression, mode="eval").body
        if len(list(ast.walk(tree))) > 40:
            return None
        return all(interpret(tree, value) == expected for value, expected in hidden)
    except (SyntaxError, ValueError):
        return None


def summarize(tasks, answers):
    report = {}
    for family in FAMILIES:
        rows = []
        for item, hidden in tasks:
            if item["family"] != family:
                continue
            row = {}
            for arm in ("base", "adapter"):
                candidates = answers[arm][item["id"]]
                if len(candidates) != ATTEMPTS:
                    raise ValueError("Incomplete generation")
                scores = [assess(candidate, hidden) for candidate in candidates]
                row[arm] = dict(parsed=scores[0] is not None, passed=scores[0] is True,
                                covered=any(scores), unique=len(set(candidates)))
            rows.append(row)
        report[family] = {"count": len(rows), "greedy": paired(rows, "adapter", "base")}
        for arm in ("base", "adapter"):
            report[family][arm] = {field: sum(row[arm][field] for row in rows) for field in rows[0][arm]}
    return report


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def run(base, training, out):
    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    os.environ["HF_HUB_OFFLINE"] = "1"
    import peft
    import torch
    import transformers

    from examples.scaling_train import pairs

    torch.set_num_threads(2)
    torch.manual_seed(SEED)
    trainer = Path(__file__).with_name("scaling_train.py")
    loss = json.loads((training / "loss.json").read_bytes())
    if digest(trainer) != loss["script"] or (loss["train"], loss["evaluation"]) != (24, 8):
        raise ValueError("Unexpected training split")
    previous = {answer for _, answer in [*pairs(17, 24), *pairs(99, 8)]}
    tasks = list(cases(previous))
    out.mkdir()
    public = [item for item, _ in tasks]
    write(out / "public.json", public)
    files = [Path(__file__), trainer, training / "loss.json", out / "public.json",
             *base.glob("*.json"), *base.glob("*.safetensors"), *training.glob("adapter/adapter*.*")]
    write(out / "registration.json", dict(files={str(path): digest(path) for path in files},
          seed=SEED, attempts=ATTEMPTS, torch=torch.__version__, peft=peft.__version__,
          transformers=transformers.__version__, device="cpu", dtype="float32"))
    tokenizer = transformers.AutoTokenizer.from_pretrained(base, local_files_only=True, padding_side="left")
    model = transformers.AutoModelForCausalLM.from_pretrained(base, local_files_only=True, dtype=torch.float32)
    model = peft.PeftModel.from_pretrained(model, training / "adapter", local_files_only=True).eval()
    answers = {}
    with torch.inference_mode():
        for arm in ("base", "adapter"):
            answers[arm] = {item["id"]: [] for item in public}
            with model.disable_adapter() if arm == "base" else nullcontext():
                for start in range(0, len(public), 8):
                    batch = public[start:start + 8]
                    texts = [tokenizer.apply_chat_template([{"role": "user", "content": item["prompt"]}],
                             tokenize=False, add_generation_prompt=True, enable_thinking=False) for item in batch]
                    inputs = tokenizer(texts, return_tensors="pt", padding=True, add_special_tokens=False)
                    for attempt in range(ATTEMPTS):
                        torch.manual_seed(SEED + start * ATTEMPTS + attempt)
                        config = dict(do_sample=True, temperature=0.8, top_p=0.95) if attempt else dict(do_sample=False)
                        outputs = model.generate(**inputs, max_new_tokens=24, pad_token_id=tokenizer.pad_token_id,
                                                 **config)
                        texts = tokenizer.batch_decode(outputs[:, inputs.input_ids.shape[1]:], skip_special_tokens=True)
                        for item, text in zip(batch, texts, strict=True):
                            answers[arm][item["id"]].append(text.strip())
                    print(arm, start + len(batch), flush=True)
    predictions = out / "predictions.json"
    write(predictions, answers)
    write(out / "seal.json", dict(registration=digest(out / "registration.json"), predictions=digest(predictions)))
    report = summarize(tasks, json.loads(predictions.read_bytes()))
    write(out / "report.json", report)
    print(report)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ("base", "training", "out"):
        parser.add_argument(argument, type=Path)
    run(**vars(parser.parse_args()))
