"""Shared fixtures: a fake document, a schema, and models with known skill."""

from __future__ import annotations

import json
import re

import pytest

from rereact.capability import CapabilityTable, Ladder, ModelTier
from rereact.domains.textops import FieldSpec, TextOpsDomain, TextOpsState
from rereact.providers.base import ScriptedProvider

DOCUMENT = """# Acme Q3 Report

## Revenue
Total revenue for the quarter was 4.2 million dollars.

## Headcount
The company employed 312 people at the end of September.

## Outlook
Management expects steady growth into Q4.
"""

FIELDS = [
    FieldSpec("revenue", "total revenue figure", grounded=True, kind=str, required=True),
    FieldSpec("headcount", "number of employees", grounded=True, kind=str, required=True),
]

#: Ground truth, verbatim as it appears in DOCUMENT.
TRUTH = {"revenue": "4.2 million dollars", "headcount": "312"}


def make_state(**kwargs) -> TextOpsState:
    return TextOpsState(document=DOCUMENT, fields=list(FIELDS), **kwargs)


def _wanted_keys(prompt: str) -> list[str]:
    """Which fields this prompt asks for."""
    m = re.search(r"exactly these keys: (.+)$", prompt, re.MULTILINE)
    if m:
        return [k.strip() for k in m.group(1).split(",")]
    m = re.search(r'Reply with exactly: \{"(\w+)"', prompt)
    return [m.group(1)] if m else []


def _answer_from_text(prompt: str, keys: list[str]) -> dict:
    """Answer only with values that actually appear in the prompt's TEXT block."""
    body = prompt.split("TEXT:", 1)[-1]
    out = {}
    for key in keys:
        value = TRUTH.get(key)
        out[key] = value if value and value in body else None
    return out


def competent(model_id: str = "competent") -> ScriptedProvider:
    """A model that answers single-field prompts correctly."""

    def respond(prompt: str) -> str:
        keys = _wanted_keys(prompt)
        return json.dumps(_answer_from_text(prompt, keys))

    return ScriptedProvider(respond, model_id=model_id)


def weak_above(limit: int, model_id: str = "weak") -> ScriptedProvider:
    """A model that only copes when asked for at most ``limit`` fields at once.

    Beyond that it hallucinates a value that is not in the source, which the
    grounding check in TextOpsDomain.verify catches. This is the whole point:
    difficulty is a property of the node, and the harness has to discover it.
    """

    def respond(prompt: str) -> str:
        keys = _wanted_keys(prompt)
        if len(keys) <= limit:
            return json.dumps(_answer_from_text(prompt, keys))
        return json.dumps({k: "approximately a lot" for k in keys})

    return ScriptedProvider(respond, model_id=model_id)


def broken(model_id: str = "broken") -> ScriptedProvider:
    """Always returns unparseable output."""
    return ScriptedProvider(lambda _: "I'm not sure, sorry!", model_id=model_id)


@pytest.fixture
def state() -> TextOpsState:
    return make_state()


@pytest.fixture
def domain() -> TextOpsDomain:
    return TextOpsDomain()


@pytest.fixture
def table() -> CapabilityTable:
    return CapabilityTable()


@pytest.fixture
def ladder() -> Ladder:
    return Ladder((ModelTier("weak", 1.0), ModelTier("competent", 10.0)))
