"""Build a local allowlisted synthetic replication archive without weights or CLI logs."""

import hashlib
import json
import zipfile
from pathlib import Path

from examples.envelope_margins import analyze, read_log


def build():
    files = {}
    for name in ("grounded-1", "envelope-1", "contrast-1", "contrast-cross-1"):
        root = Path("results") / name
        event = "events.json" if name.startswith("contrast") else "events.jsonl"
        for key in ["registration.json", "input.json", event, "seal.json"]:
            p = root / key
            files[p.as_posix()] = p.read_bytes()
        reg = json.loads((root / "registration.json").read_bytes())
        seal = json.loads((root / "seal.json").read_bytes())
        for key, expected in [
            ("registration.json", seal["registration"]),
            ("input.json", reg["input"]),
            (event, seal["events"]),
        ]:
            assert hashlib.sha256(files[(root / key).as_posix()]).hexdigest() == expected
        table = Path("docs") / (name.removesuffix("-1") + "-aggregates.json")
        report = json.loads(table.read_bytes())
        assert report.get("registered", report)["seal"] == seal
        for f, expected in (reg.get("hashes") or reg["files"]).items():
            if f.startswith(("examples/", "native/")) and f.endswith((".py", ".mjs")):
                files[f] = Path(f).read_bytes()
                assert hashlib.sha256(files[f]).hexdigest() == expected
    for f in [
        "examples/runtime_bundle.py",
        "examples/envelope_audit.py",
        "examples/envelope_replay.mjs",
        "examples/invariance_transfer.py",
        "examples/grounded_audit.py",
        "examples/envelope_margins.py",
        "docs/runtime-audit.zh.md",
        "docs/grounded-audit.zh.md",
        "docs/grounded-aggregates.json",
        "docs/envelope-aggregates.json",
        "docs/contrast-aggregates.json",
        "docs/contrast-cross-aggregates.json",
        "results/envelope-1/score.json",
    ]:
        files[f] = Path(f).read_bytes()
    cloud = Path("results/envelope-cloud-1")
    margins = read_log(cloud / "run.log")
    clean = "".join(
        f"MARGINS {i} {json.dumps(margins[i : i + 64])}\n" for i in range(0, len(margins), 64)
    )
    (cloud / "margins.txt").write_bytes(clean.encode())
    assert read_log(cloud / "margins.txt") == margins
    files["results/envelope-cloud-1/margins.txt"] = clean.encode()
    files["results/envelope-cloud-1/score.json"] = json.dumps(analyze(margins)).encode()
    manifest = {k: hashlib.sha256(v).hexdigest() for k, v in sorted(files.items())}
    out = Path("results/runtime-audit-20261225-verified.zip")
    with zipfile.ZipFile(out, "x") as z:
        for k, v in sorted(files.items()):
            z.writestr(zipfile.ZipInfo(k), v, compress_type=zipfile.ZIP_DEFLATED)
        z.writestr(zipfile.ZipInfo("manifest.json"), json.dumps(manifest, indent=2))
    with zipfile.ZipFile(out) as z:
        assert z.testzip() is None
        assert all(hashlib.sha256(z.read(k)).hexdigest() == v for k, v in manifest.items())
    print(out, len(files), out.stat().st_size, hashlib.sha256(out.read_bytes()).hexdigest())


if __name__ == "__main__":
    build()
