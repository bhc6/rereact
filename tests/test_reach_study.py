import subprocess

import pytest

from examples.intent_study import reference_lines, required_change
from examples.reach_score import classify, summarize, unified
from examples.reach_study import changed_region, eligible, enclosing

SOURCE = "import os\n\n\ndef outer(a):\n    x = a\n    def inner(b):\n        return b\n    return x\n"


def patch(body, path="pkg/mod.py", old="a/pkg/mod.py"):
    return f"diff --git a/{path} b/{path}\n--- {old}\n+++ b/{path}\n{body}"


@pytest.mark.parametrize("body, region", [
    ("@@ -5,2 +5,2 @@\n-    x = a\n+    x = a + 1\n     def inner(b):\n", (5, 5)),
    ("@@ -5,2 +5,3 @@\n     x = a\n+    x += 1\n     def inner(b):\n", (5, 5)),
    ("@@ -5,1 +5,1 @@\n-    x = a\n+    x = 2\n@@ -8,1 +8,1 @@\n-    return x\n+    return -x\n", (5, 8)),
])
def test_region_uses_base_line_numbers(body, region):
    assert changed_region(patch(body)) == ("pkg/mod.py", *region)


def test_only_a_single_existing_python_file_is_eligible():
    body = "@@ -1,1 +1,1 @@\n-a\n+b\n"
    assert changed_region(patch(body) + patch(body, "pkg/other.py")) is None
    assert changed_region(patch(body, "docs/a.rst")) is None
    assert changed_region(patch("@@ -0,0 +1 @@\n+b\n", old="/dev/null")) is None


def test_the_innermost_function_must_hold_every_changed_line():
    assert enclosing(SOURCE, 7, 7) == ("inner", 6, 7)
    assert enclosing(SOURCE, 5, 7) == ("outer", 4, 8)
    assert enclosing(SOURCE, 1, 5) is None


def test_eligibility_bounds_the_issue():
    row = {"patch": patch("@@ -7,1 +7,1 @@\n-        return b\n+        return -b\n"), "problem_statement": "Fix"}
    assert eligible(row, SOURCE)["name"] == "inner"
    assert eligible({**row, "problem_statement": "x" * 12001}, SOURCE) is None


def test_scoring_separates_unusable_unchanged_and_distinct_candidates():
    task = dict(source="def f(a):\n    return a\n", path="m.py")
    base = dict(id="t", arm="region", tokens=5, ms=1)
    texts = [None, "def f(:\n", "def f(a):\n    # note\n    return a\n", "def f(a):\n    return a+1\n",
             "def f(a):\n    return a + 1\n", "def f(a):\n    return 2\n"]
    samples = [dict(base, sample=index, reason="no-block" if text is None else None, candidate=text)
               for index, text in enumerate(texts)]
    unique = classify(samples, {"t": task})
    assert len(unique) == 2
    verdicts = {"t/" + tree: "a+1" in code for (_, tree), code in unique.items()}
    result = summarize(samples, verdicts, {"t"})["region"]
    assert result["status"] == {"no-block": 1, "syntax": 1, "unchanged": 1, "pass": 2, "fail": 1}
    assert (result["reached"], result["solved"], result["first_sample"]) == (1, {"t": [3, 4]}, 0)


def test_generated_diff_applies_with_and_without_a_final_newline(tmp_path):
    for ending in ("\n", ""):
        root = tmp_path / ("n" + str(len(ending)))
        (root / "pkg").mkdir(parents=True)
        (root / "pkg/m.py").write_bytes(("a = 1\nb = 2" + ending).encode())
        after = "a = 1\nb = 3" + ending
        subprocess.run(["git", "apply", "-"], cwd=root, check=True,
                       input=unified("pkg/m.py", "a = 1\nb = 2" + ending, after).encode())
        assert (root / "pkg/m.py").read_bytes().replace(b"\r\n", b"\n") == after.encode()


def test_the_reference_change_is_recovered_for_the_target_lines():
    patch = ("diff --git a/m.py b/m.py\n--- a/m.py\n+++ b/m.py\n"
             "@@ -5,3 +5,3 @@\n context\n-    old = 1\n+    new = 2\n more\n")
    assert reference_lines(patch, 6, 6) == "    new = 2"
    task = {"source": "\n".join(f"line{i}" for i in range(1, 9)), "first": 6, "last": 6}
    assert required_change(task, patch).endswith("    new = 2")


def test_an_edit_that_only_deletes_or_matches_is_not_an_oracle_hint():
    task = {"source": "a\nb\nc\n", "first": 2, "last": 2}
    assert required_change(task, "--- a/m.py\n@@ -2,1 +2,0 @@\n-b\n") is None
    assert required_change(task, "--- a/m.py\n@@ -2,1 +2,1 @@\n-b\n+b\n") is None


