"""Check published paired counts, or rebuild a restricted archive from local seals."""

import hashlib
import json
import math
import sys
import zipfile
from pathlib import Path

DOC = Path("docs")
MB = "mbpp-cascade-aggregates.json"
JS = "mutation-aggregates.json"
FILES = [
    "docs/repair-sources.json",
    "examples/repair_snapshot.py",
    "examples/paired_stability.py",
    "docs/paired-stability.json",
    "docs/envelope-aggregates.json",
    "docs/mbpp-cascade.zh.md",
    "docs/mutation-screen.zh.md",
    "docs/mbpp-cascade-aggregates.json",
    "docs/mutation-aggregates.json",
    "examples/mbpp_study.py",
    "examples/mbpp_space.py",
    "examples/mbpp_sandbox.py",
    "examples/mbpp_public.py",
    "examples/mbpp_score.py",
    "examples/mbpp_run.mjs",
    "examples/mbpp_replay.mjs",
    "examples/mbpp_timeout.py",
    "examples/mbpp_audit.py",
    "examples/mutation_space.mjs",
    "examples/mutation_run.mjs",
    "examples/mutation_score.mjs",
    "examples/mutation_order.py",
    "examples/mutation_policy.py",
    "examples/mutation_audit.py",
    "examples/repair_release.py",
    "examples/mutation_space.test.mjs",
    "tests/test_mbpp_study.py",
    "tests/test_mutation_policy.py",
    "tests/test_repair_release.py",
]


def check(report):
    for key in ("original", "twin"):
        group = report[key]
        scores = group["correct"]
        assert set(scores) == {"cascade", "det", "model", "random", "shuffle", "reverse"}
        assert set(group["comparisons"]) == set(scores) - {"cascade"}
        assert set(group["delivered"]) == set(scores)
        for arm, count in scores.items():
            delivered = group["delivered"][arm]
            assert type(count) is type(delivered) is int and 0 <= count <= delivered <= 100
        assert group["costs"]["cascade"]["calls"] == group["routes"] * 4
        assert group["costs"]["model"]["calls"] == 400
        for arm, pair in group["comparisons"].items():
            w, losses = pair["wins"], pair["losses"]
            n = w + losses
            assert type(w) is type(losses) is int
            assert pair["n"] == 100 and min(w, losses) >= 0
            assert w <= scores["cascade"] <= 100 - losses
            assert w - losses == scores["cascade"] - scores[arm]
            assert pair["delta"] == (w - losses) / 100
            p = min(1, 2 * sum(math.comb(n, i) for i in range(min(w, losses) + 1)) / 2**n)
            assert math.isclose(pair["p"], p, rel_tol=1e-12)
    original, twin = (report[k]["comparisons"] for k in ("original", "twin"))
    passed = all(
        original[k]["delta"] >= 0.10
        and original[k]["p"] < 0.05
        and 5 * (twin[k]["wins"] - twin[k]["losses"])
        >= 4 * (original[k]["wins"] - original[k]["losses"])
        for k in ("det", "shuffle", "random")
    )
    assert report["passed"] is passed


def verify_local():
    from examples.invariance_score import read
    from examples.mbpp_audit import audit
    from examples.mutation_order import compare
    from examples.paired_stability import study
    from examples.repair_snapshot import snapshot

    sources = snapshot()
    assert study(sources=sources) == read(DOC, "paired-stability.json")

    for folder, name in (("mbpp-pilot-1", MB), ("mutation-screen-1", JS)):
        root = Path("results") / folder
        data = read(DOC, name)
        assert all(read(root, k + ".json") == v for k, v in data.items())
        if name == MB:
            assert audit(root, sources=sources) == data["audit"]
        else:
            assert compare(root, sources=sources) == data["order"]
    return sources


def archive(path, sources):
    files = {name: Path(name).read_bytes() for name in FILES}
    files.update({"sealed/" + name: data for name, data in sources.items()})
    manifest = {k: hashlib.sha256(v).hexdigest() for k, v in files.items()}
    files["SHA256.json"] = json.dumps(manifest, indent=2).encode()
    with zipfile.ZipFile(path, "x") as z:
        for name, data in sorted(files.items()):
            z.writestr(zipfile.ZipInfo(name), data, compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(path) as z:
        assert sorted(z.namelist()) == sorted(files)
        assert all(z.read(k) == v for k, v in files.items())
    print(hashlib.sha256(path.read_bytes()).hexdigest())


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) > 2:
        sys.exit("Use python -m examples.repair_release [new.zip] with assertions enabled")
    check(json.loads((DOC / MB).read_bytes())["report"])
    print("Paired counts, exact tests and stop decision verified")
    if len(sys.argv) == 2:
        archive(Path(sys.argv[1]), verify_local())
