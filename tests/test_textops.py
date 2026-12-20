"""TextOps domain pack: splitting, grounding, and merging.

The reduction tests encode a finding from a live run: every leaf can be
correct while the merge is wrong. See docs/findings.md.
"""

from __future__ import annotations

import pytest

from conftest import DOCUMENT, TRUTH, make_state
from rereact.domains.textops import (
    NODE_DOCUMENT,
    NODE_FIELD,
    NODE_SECTION,
    FieldSpec,
    TextOpsDomain,
    TextOpsState,
    split_sections,
)
from rereact.types import NodeResult, Status, TaskNode


@pytest.fixture
def domain() -> TextOpsDomain:
    return TextOpsDomain()


# -- structural splitting -----------------------------------------------


def test_splits_on_markdown_headings():
    sections = split_sections(DOCUMENT)
    assert [s.title for s in sections] == [
        "Acme Q3 Report",
        "Revenue",
        "Headcount",
        "Outlook",
    ]


def test_falls_back_to_paragraph_chunks_without_headings():
    text = "\n\n".join(f"Paragraph {i}. " + "x" * 400 for i in range(6))
    sections = split_sections(text, max_chars=500)
    assert len(sections) > 1
    assert all(s.body for s in sections)


def test_empty_document_yields_no_sections():
    assert split_sections("") == []
    assert split_sections("   \n  ") == []


def test_preamble_before_first_heading_is_kept():
    sections = split_sections("Intro text here.\n\n# First\nBody.")
    assert sections[0].title == "(preamble)"
    assert "Intro text" in sections[0].body


# -- grounding ----------------------------------------------------------


def _field_node(index: int, name: str) -> TaskNode:
    return TaskNode(
        node_type=NODE_FIELD,
        goal=f"find {name}",
        inputs={"section_index": index, "field": name},
    )


def test_value_absent_from_source_is_rejected(domain):
    state = make_state()
    node = _field_node(1, "revenue")
    bad = NodeResult(
        status=Status.SUCCESS,
        node_id="x",
        node_type=NODE_FIELD,
        result={"revenue": "nine hundred trillion"},
    )
    verdict = domain.verify(node, bad, state)
    assert not verdict.ok
    assert "not in the source" in verdict.detail


def test_verbatim_value_is_accepted(domain):
    state = make_state()
    node = _field_node(1, "revenue")
    good = NodeResult(
        status=Status.SUCCESS,
        node_id="x",
        node_type=NODE_FIELD,
        result={"revenue": TRUTH["revenue"]},
    )
    assert domain.verify(node, good, state).ok


def test_grounding_ignores_whitespace_and_case(domain):
    state = make_state()
    node = _field_node(1, "revenue")
    noisy = NodeResult(
        status=Status.SUCCESS,
        node_id="x",
        node_type=NODE_FIELD,
        result={"revenue": "  4.2   MILLION   Dollars "},
    )
    assert domain.verify(node, noisy, state).ok


def test_null_is_an_acceptable_answer_for_a_section(domain):
    """A section that does not mention a field should say so, not invent one."""
    state = make_state()
    node = TaskNode(
        node_type=NODE_SECTION,
        goal="extract",
        inputs={"section_index": 3},  # the Outlook section mentions neither
    )
    empty = NodeResult(
        status=Status.SUCCESS,
        node_id="x",
        node_type=NODE_SECTION,
        result={"revenue": None, "headcount": None},
    )
    assert domain.verify(node, empty, state).ok


def test_document_level_is_grounded_too(domain):
    """The root is not exempt: a hallucination here must also be caught."""
    state = make_state()
    node = domain.root("extract", state)
    bad = NodeResult(
        status=Status.SUCCESS,
        node_id="x",
        node_type=NODE_DOCUMENT,
        result={"revenue": "a healthy amount", "headcount": "lots"},
    )
    assert not domain.verify(node, bad, state).ok


def test_document_level_requires_the_fields(domain):
    state = make_state()
    node = domain.root("extract", state)
    empty = NodeResult(
        status=Status.SUCCESS,
        node_id="x",
        node_type=NODE_DOCUMENT,
        result={"revenue": None, "headcount": None},
    )
    verdict = domain.verify(node, empty, state)
    assert not verdict.ok
    assert "not found" in verdict.detail


def test_wrong_type_is_rejected(domain):
    state = TextOpsState(
        document=DOCUMENT,
        fields=[FieldSpec("headcount", "employees", grounded=False, kind=int)],
    )
    node = _field_node(2, "headcount")
    wrong = NodeResult(
        status=Status.SUCCESS,
        node_id="x",
        node_type=NODE_FIELD,
        result={"headcount": "three hundred and twelve"},
    )
    assert not domain.verify(node, wrong, state).ok


# -- reduction ----------------------------------------------------------


def _section_result(values: dict, where: str) -> NodeResult:
    return NodeResult(
        status=Status.SUCCESS,
        node_id=where,
        node_type=NODE_SECTION,
        result=values,
        evidence=(f"section '{where}'",),
    )


def test_merge_combines_disjoint_sections(domain):
    state = make_state()
    node = domain.root("extract", state)
    merged = domain.reduce(
        node,
        [
            _section_result({"revenue": "4.2 million dollars"}, "Revenue"),
            _section_result({"headcount": "312"}, "Headcount"),
        ],
        state,
    )
    assert merged.ok
    assert merged.result == TRUTH


