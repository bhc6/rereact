"""Counterfactual pairs for the order and routing study. Keep labels out of the run directory."""
import argparse
import hashlib
import json
import random
from pathlib import Path

MODEL = "results/local-llm/Qwen3-0.6B-Q8_0.gguf"
FILES = ["examples/invariance_data.py", "examples/invariance_run.mjs", "native/local.mjs",
         "results/local-llm/package-lock.json", MODEL]
DOMAINS = ("lookup", "updates", "tools")
KEYS = list("ABCD")
PLAN = {
    "seed": 251228, "limit": 24, "temperature": 0, "dev": 24, "test": 64,
    "primary": "Both queries exact per held-out cluster. Agreement gate vs valid-only gate. "
               "Both get key, reversed key, flat, split. Choose split iff both keys are legal "
               "and (agreement arm only) equal, otherwise flat. Two-sided exact McNemar pooled.",
    "secondary": "Fixed flat/split, deterministic join, 3-vote direct, matched-rate random, "
                 "oracle selection, full mapping replay vs same-length distractor, strict vs extracted. "
                 "Cluster bootstrap and per family estimates. No exclusions. No label access during generation.",
    "cost": "Same four generated calls for gate ablations. Also report minimal standalone calls, actual tokens/ms. "
            "No padding. Other comparisons are not token matched.",
    "learned": "Fit L2 logistic regression (C=1, standardized) on dev non-ties, split win vs flat win. "
               "Length only, add two validity and truncation bits, then agreement. Fixed threshold 0.5. "
               "Test on unseen templates, also leave each family out of training.",
}


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def pairs(domain, phase, index):
    uid = f"{domain}-{phase}-{index}"
    g = random.Random(f"{PLAN['seed']}/{uid}")
    test = phase == "test"
    keys = g.sample(KEYS, 4)
    values = g.sample(range(1000, 10000), 4)
    names = g.sample(("Iris Vera John Ravi Hana Omar Tess Eric" if test else
                      "Nora Mina Fred Theo Luca Leon Rose Ella").split(), 4)
    if domain == "lookup":
        rows = [f"{n} -> slot {k}" if test else f"Client {n} uses {k}." for n, k in zip(names, keys, strict=True)]
        asks = [(f"Find the slot for {n}." if test else f"Which slot does {n} use?", k)
                for n, k in zip(names, keys, strict=True)]
    elif domain == "updates":
        rows, asks = [], []
        for j, n in enumerate(names):
            old = keys[(j + 1) % 4]
            later = g.randrange(10, 29)
            for day, k in [(later - 7, old), (later, keys[j])]:
                rows.append(f"2025-03-{day:02d} {n}: My locker is {k}." if test else
                            f"Day {day}, {n} chose locker {k}.")
            asks.append((f"Use the latest date. Which locker belongs to {n}?", keys[j]))
    else:
        actions = ["archive", "restore"] if test else ["create", "delete"]
        types = ["invoice", "account"] if test else ["file", "folder"]
        rows, asks = [], []
        for k, (a, t) in zip(keys, [(a, t) for a in actions for t in types], strict=True):
            rows.append(f"{k}: {t}.{a}()" if test else f"Tool {k} can {a} a {t}.")
            asks.append((f"Pick the tool to {a} the {t}.", k))
    g.shuffle(rows)
    # Control differs in object names or actions, preserving line lengths and key distribution.
    def substitute(row):
        for n in names:
            row = row.replace(n, "Z" * len(n))
        for word in ("archive", "restore", "create", "delete", "invoice", "account", "file", "folder"):
            row = row.replace(word, "z" * len(word))
        return row
    filler = [substitute(row) for row in rows]
    table = dict(zip(KEYS, values, strict=True))
    order = g.sample(KEYS, 4)
    text = "\n".join(f"{k} = {table[k]}" for k in order)
    for q, (ask, key) in enumerate(g.sample(asks, 2)):
        yield dict(id=f"{uid}/{q}", rows=rows, filler=filler, ask=ask, table=text), dict(key=key, value=str(table[key]))


def corpus():
    for d in DOMAINS:
        for phase in ("dev", "test"):
            for i in range(PLAN[phase]):
                yield from pairs(d, phase, i)


def prepare(out):
    out.mkdir()
    items = [task for task, _ in corpus()]
    assert len({t["id"] for t in items}) == len(items)
    path = out / "input.json"
    path.write_text(json.dumps(items), encoding="utf8")
    reg = dict(**PLAN, input=sha(path), files={name: sha(name) for name in FILES})
    (out / "registration.json").write_text(json.dumps(reg, indent=2), encoding="utf8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    prepare(parser.parse_args().out)
