import pytest

pytest.importorskip("scipy")

from examples.invariance_audit import alignment, labels, table_values
from examples.invariance_baselines import matched_margin, rank, terms
from examples.invariance_budget import extract
from examples.invariance_names import mentioned
from examples.invariance_rotation import evaluate


def test_extractor_never_uses_the_target_to_break_ties():
    def parse(text, size=0, stop="stop"):
        return extract(dict(reply=text, stop=stop), size)

    assert parse("1234 or 2345") == ("ambiguous", None)
    assert parse("1234", stop="length") == ("truncated", None)
    assert parse("1234 (1234)") == ("unique", "1234")
    assert parse("12345") == ("missing", None)
    assert parse("C.", 2) == ("missing", None)
    assert parse("**B**", 2) == ("unique", "B")


def test_aligned_and_swapped_keep_all_pairs():
    result = alignment([(p, "AB") for p in ["AB", "BA", "AA", (None, "B"), "CD"]])
    assert result["changes"] == 3 and result["same"] == 1
    assert result["test"]["n"] == 5
    assert result["aligned"] == result["swapped"] == 1


def test_menu_extraction_does_not_assume_a_year_is_invalid():
    task = {"table": "A = 2048\nB = 1234"}
    response = dict(reply="2025-03-01. Answer: 2048", stop="stop")
    assert table_values(task, response)["unique"] == "2048"
    task["table"] += "\nC = 2025"
    assert table_values(task, response) == dict(first="2025", last="2048", unique=None)
    response["stop"] = "length"
    assert not any(table_values(task, response).values())


def test_a_constant_letter_passes_reversal_but_fails_renaming():
    def row(letters):
        names = ("flat", "flip", "rename", "both")
        return {"id": "x"}, [1, 0], {k: dict(reply=v) for k, v in zip(names, letters, strict=True)}

    summary = labels([row("AAAA"), row("AABB")], {"x": {0}})
    assert summary == dict(n=2, fixed_letter=1, fixed_candidate=1, stable=2,
                           stable_but_rename_changes=1, stable_wrong=2)


def test_free_views_require_all_four_valid_and_correct():
    calls = {k: dict(reply=f"Pick **{v}**.", stop="stop") for k, v in
             zip(("flat", "flip", "rename", "both"), "CCAA", strict=True)}
    assert evaluate(calls, [1, 2, 0], {0})["correct"]
    wrong = evaluate(calls, [1, 2, 0], {1})
    assert wrong["stable"] and not wrong["correct"]
    calls["rename"]["stop"] = "length"
    invalid = evaluate(calls, [1, 2, 0], {0})
    assert not invalid["stable"] and not invalid["correct"] and not invalid["valid"]


def test_function_mentions_respect_boundaries_and_display_order():
    names = ["area", "math.area"]
    assert mentioned("A) math.area.", names, [1, 0]) == 0
    assert mentioned("area or math.area", names, [1, 0]) is None
    assert mentioned("math.area.extra", names, [1, 0]) is None
    assert mentioned("area_sq", names, [1, 0]) is None


def test_margin_ties_are_averaged_without_using_source_order():
    choices = [terms("math.area"), terms("getArea")]
    assert rank(choices, {"area"}, [1, 0], lambda _: 1) == ({0, 1}, 0)
    assert rank(choices, {"math"}, [1, 0], lambda _: 1) == ({1}, 1)
    rows = [(2, 1), (1, 0), (1, 1)]
    assert matched_margin(rows, 2) == matched_margin(rows[::-1], 2) == 1.5
    assert matched_margin(rows, 0) == 0