def test_conflicting_sections_are_flagged_not_guessed(domain):
    """The live finding: correct leaves, wrong merge.

    Two sections each report a city. Picking by position silently chose the
    secondary office over the head office. The default must refuse instead.
    """
    state = TextOpsState(
        document=DOCUMENT, fields=[FieldSpec("city", "head office location")]
    )
    node = domain.root("extract", state)
    merged = domain.reduce(
        node,
        [
            _section_result({"city": "Montreal"}, "Background"),
            _section_result({"city": "Nairobi"}, "Offices"),
        ],
        state,
    )
    assert merged.status is Status.PARTIAL
    assert merged.result["city"] is None, "must not pick a winner by position"
    assert any("Montreal" in u and "Nairobi" in u for u in merged.unresolved)
    assert any("Background" in u for u in merged.unresolved), "name the sources"


def test_conflict_rules_can_be_chosen_explicitly(domain):
    for rule, expected in (("first", "Montreal"), ("last", "Nairobi")):
        state = TextOpsState(
            document=DOCUMENT,
            fields=[FieldSpec("city", "head office")],
            conflict=rule,
        )
        merged = domain.reduce(
            domain.root("extract", state),
            [
                _section_result({"city": "Montreal"}, "Background"),
                _section_result({"city": "Nairobi"}, "Offices"),
            ],
            state,
        )
        assert merged.result["city"] == expected
        assert merged.ok


def test_collect_keeps_every_candidate(domain):
    state = TextOpsState(
        document=DOCUMENT,
        fields=[FieldSpec("city", "head office")],
        conflict="collect",
    )
    merged = domain.reduce(
        domain.root("extract", state),
        [
            _section_result({"city": "Montreal"}, "a"),
            _section_result({"city": "Nairobi"}, "b"),
        ],
        state,
    )
    assert merged.result["city"] == ["Montreal", "Nairobi"]


def test_failed_child_makes_the_parent_partial(domain):
    state = make_state()
    failed = NodeResult(
        status=Status.FAILURE, node_id="f", node_type=NODE_SECTION, result={}
    )
    merged = domain.reduce(
        domain.root("extract", state),
        [_section_result({"revenue": "4.2 million dollars"}, "Revenue"), failed],
        state,
    )
    assert merged.status is Status.PARTIAL


# -- signatures ---------------------------------------------------------


def test_signature_declares_the_split_shape(domain):
    state = make_state()
    sig = domain.signature(domain.root("extract", state), state)
    assert sig is not None
    assert sig.children == ((NODE_SECTION, len(state.sections)),)
    assert sig.plan_cost == 0.0, "a structural split costs no model call"


def test_field_nodes_are_atomic(domain):
    state = make_state()
    node = _field_node(1, "revenue")
    assert domain.signature(node, state) is None


def test_a_single_section_document_splits_by_field():
    """One section is not a dead end: it still splits into its fields.

    Previously a one-section document was declared atomic, which left the
    harness only "run it whole or escalate" -- no path down for a model that
    can read one field at a time but not four. Depth should always be
    available while there is any structure left to use.
    """
    domain = TextOpsDomain()
    state = TextOpsState(
        document="Just one paragraph with revenue of 1.0 million dollars.",
        fields=list(make_state().fields),
    )
    signature = domain.signature(domain.root("extract", state), state)
    assert signature is not None
    assert signature.children == (("field", len(state.fields)),)


def test_a_single_section_single_field_document_is_atomic():
    """With nothing left to split by, the node really is a leaf."""
    domain = TextOpsDomain()
    state = TextOpsState(
        document="Just one paragraph with revenue of 1.0 million dollars.",
        fields=[make_state().fields[0]],
    )
    assert domain.signature(domain.root("extract", state), state) is None


def test_type_lookahead_matches_the_node_signature(domain):
    state = make_state()
    node_sig = domain.signature(domain.root("extract", state), state)
    type_sig = domain.signature_for_type(NODE_DOCUMENT, state)
    assert node_sig.children == type_sig.children


# -- context projection -------------------------------------------------


def test_field_node_sees_only_its_own_field(domain):
    state = make_state()
    projected = domain.project(_field_node(1, "revenue"), state, None)
    assert len(projected) == 1
    assert "revenue" in projected[0]


def test_domain_rejects_the_wrong_environment(domain):
    from rereact.domain import EnvState

    with pytest.raises(TypeError, match="TextOpsState"):
        domain.root("extract", EnvState())


def test_bool_does_not_pass_as_a_number(domain):
    """``isinstance(True, int)`` is true in Python; a verifier must not be fooled."""
    state = TextOpsState(
        document=DOCUMENT,
        fields=[FieldSpec("headcount", "employees", grounded=False, kind=int)],
    )
    node = _field_node(2, "headcount")
    boolish = NodeResult(
        status=Status.SUCCESS,
        node_id="x",
        node_type=NODE_FIELD,
        result={"headcount": True},
    )
    assert not domain.verify(node, boolish, state).ok


def test_correct_int_still_passes(domain):
    state = TextOpsState(
        document=DOCUMENT,
        fields=[FieldSpec("headcount", "employees", grounded=False, kind=int)],
    )
    node = _field_node(2, "headcount")
    good = NodeResult(
        status=Status.SUCCESS, node_id="x", node_type=NODE_FIELD, result={"headcount": 312}
    )
    assert domain.verify(node, good, state).ok
