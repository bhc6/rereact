"""Blind inputs for selection diagnostics on three previously used public datasets."""
import argparse
import json
import random
import re
from pathlib import Path

from examples.invariance_data import FILES, sha

ROOT = Path("results")
SOURCES = {
    "scope-a/run/events.jsonl": "d48cfedf2c746cb22b3776a9d3af84823c145e768080f47fce8ca1c20038548c",
    "fix-docs164/input.jsonl": "292ae2d2250208cba67f9ddafe7c2e77a6784e1b367aa8dfadc1db82fa24862a",
    "continuation-longbench-data.json": "15d61c22d92c96900b3c4948b6aeea218d3214b676a65df48e7b8555604c7fe2",
    "BFCL_v4_multiple.json": "aef168155ebd74b7ac2401198b201343bc7d16d7a3d7e0d4e6d8ee82c6969b2a",
}
LABELS = {
    "public-ablation-1/code/report.json": "8f4387fafd6833838057ccb1868894f8debf3c8aba8f2b2c7ab191e3064b2fe9",
    "possible_answer-BFCL_v4_multiple.json": "244e00ce9395df948bcafc7bee64e8f9c87ef70887587d83cae45b13699f3047",
}
PLAN = {
    "seed": 54167, "limit": 24, "temperature": 0,
    "design": "Development retest only. Permute display order and cyclically rename IDs independently. "
              "Original, reverse, rename, both, sampled original and richer evidence. No oracle in prompts.",
    "primary": "Per dataset, compare rich fallback on invalid original or reversed response vs fallback "
               "also on disagreement; 3 identical calls per policy. Exact paired test, Holm over 3 families.",
    "secondary": "Stable ID vs changed ID, normalized by candidate. Compare matched rate random "
                 "among legal pairs, original, richer alone, 3-way vote, oracle and uniform. Strict single letter.",
    "scope": "200 BFCL name only; 180 LongBench Short lexical excerpts; all 42 different nonempty "
             "repeat/masked JS deliveries from 164 tasks. Not official leaderboard scores.",
}


def lines(name):
    return list(map(json.loads, (ROOT / name).read_bytes().splitlines()))


def selection(uid, question, choices, context="", extra=""):
    order = list(range(len(choices)))
    random.Random(f"{PLAN['seed']}/{uid}").shuffle(order)
    return dict(id=uid, question=question, choices=[choices[i] for i in order], context=context,
                extra=extra), order


def excerpts(question, context):
    def words(s):
        return set(re.findall(r"[a-z0-9]{4,}", s.lower()))
    query = words(question)
    chunks = [context[i:i + 640] for i in range(0, len(context), 640)]
    ranked = sorted(chunks, key=lambda chunk: -len(query & words(chunk)))
    return "\n".join(ranked[:1]), "\n".join(ranked[1:3])


def items():
    for row in lines("BFCL_v4_multiple.json"):
        functions = row["function"]
        choices = [f["name"] + " — " + f["description"] for f in functions]
        extra = "\n".join(f["name"] + ": " + ", ".join(f["parameters"]["properties"])
                          for f in sorted(functions, key=lambda f: f["name"]))
        yield selection("bfcl/" + row["id"], row["question"][0][0]["content"], choices, "", extra)
    for row in json.loads((ROOT / "continuation-longbench-data.json").read_bytes()):
        if row["length"] == "short":
            choices = [row["choice_" + k] for k in "ABCD"]
            yield selection("long/" + row["_id"], row["question"], choices,
                            *excerpts(row["question"], row["context"]))
    sources = lines("fix-docs164/input.jsonl")
    for i, row in enumerate(lines("scope-a/run/events.jsonl")):
        assert row["index"] == i
        result = row["result"]
        selected = result.get("selected", {})
        picks = [selected.get(k) for k in ("repeat", "masked")]
        if not all(picks) or picks[0] == picks[1]:
            continue
        by_hash = {c["hash"]: c for c in result["candidates"].values() if c.get("code")}
        candidates = [by_hash[k] for k in picks]
        choices = [c["code"] for c in candidates]
        source = sources[i]["source"]
        doc, sep, _ = source.partition("*/")
        assert sep
        yield selection(f"js/{i}", "Which implementation meets the documentation?", choices,
                        doc + sep, "Original buggy implementation:\n" + source[len(doc + sep):])


def prepare(out):
    for name, h in SOURCES.items():
        assert sha(ROOT / name) == h
    tasks = [t for t, _ in items()]
    assert len({t["id"] for t in tasks}) == len(tasks) == 422
    out.mkdir()
    path = out / "input.json"
    path.write_text(json.dumps(tasks), encoding="utf8")
    files = [*FILES, "examples/invariance_transfer.py", "examples/invariance_transfer.mjs"]
    reg = dict(**PLAN, input=sha(path), files={name: sha(name) for name in files}, sources=SOURCES, labels=LABELS)
    (out / "registration.json").write_text(json.dumps(reg, indent=2), encoding="utf8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    prepare(parser.parse_args().out)
