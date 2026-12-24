import ast

from examples.region_probe import RUN, decision, examples
from examples.region_report import choose
from examples.region_trial import regions


def test_statement_bounds_and_prose_relocation():
    code = 'def f(a):\n    """help"""\n    x = (a +\n         1)\n    return x\n'
    anchors = [dict(start=1, end=5, line=n) for n in (4, 2)]
    assert [(r["first"], r["last"]) for r in regions(code, anchors)] == [(3, 4), (5, 5)]


def test_nested_functions_do_not_steal_outer_anchors():
    code = "def f():\n    def g():\n        return 7\n    return g()\n"
    assert regions(code, [dict(start=1, end=4, line=1)])[0]["first"] == 4


def test_probe_accepts_python_examples_only():
    ast.parse(RUN)
    issue = "```sh\nexit()\n```\n``` Python\r\n>>> print(2)\r\n2\r\n```\n```\nTraceback: !!\n```"
    assert list(examples(issue)) == ["print(2)"]


def test_probe_requires_loaded_code_and_reproduction():
    ok = dict(loaded=True, error=None)
    fail = dict(loaded=True, error="ValueError")
    skipped = dict(loaded=False, error=None)
    errors = {"ValueError"}
    assert decision([ok, fail], [ok, ok], errors) == "prefer"
    assert decision([ok, fail], [ok, skipped], errors) == "neutral"
    assert decision([ok, fail], [ok, ok], set()) == "neutral"
    assert decision([ok, fail], [fail, ok], errors) == "reject"
    assert decision([fail], [ok], errors) == "neutral"


def test_selection_is_stable_and_rejects_regressions():
    rows = [dict(tree=t, sample=i) for i, t in enumerate("abc")]
    votes = {k: dict(decision=v) for k, v in zip("abc", ["reject", "neutral", "prefer"], strict=True)}
    assert choose(rows[::-1], votes) == "c"
    assert choose(rows[:2], votes) == "b"
    assert choose(rows[:1], votes) is None


def test_replay_separates_relocation_from_expansion():
    from examples.region_replay import kind

    assert kind(dict(first=2, last=2, anchor=2)) == "same"
    assert kind(dict(first=1, last=3, anchor=2)) == "expand"
    assert kind(dict(first=3, last=4, anchor=2)) == "move"


def test_coverage_distinguishes_execution_from_reproduction():
    from examples.region_replay import coverage

    issue = "ValueError\n```python\nf()\n```"
    ok = dict(loaded=True, error=None)
    failure = dict(loaded=False, error="ValueError")
    public = dict(base=[ok, failure], candidates={"a": dict(outcomes=[ok, ok], decision="neutral")})
    counts = coverage(issue, public)
    assert counts["example_run"] == 1
    assert counts["example_loaded"] == counts["reproduced"] == 0
    failure["loaded"] = True
    public["candidates"]["a"]["decision"] = "prefer"
    assert coverage(issue, public)["reproduced"] == 1


def test_ranking_uses_distinct_edits_and_stable_ties():
    from examples.region_replay import ranking

    tasks = {"t": {"source": "a\nb"}}
    pairs = {("t", i, "line"): dict(status="graded", tree=k, candidate=code)
             for i, (k, code) in enumerate([("x", "c\nd"), ("x", "c\nd"), ("y", "a\nc"), ("z", "a\nd")])}
    result = ranking(tasks, pairs, {("t", k): k == "y" for k in "xyz"}, "line", 4)
    assert result["uniform_expected_correct"] == 1 / 3
    assert result["smallest_correct"] == result["changed"] == 1


def test_new_nested_copy_excludes_normal_helpers_and_existing_copies():
    from examples.region_replay import nested_copies

    original = nested_copies("def f():\n    def g(): pass")
    changed = nested_copies("def f():\n    def f(): pass")
    assert changed - original == {"f": 1}
    assert not changed - changed
