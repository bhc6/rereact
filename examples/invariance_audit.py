"""Exploratory paired-question and label controls on the sealed runs."""
import json
import re
from collections import Counter
from pathlib import Path

from examples.invariance_budget import extract
from examples.invariance_data import DOMAINS
from examples.invariance_score import decode, paired, sealed, transfer_keys


def table_values(task, call):
    allowed = {s.split(" = ")[1] for s in task["table"].splitlines()}
    found = [v for v in re.findall(r"\b[0-9]{4}\b", call["reply"]) if v in allowed]
    if call["stop"] != "stop" or not found:
        return dict(first=None, last=None, unique=None)
    return dict(first=found[0], last=found[-1], unique=found[0] if len(set(found)) == 1 else None)


def recovery(rows):
    predictions = [table_values(t, c["flat"]) for t, _, c in rows]
    gold = [y["value"] for _, y, _ in rows]
    result = {}
    for k in ("first", "last", "unique"):
        answers = [p[k] for p in predictions]
        hits = [a == y for a, y in zip(answers, gold, strict=True)]
        result[k] = dict(correct=sum(hits), missing=answers.count(None),
                         both=sum(a and b for a, b in zip(hits[::2], hits[1::2], strict=True)))
    return result


def alignment(pairs):
    """Swapping the two predictions preserves their marginal distribution exactly."""
    aligned, swapped = [], []
    changes = same = 0
    for (a, b), (x, y) in pairs:
        assert x != y
        if a is not None and b is not None:
            changes += a != b
            same += a == b
        aligned.append(a == x and b == y)
        swapped.append(a == y and b == x)
    return dict(changes=changes, same=same, aligned=sum(aligned), swapped=sum(swapped),
                test=paired(aligned, swapped))


def questions(rows, arm, parsed=False):
    key = arm in ("key", "fullKey")
    pairs = []
    for a, b in zip(rows[::2], rows[1::2], strict=True):
        assert a[0]["id"][:-1] == b[0]["id"][:-1]
        calls = [r[2][arm] for r in (a, b)]
        gold = [r[1]["key" if key else "value"] for r in (a, b)]
        pred = [extract(c, 4 if key else 0)[1] if parsed else c["reply"] for c in calls]
        pairs.append((pred, gold))
    return alignment(pairs)


def labels(rows, gold):
    counts = Counter()
    for task, order, calls in rows:
        raw = {k: calls[k]["reply"] for k in ("flat", "flip", "rename", "both")}
        choices = {k: decode(v, order, k in ("rename", "both")) for k, v in raw.items()}
        assert None not in choices.values()
        counts["n"] += 1
        counts["fixed_letter"] += len(set(raw.values())) == 1
        counts["fixed_candidate"] += len(set(choices.values())) == 1
        if choices["flat"] == choices["flip"]:
            counts["stable"] += 1
            counts["stable_but_rename_changes"] += choices["flat"] != choices["rename"]
            counts["stable_wrong"] += choices["flat"] not in gold[task["id"]]
    return dict(counts)


def protocols(batches, gold):
    scores = []
    for batch in batches:
        values = []
        for t, order, calls in batch:
            answers = [decode(extract(calls[k], len(order))[1], order) for k in ("flat", "flip")]
            values.append([a in gold[t["id"]] for a in answers])
        scores.append(values)
    short, long, constrained = scores
    original = [[x for x, _ in v] for v in scores]
    prefix = Counter()
    for (t, order, short_calls), (_, _, long_calls) in zip(*batches[:2], strict=True):
        a, b = short_calls["flat"], long_calls["flat"]
        if a["stop"] != "length":
            continue
        # Diagnostic only. Preserve the original stop flag in the sealed record.
        v = extract(dict(a, stop="stop"), len(order))[1]
        w = extract(b, len(order))[1]
        prefix["truncated"] += 1
        prefix["unique"] += v is not None
        prefix["same_id"] += v is not None and v == w
        prefix["correct"] += decode(v, order) in gold[t["id"]]
        prefix["already_correct"] += v == w and decode(v, order) in gold[t["id"]]
        prefix["long_correct"] += decode(w, order) in gold[t["id"]]
    return dict(both=[sum(a and b for a, b in v) for v in (short, long, constrained)],
                prefix=prefix,
                long_vs_short=paired(original[1], original[0]),
                long_vs_constrained=paired(original[1], original[2]),
                long_vs_reverse=paired(original[1], [b for _, b in long]))


def main():
    out = {}
    for suffix in ("a", "long", "c"):
        data = [r for r in sealed(Path("results/invariance-" + suffix)) if "-test-" in r[0]["id"]]
        arms = ["key", "flat", "split"]
        if suffix == "c":
            arms.extend(["fullKey", "digits", "splitDigits"])
        out[suffix] = {}
        for family in (*DOMAINS, "pooled"):
            rows = [r for r in data if family == "pooled" or r[0]["id"].startswith(family + "-")]
            out[suffix][family] = {k: questions(rows, k, suffix != "c") for k in arms}
            out[suffix][family]["recovery"] = recovery(rows)
    transfer = list(sealed(Path("results/invariance-transfer-c"), True))
    gold = transfer_keys()
    out["labels"] = {d: labels([r for r in transfer if r[0]["id"].startswith(d + "/")], gold)
                     for d in ("bfcl", "long", "js")}
    batches = [list(sealed(Path("results/invariance-transfer-" + suffix), True))
               for suffix in ("a", "long")] + [transfer]
    for a, b, c in zip(*batches, strict=True):
        assert a[:2] == b[:2] == c[:2]
        for field in ("flat", "flip"):
            assert a[2][field]["hash"] == b[2][field]["hash"] == c[2][field]["hash"]
    out["protocols"] = {d: protocols([[r for r in batch if r[0]["id"].startswith(d + "/")]
                                      for batch in batches], gold) for d in ("bfcl", "long", "js")}
    print(json.dumps(out, sort_keys=True, indent=2))


if __name__ == "__main__":
    main()
