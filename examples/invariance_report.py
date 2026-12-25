"""Generate a public aggregate report from the four sealed studies, without source records."""
import argparse
import json
from pathlib import Path

from examples.invariance_data import DOMAINS, sha
from examples.invariance_score import costs, paired, read, sealed, synthetic, transfer


def compare(free, constrained, public=False):
    assert read(constrained, "registration.json")["source"] == sha(free / "registration.json")
    first, second = list(sealed(free, public)), list(sealed(constrained, public))
    extra = []
    total = {}
    for folder in [free, constrained]:
        calls = [c for e in map(json.loads, (folder / "events.jsonl").read_bytes().splitlines())
                 for c in e["calls"].values()]
        total[folder.name] = dict(seal=read(folder, "seal.json"), count=len(calls),
                                  tokens=sum(x["tokens"] for x in calls), ms=sum(x["ms"] for x in calls),
                                  truncated=sum(x["stop"] == "length" for x in calls))
    for (t, y, a), (u, z, b) in zip(first, second, strict=True):
        assert t == u and y == z
        for k in a:
            if k != "split":
                assert a[k]["hash"] == b[k]["hash"]
        if public or "-test-" not in t["id"]:
            continue
        hit = {k: v["reply"] == y["key" if k in ("key", "flip", "fullKey", "fullFlip") else "value"]
               for k, v in b.items()}
        hit["stableFull"] = hit["fullKey"] and hit["fullFlip"]
        hit["stableKey"] = hit["key"] and hit["flip"]
        for k, v in b.items():
            if k in ("key", "flip", "fullKey", "fullFlip"):
                assert v["reply"] in list("ABCD")
            elif k not in ("digits", "splitDigits"):
                assert v["reply"] in [line.split(" = ")[1] for line in t["table"].splitlines()]
        extra.append(dict(domain=t["id"].split("-")[0], calls=b, hit=hit))
    out = {}
    if not public:
        for d in (*DOMAINS, "pooled"):
            rows = [r for r in extra if d == "pooled" or r["domain"] == d]
            h = {k: [r["hit"][k] for r in rows] for k in rows[0]["hit"]}
            both = {k: [a and b for a, b in zip(v[::2], v[1::2], strict=True)] for k, v in h.items()}
            out[d] = dict(queries={k: sum(v) for k, v in h.items()}, both={k: sum(v) for k, v in both.items()},
                          tests={name: paired(both[k], both[later]) for name, k, later in [
                              ("reduction", "key", "fullKey"), ("stable", "stableKey", "stableFull"),
                              ("digits", "splitDigits", "digits"), ("menu", "split", "flat"),
                              ("offload", "key", "split"), ("menu_vs_digits", "flat", "digits")]},
                          costs=costs(rows, {k: [k] for k in ("key", "fullKey", "digits", "splitDigits")}))
    return total, out


def main(root):
    synth, study = {}, {}
    totals = {}
    for public, target in [(False, synth), (True, study)]:
        stem = "invariance-transfer-" if public else "invariance-"
        a, c = (root / (stem + v) for v in ("a", "c"))
        counts, diagnostic = compare(a, c, public)
        totals.update(counts)
        for name, folder in (("free", a), ("constrained", c)):
            result = (transfer if public else synthetic)(folder)
            if not public and name == "constrained":
                # The common scorer expects numeric answers for extra fields. Use the key-aware comparison above.
                for summary in result.values():
                    for column in ("both", "queries"):
                        for key in ("fullKey", "fullFlip"):
                            del summary[column][key]
            target[name] = result
        if diagnostic:
            target["diagnostic"] = diagnostic
    print(json.dumps(dict(totals=totals, synthetic=synth, transfer=study), indent=2, sort_keys=True))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    main(parser.parse_args().root)
