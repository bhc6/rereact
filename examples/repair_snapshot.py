"""Restore the pinned research tree to a fresh directory, including original EOLs."""

import argparse
import hashlib
import io
import json
import re
import subprocess
import zipfile
from pathlib import Path

MANIFEST = Path("docs/repair-sources.json")
EXPORT = (
    "examples",
    "native",
    "docs/mbpp-cascade-aggregates.json",
    "docs/mutation-aggregates.json",
    "docs/envelope-aggregates.json",
    "docs/paired-stability.json",
    "docs/mutation-screen.zh.md",
    "docs/mbpp-cascade.zh.md",
    "tests/test_mbpp_study.py",
    "tests/test_mutation_policy.py",
    "tests/test_repair_release.py",
)


def restore(data, record):
    lf = data.replace(b"\r\n", b"\n")
    if hashlib.sha256(lf).hexdigest() != record["lf"]:
        raise ValueError("Git source differs from the recorded normalized content")
    ends = record["crlf"]
    if ends == "all":
        raw = lf.replace(b"\n", b"\r\n")
    else:
        lines = lf.split(b"\n")
        for i in ends:
            if not 1 <= i < len(lines):
                raise ValueError("Invalid CRLF line number")
            lines[i - 1] += b"\r"
        raw = b"\n".join(lines)
    if hashlib.sha256(raw).hexdigest() != record["original"]:
        raise ValueError("Source does not match the sealed bytes")
    return raw


def snapshot(output=None):
    plan = json.loads(MANIFEST.read_bytes())
    revision = plan["commit"]
    if not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("Expected a pinned Git commit")
    archive = subprocess.check_output(
        [
            "git",
            "-c",
            "core.autocrlf=false",
            "archive",
            "--format=zip",
            revision,
            "--",
            *EXPORT,
        ]
    )
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        sources = {name: restore(z.read(name), row) for name, row in plan["files"].items()}
        if output is not None:
            output.mkdir()
            for item in z.infolist():
                if item.is_dir():
                    continue
                target = output / item.filename
                if not target.resolve().is_relative_to(output.resolve()):
                    raise ValueError("Unexpected archive path")
                target.parent.mkdir(parents=True, exist_ok=True)
                data = sources.get(item.filename)
                with target.open("xb") as f:
                    f.write(z.read(item) if data is None else data)
    return sources


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "output", nargs="?", type=Path, help="New directory for offline replay"
    )
    print("Verified sealed source files:", len(snapshot(parser.parse_args().output)))
