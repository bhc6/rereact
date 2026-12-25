from examples.mutation_policy import decide


def test_routing_uses_observable_checks_and_no_example_fallback():
    events = [
        dict(i=0, examples=1, tested=[False, True, True], proposals=[dict(status=True)]),
        dict(i=1, examples=0, tested=[None], proposals=[dict(status=None)]),
        dict(
            i=2, examples=1, tested=[False], proposals=[dict(status=False), dict(status=True)]
        ),
        dict(i=3, examples=1, tested=[], proposals=[]),
    ]
    rows = decide(events)
    assert [(r["det"], r["model"], r["route"]) for r in rows] == [
        (1, 0, False),
        (None, 0, True),
        (None, 1, True),
        (None, None, True),
    ]
    assert sum(r["random"] for r in rows) == 3
    assert decide(events) == rows
