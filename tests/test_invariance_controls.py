import pytest

pytest.importorskip("scipy")

from examples.invariance_audit import alignment, labels
from examples.invariance_budget import extract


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


def test_a_constant_letter_passes_reversal_but_fails_renaming():
    def row(letters):
        names = ("flat", "flip", "rename", "both")
        return {"id": "x"}, [1, 0], {k: dict(reply=v) for k, v in zip(names, letters, strict=True)}

    summary = labels([row("AAAA"), row("AABB")], {"x": {0}})
    assert summary == dict(n=2, fixed_letter=1, fixed_candidate=1, stable=2,
                           stable_but_rename_changes=1, stable_wrong=2)
