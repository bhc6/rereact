from collections import Counter

from examples.grounded_study import COUNTS, compute, corpus, evaluate


def test_oracle_and_grounding():
    groups = Counter()
    for task, meta in corpus():
        groups[meta["family"]] += 1
        assert compute(meta["family"], meta["fields"]) == meta["gold"]
        for direct, key in [(True, "gold"), (False, "fields")]:
            call = dict(stop="stop", reply=", ".join(map(str, meta[key])))
            assert evaluate(call, meta, direct) == "correct"
            assert evaluate(dict(call, stop="length"), meta, direct) == "unparsed"
            assert (
                evaluate(dict(call, reply=call["reply"] + ", 1"), meta, direct) == "unparsed"
            )
        assert task["direct"].split("Task:")[0] == task["extract"].split("Task:")[0]
    assert groups == COUNTS


def test_correct_numbers_from_incompatible_rows_do_not_verify():
    meta = dict(
        family="tool",
        rows=["60 kits in lots of 40", "80 kits in lots of 35"],
        fields=(60, 40),
        gold=(1, 20),
    )
    assert evaluate(dict(stop="stop", reply="60, 35"), meta, False) == "ungrounded"
    assert evaluate(dict(stop="stop", reply="80, 35"), meta, False) == "wrong"


def test_sensitivity_keeps_stop_and_arity():
    from examples.grounded_audit import select

    call = dict(stop="length", reply="12 plus 5 gives 17")
    assert select(call, 2, "first") == dict(stop="length", reply="12, 5")
    assert select(call, 1, "last") == dict(stop="length", reply="17")
    assert select(call, 4, "last")["reply"] == "12, 5, 17"
