"""Check if the chosen BFCL ID and a uniquely mentioned name refer to the same function."""
import json
import re
from collections import Counter
from pathlib import Path

from examples.invariance_budget import extract
from examples.invariance_score import decode, sealed, transfer_keys


def mentioned(text, names, order):
    matches = [i for i, name in enumerate(names)
               if re.search(r"(?<![\w.])" + re.escape(name) + r"(?!\w|\.\w)", text)]
    return order[matches[0]] if len(matches) == 1 else None


def main():
    gold = transfer_keys()
    counts = Counter()
    for (task, order, base), (other, permutation, extra) in zip(
        sealed(Path("results/invariance-transfer-long"), True),
        sealed(Path("results/invariance-transfer-rotation"), True), strict=True
    ):
        assert task == other and order == permutation
        if not task["id"].startswith("bfcl/"):
            continue
        names = [s.split(" — ", 1)[0] for s in task["choices"]]
        calls = base | extra
        verified = []
        for k in ("flat", "flip", "rename", "both"):
            letter = extract(calls[k], len(order))[1]
            pick = decode(letter, order, k in ("rename", "both"))
            name = mentioned(calls[k]["reply"], names, order)
            valid = pick is not None and name == pick
            correct = pick in gold[task["id"]]
            counts[k + "_correct"] += correct
            counts[k + "_corroborated"] += valid
            counts[k + "_conflict"] += pick is not None and name is not None and pick != name
            counts[k + "_corroborated_correct"] += valid and correct
            verified.append(valid and correct)
        counts["all_corroborated_correct"] += all(verified)
        counts["n"] += 1
    print(json.dumps(counts, indent=2))


if __name__ == "__main__":
    main()
