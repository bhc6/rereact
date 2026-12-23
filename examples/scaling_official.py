"""Invoke the official evaluator with LF-only Docker inputs on Windows."""
import os
import runpy
from pathlib import Path
from unittest.mock import patch


def main():
    original = Path.write_text

    def write(path, data, *args, **kwargs):
        if path.name in {"eval.sh", "patch.diff"}:
            kwargs["newline"] = "\n"
        return original(path, data, *args, **kwargs)

    os.environ["HF_HUB_OFFLINE"] = "1"
    with patch.object(Path, "write_text", write):
        runpy.run_module("swebench.harness.run_evaluation", run_name="__main__")


if __name__ == "__main__":
    main()
