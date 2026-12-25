from examples.span_rank import metrics, ranked, shortlist


def test_shortlist_uses_the_innermost_function_and_stable_source_order():
    source = "def outer():\n    def inner():\n        return unique_name\n    x = 0\n    x = 0\n"
    choices = shortlist("unique_name", source)
    assert choices[0] == dict(start=2, end=3, name="inner", line=3, code="return unique_name")
    assert [item["line"] for item in choices if item["code"] == "x = 0"] == [4, 5]
    assert len(choices) == 5


def test_invalid_votes_and_ties_preserve_lexical_order():
    rows = [{"line": i} for i in (8, 5, 2)]
    assert ranked(rows, [None, 2, 5]) == [rows[1], rows[2], rows[0]]
    assert ranked(rows, [2, 2, 8]) == [rows[2], rows[0], rows[1]]


def test_overlap_is_not_exact_and_a_wrong_function_cannot_replay():
    task = dict(first=3, last=4, start=1, end=6)
    rows = [dict(start=1, end=6, line=3)]
    assert metrics(task, rows) == dict(exact=False, overlap=True, function=True)
    assert metrics(dict(task, last=3), rows)["exact"]
    assert not metrics(dict(task, last=3, start=2), rows)["exact"]


def test_delivery_does_not_look_ahead_to_a_later_pass():
    from examples.span_audit import delivery

    rows = [dict(id="x", arm="a", sample=i, tree=str(i), status=status)
            for i, status in enumerate(["unchanged", "graded", "graded"])]
    assert delivery(rows[::-1], {"x/1": False, "x/2": True}, {"x", "y"}, "a") == dict(
        correct=[], incorrect=["x"], unknown=[], abstain=["y"])
