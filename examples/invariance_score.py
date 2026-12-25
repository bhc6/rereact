"""Audit sealed predictions; all features used by a router precede the final answer."""
import argparse
import json
import re
from collections import Counter
from pathlib import Path

import numpy as np
from scipy.optimize import minimize
from scipy.special import expit
from scipy.stats import binomtest

from examples.invariance_data import DOMAINS, KEYS, PLAN, corpus, sha
from examples.invariance_transfer import LABELS, ROOT, SOURCES, items, lines


def read(folder, name):
    return json.loads((folder / name).read_bytes())


def sealed(folder, transfer=False):
    reg = read(folder, "registration.json")
    seal = read(folder, "seal.json")
    assert sha(folder / "registration.json") == seal["registration"]
    assert sha(folder / "events.jsonl") == seal["events"]
    assert sha(folder / "input.json") == reg["input"]
    for f, h in reg["files"].items():
        assert sha(f) == h, f
    if transfer:
        for f, h in {**SOURCES, **LABELS}.items():
            assert sha(ROOT / f) == h, f
    data = list(items() if transfer else corpus())
    assert read(folder, "input.json") == [t for t, _ in data]
    events = list(map(json.loads, (folder / "events.jsonl").read_bytes().splitlines()))
    assert len(data) == len(events) == len({e["id"] for e in events})
    for (t, label), e in zip(data, events, strict=True):
        assert t["id"] == e["id"] and e["registration"] == seal["registration"]
        assert all(c["stop"] in ("stop", "length") for c in e["calls"].values())
        yield t, label, e["calls"]


def paired(a, b):
    diff = np.asarray(a, dtype=int) - np.asarray(b, dtype=int)
    wins, losses = int(sum(diff > 0)), int(sum(diff < 0))
    rng = np.random.default_rng(981)
    ci = np.quantile(rng.choice(diff, (10000, len(diff))).mean(axis=1), [0.025, 0.975])
    n = wins + losses
    return dict(n=len(diff), wins=wins, losses=losses, p=binomtest(wins, n).pvalue if n else 1,
                delta=float(diff.mean()), ci=ci.tolist())


def vote(a, b, c):
    return b if b == c else a


def costs(rows, arms):
    return {k: {m: sum(row["calls"][name][m] for row in rows for name in names)
                for m in ("tokens", "ms")} for k, names in arms.items()}


def model(train, test, n):
    subset = [r for r in train if r["hit"]["flat"] != r["hit"]["split"]]
    y = np.array([r["hit"]["split"] for r in subset], dtype=float)
    if len(set(y)) < 2:
        return np.full(len(test), bool(len(y) and y[0]))
    x = np.array([r["features"][:n] for r in subset], dtype=float)
    mu, scale = x.mean(0), x.std(0)
    scale[scale == 0] = 1
    x = (x - mu) / scale

    def loss(w):
        z = x @ w[1:] + w[0]
        d = expit(z) - y
        return (np.logaddexp(0, z) - y*z).sum() + w[1:] @ w[1:] / 2, np.r_[d.sum(), x.T @ d + w[1:]]
    fit = minimize(loss, np.zeros(n+1), jac=True, method="L-BFGS-B")
    assert fit.success
    xt = np.array([r["features"][:n] for r in test], dtype=float)
    return ((xt - mu) / scale) @ fit.x[1:] + fit.x[0] >= 0


def synthetic_row(t, label, calls):
    r = {name: a["reply"] for name, a in calls.items()}
    key, flip = r["key"], r["flip"]
    valid = [r[k] in KEYS and calls[k]["stop"] == "stop" for k in ("key", "flip")]
    legal = all(valid)
    agree = legal and key == flip
    join = dict(s.split(" = ") for s in t["table"].splitlines())
    target = label["value"]
    hit = {k: v == target for k, v in r.items()}
    hit.update(key=key == label["key"], flip=flip == label["key"],
               gate=hit["split"] if agree else hit["flat"], valid=hit["split"] if legal else hit["flat"],
               join=join.get(key) == target, oracle=hit["flat"] or hit["split"],
               vote=vote(r["flat"], r["permuted"], r["sample"]) == target)
    for k in ("flat", "split"):
        hit[k + "_extract"] = set(re.findall(r"\b[0-9]{4}\b", r[k])) == {target}
    domain, phase, _ = t["id"].split("-")
    return dict(domain=domain, phase=phase, uid=t["id"], calls=calls, hit=hit, agree=agree, legal=legal,
                features=[calls["key"]["chars"], *valid, calls["key"]["stop"] == "length",
                          calls["flip"]["stop"] == "length", agree])


def synth_summary(rows):
    assert all(x["uid"][:-1] == y["uid"][:-1] for x, y in zip(rows[::2], rows[1::2], strict=True))
    hits = {k: [r["hit"][k] for r in rows] for k in rows[0]["hit"]}
    groups = {k: [a and b for a, b in zip(v[::2], v[1::2], strict=True)] for k, v in hits.items()}
    stats = {}
    for label, selected in (("stable", lambda r: r["agree"]), ("unstable", lambda r: r["legal"] and not r["agree"]),
                            ("invalid", lambda r: not r["legal"])):
        subset = [r for r in rows if selected(r)]
        stats[label] = dict(n=len(subset), **{k: sum(int(r["hit"][k]) for r in subset)
                                               for k in ("key", "flat", "split")})
    return dict(queries={k: int(sum(v)) for k, v in hits.items()}, both={k: int(sum(v)) for k, v in groups.items()},
                random_expected=matched(rows, "split", "flat"),
                paired={k: paired(groups[a], groups[b]) for k, a, b in [
                    ("primary", "gate", "valid"), ("vs_flat", "gate", "flat"), ("vs_split", "gate", "split"),
                    ("replay", "replay", "sham"), ("increment", "learn", "format"),
                    ("transfer", "loo", "loo_format")]}, strata=stats,
                costs=costs(rows, dict(flat=["flat"], split=["key", "split"], gate=["key", "flip", "flat", "split"],
                                       vote=["flat", "sample", "permuted"], replay=["replay"], sham=["sham"])))


