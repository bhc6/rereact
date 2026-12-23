"""Summarize sealed development reruns without publishing prompts or generated code."""
import argparse
import hashlib
import json
from pathlib import Path

from examples.runtime_metrics import compare


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read(path):
    return json.loads(path.read_bytes())


def checked(root):
    seal = read(root / "seal.json")
    for name in ("protocol", "events"):
        if seal[name] != sha(root / (name + (".jsonl" if name == "events" else ".json"))):
            raise ValueError(f"Seal mismatch in {root.name}")
    return seal


def tools(root):
    protocols, trials, seals = [], [], {}
    for mode in ("no-recursion", "zero-domain"):
        folder = root / mode
        seals[mode] = checked(folder)
        protocol = read(folder / "protocol.json")
        if protocol.pop("options") != {"zeroDomain": True, "recursion": mode == "zero-domain"}:
            raise ValueError("Unexpected runtime options")
        if sha(folder / "blind.jsonl") != protocol["blind"]:
            raise ValueError("Blind inputs changed")
        protocols.append(protocol)
        result = read(folder / "summary.json")
        if result["audit"]["events"] != seals[mode]["events"] or result["audit"]["reference_verdicts"] != 440:
            raise ValueError("Score mismatch")
        trials.append(result["trials"])
    if protocols[0] != protocols[1]:
        raise ValueError("Protocol drift")
    groups = {}
    for name, size in (("multiple", 200), ("irrelevance", 240)):
        paired = []
        for disabled, enabled in zip(trials[0][name], trials[1][name], strict=True):
            if any(disabled[key] != enabled[key] for key in ("id", "public", "rereact-local")):
                raise ValueError("Unpaired reference or native outcome")
            paired.append(dict(id=enabled["id"], public=enabled["public"], native=enabled["rereact-local"],
                               disabled=disabled["rereact"], enabled=enabled["rereact"]))
        if len({row["id"] for row in paired}) != size or len(paired) != size:
            raise ValueError("Invalid category size")
        groups[name] = dict(count=size, correct={arm: sum(row[arm] for row in paired)
                                                for arm in ("public", "native", "disabled", "enabled")},
                            comparisons={arm: compare([(row["enabled"], row[arm]) for row in paired])
                                         for arm in ("public", "native", "disabled")})
    return dict(groups=groups, seals=seals, weights=protocols[0]["weights"])


def summary(root):
    bfcl = tools(root)
    code = read(root / "code/report.json")
    protocol = read(root / "code/protocol.json")
    if code["seal"] != checked(root / "code") or protocol["weights"] != bfcl["weights"]:
        raise ValueError("Mismatched code run")
    if len(code.pop("rows")) != 164 * len(protocol["arms"]):
        raise ValueError("Incomplete code result")
    long = read(root / "long/summary.json")
    if long["all"]["n"] != 180:
        raise ValueError("Expected full Short split")
    return dict(bfcl=bfcl, code=code, long_rescore=dict(manifest=long["manifest"], scores=long["all"]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    data = summary(args.root)
    with args.output.open("x", encoding="utf-8") as stream:
        json.dump(data, stream, indent=2, allow_nan=False)
        stream.write("\n")
