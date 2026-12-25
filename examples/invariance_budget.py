"""Apply one answer-blind extractor to the same tasks across three output protocols."""
import json
import re
from collections import Counter, defaultdict
from pathlib import Path

from examples.invariance_data import sha
from examples.invariance_score import decode, paired, read, sealed, transfer_keys


def extract(call, num):
    if call["stop"] == "length":
        return "truncated", None
    pattern = r"\b[A-D]\b" if num else r"\b[0-9]{4}\b"
    found = set(re.findall(pattern, call["reply"]))
    if len(found) > 1:
        return "ambiguous", None
    if not found or (num and next(iter(found)) not in "ABCD"[:num]):
        return "missing", None
    return "unique", found.pop()


def measure(trials, public, gold):
    groups = defaultdict(list)
    arms = ("flat", "flip" if public else "split")
    for t, answer, calls in trials:
        if not public and "-test-" not in t["id"]:
            continue
        size = len(answer) if public else 0
        entry = {}
        for name in arms:
            c = calls[name]
            state, v = extract(c, size)
            hit = decode(v, answer) in gold[t["id"]] if public else v == answer["value"]
            strict = decode(c["reply"], answer) in gold[t["id"]] if public else c["reply"] == answer["value"]
            entry[name] = (state, hit, strict, c["tokens"] + (calls["key"]["tokens"] if name == "split" else 0))
        family = t["id"].split("/")[0].split("-")[0]
        groups[family].append(entry)
    out = {}
    for family, rows in groups.items():
        detail = {}
        both_valid = [r for r in rows if all(r[k][0] == "unique" for k in arms)]
        for a in arms:
            values = [r[a][1] for r in rows]
            detail[a] = dict(states=dict(Counter(r[a][0] for r in rows)), correct=sum(values),
                             strict=sum(r[a][2] for r in rows), tokens=sum(r[a][3] for r in rows),
                             conditional=sum(r[a][1] for r in both_valid))
        def outcomes(arm, rows=rows):
            v = [r[arm][1] for r in rows]
            return v if public else [a and b for a, b in zip(v[::2], v[1::2], strict=True)]
        out[family] = dict(detail=detail, valid_pairs=len(both_valid),
                           second_vs_first=paired(outcomes(arms[1]), outcomes(arms[0])))
    return out


def main(root):
    output = {}
    for public in (False, True):
        stem = "invariance-transfer-" if public else "invariance-"
        gold = transfer_keys() if public else {}
        trials = {}
        for suffix in ("a", "c", "long"):
            folder = root / (stem + suffix)
            if suffix != "a":
                assert read(folder, "registration.json")["source"] == sha(root / (stem + "a") / "registration.json")
            trials[suffix] = list(sealed(folder, public))
            output[folder.name] = measure(trials[suffix], public, gold)
            if suffix == "long":
                output[folder.name]["seal"] = read(folder, "seal.json")
                all_calls = [c for _, _, calls in trials[suffix] for c in calls.values()]
                output[folder.name]["usage"] = dict(calls=len(all_calls), tokens=sum(c["tokens"] for c in all_calls),
                                                   ms=sum(c["ms"] for c in all_calls))
        for base, constrained, long in zip(*trials.values(), strict=True):
            for k in ("flat", "flip" if public else "key"):
                assert base[2][k]["hash"] == constrained[2][k]["hash"] == long[2][k]["hash"]
    print(json.dumps(output, sort_keys=True, indent=2))


if __name__ == "__main__":
    main(Path("results"))