def synthetic(folder):
    rows = [synthetic_row(*r) for r in sealed(folder)]
    train = [r for r in rows if r["phase"] == "dev"]
    test = [r for r in rows if r["phase"] == "test"]
    assert len(test) == PLAN["test"] * 6
    output = {}
    for d in DOMAINS:
        subset = [r for r in test if r["domain"] == d]
        for method, n in [("length", 1), ("format", 5), ("learn", 6), ("loo_format", 5), ("loo", 6)]:
            fit = [r for r in train if not method.startswith("loo") or r["domain"] != d]
            for r, use in zip(subset, model(fit, subset, n), strict=True):
                r["hit"][method] = r["hit"]["split" if use else "flat"]
        output[d] = synth_summary(subset)
    output["pooled"] = synth_summary(test)
    return output


def transfer_keys():
    targets = {}
    gold = {r["id"]: next(iter(r["ground_truth"][0])) for r in lines("possible_answer-BFCL_v4_multiple.json")}
    for r in lines("BFCL_v4_multiple.json"):
        names = [f["name"] for f in r["function"]]
        targets["bfcl/" + r["id"]] = {i for i, name in enumerate(names) if name == gold[r["id"]]}
        assert len(targets["bfcl/" + r["id"]]) == 1
    for r in json.loads((ROOT / "continuation-longbench-data.json").read_bytes()):
        if r["length"] == "short":
            targets["long/" + r["_id"]] = {"ABCD".index(r["answer"])}
    report = read(ROOT, "public-ablation-1/code/report.json")
    for k, value in report["seal"].items():
        assert sha(ROOT / "public-ablation-1/code" / (k + (".jsonl" if k == "events" else ".json"))) == value
    js = {(r["id"], r["arm"]): r["delivered"] for r in report["rows"]}
    for i in range(164):
        targets[f"js/{i}"] = {j for j, a in enumerate(("repeat", "masked")) if js[f"JavaScript/{i}", a]}
    return targets


def decode(raw, order, rotate=False):
    legal = KEYS[:len(order)]
    if raw not in legal:
        return None
    return order[(legal.index(raw) - int(rotate)) % len(order)]


def transfer_row(t, order, calls, correct):
    selected = {name: decode(c["reply"], order, name in ("both", "rename")) for name, c in calls.items()}
    a, b = selected["flat"], selected["flip"]
    legal = a is not None and b is not None
    agree = legal and a == b
    hit = {name: v in correct for name, v in selected.items()}
    hit.update(valid=hit["flat" if legal else "rich"], gate=hit["flat" if agree else "rich"],
               vote=vote(a, b, selected["sample"]) in correct, oracle=hit["flat"] or hit["rich"],
               all_four=all(hit[k] for k in ("flat", "flip", "rename", "both")))
    if t["id"].startswith("js/"):
        hit.update(masked=1 in correct, repeat=0 in correct)
    flags = dict(legal=legal, stable=agree, reversed_correct=hit["flip"] and hit["flat"],
                 label_stable=a is not None and a == selected["rename"],
                 all_stable=agree and a == selected["rename"] == selected["both"],
                 invalid=a is None, reachable=bool(correct))
    return dict(hit=hit, legal=legal, agree=agree, flags=flags, calls=calls, uniform=len(correct)/len(order))


def matched(rows, base, fallback):
    # Expected number correct for a uniformly random subset of legal queries of identical size.
    legal = [r for r in rows if r["legal"]]
    freq = sum(r["agree"] for r in legal)/len(legal) if legal else 0
    return sum((freq*r["hit"][base] + (1-freq)*r["hit"][fallback]) if r["legal"] else r["hit"][fallback]
               for r in rows)


def transfer(folder):
    data = list(sealed(folder, True))
    labels = transfer_keys()
    results = {}
    for d in ("bfcl", "long", "js"):
        rows = [transfer_row(t, order, calls, labels[t["id"]]) for t, order, calls in data
                if t["id"].startswith(d + "/")]
        hits = {k: [r["hit"][k] for r in rows] for k in rows[0]["hit"]}
        results[d] = dict(correct={k: sum(v) for k, v in hits.items()},
                          flags=dict(sum((Counter(r["flags"]) for r in rows), Counter())),
                          primary=paired(hits["gate"], hits["valid"]),
                          random_expected=matched(rows, "flat", "rich"),
                          uniform_expected=sum(r["uniform"] for r in rows),
                          strata={name: dict(n=len(group), flat=sum(r["hit"]["flat"] for r in group),
                                             rich=sum(r["hit"]["rich"] for r in group))
                                  for name, group in [("stable", [r for r in rows if r["agree"]]),
                                                      ("unstable", [r for r in rows if r["legal"] and not r["agree"]]),
                                                      ("invalid", [r for r in rows if not r["legal"]])]},
                          costs=costs(rows, dict(flat=["flat"], rich=["rich"], gate=["flat", "flip", "rich"],
                                                 vote=["flat", "flip", "sample"])))
    adj = 0
    for i, item in enumerate(sorted(results.values(), key=lambda x: x["primary"]["p"])):
        adj = max(adj, min(1, (3-i)*item["primary"]["p"]))
        item["primary"]["holm"] = adj
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("folder", type=Path)
    parser.add_argument("--transfer", action="store_true")
    args = parser.parse_args()
    print(json.dumps((transfer if args.transfer else synthetic)(args.folder), indent=2))
