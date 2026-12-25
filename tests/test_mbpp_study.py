import ast

from examples.mbpp_public import adapt, parse, search
from examples.mbpp_space import rename, variants

BUG = "def size(x):\n    return x + 1"


def test_twins_preserve_public_keyword_calls():
    code, tests = rename(BUG, ["assert size(x=1) == 2"])
    assert "def routine_x(value_1)" in code
    assert tests == ["assert routine_x(value_1=1) == 2"]
    assert rename(BUG, ["assert size(x=1) == 2"]) == (code, tests)


def test_pool_deduplicates_and_preserves_budget():
    pool = search(BUG)
    assert 0 < len(pool) <= 16 and len(pool) == len(set(pool))
    assert BUG not in pool
    assert any("x - 1" in code for code in pool)
    assert pool == search(BUG)
    for _, code in variants(BUG, True):
        ast.parse(code)


def test_extraction_and_cyclic_control():
    task = {"bug": BUG}
    reply = "\x60\x60\x60python\n" + BUG + "\nassert False\n\x60\x60\x60"
    assert parse(dict(reply=reply, stop="stop"), task) == BUG
    assert parse(dict(reply=reply, stop="length"), task) is None
    other = {"bug": "def different(x):\n    pass"}
    assert parse(dict(reply=reply, stop="stop"), other) is None
    assert adapt(BUG, other) == BUG.replace("size", "different")
    assert adapt(None, other) is None
