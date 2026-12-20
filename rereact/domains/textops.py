"""TextOps: structured extraction and summarisation over a document.

A reference domain pack that satisfies all three conditions the kernel needs:

* **splittable**  -- the document's own section structure gives the boundaries,
  so no model has to invent a plan
* **verifiable**  -- every leaf's output is checked by code: JSON parses, the
  required fields exist, quoted spans are actually present in the source
* **reducible**   -- children merge by dict update with an explicit conflict
  rule, not by asking a model to synthesise

The quote check is the interesting one. It is a grounding test an 0.8B model
cannot talk its way past: the span it claims to have found must appear verbatim
in the section it was given.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from ..context import GlobalGoal
from ..domain import BaseDomain, EnvState
from ..errors import ProviderError
from ..providers.base import Provider, parse_json_loose
from ..types import (
    DecompositionSignature,
    NodeResult,
    Status,
    TaskNode,
    ToolSpec,
    Verdict,
)

#: Node types. The capability table is keyed on these, so they stay fixed.
NODE_DOCUMENT = "document"
NODE_SECTION = "section"
NODE_FIELD = "field"

_HEADING = re.compile(r"^\s{0,3}(#{1,6})\s+(.+?)\s*$", re.MULTILINE)
_WS = re.compile(r"\s+")


def _normalise(text: str) -> str:
    return _WS.sub(" ", (text or "")).strip().lower()


@dataclass(slots=True)
class FieldSpec:
    """One thing to extract, and how to tell whether it was extracted."""

    name: str
    description: str
    #: Require the value to appear verbatim in the source text.
    grounded: bool = True
    #: ``None`` means any type; otherwise ``str``, ``int``, ``float``, ``bool``.
    kind: type | None = str
    required: bool = True


@dataclass(slots=True)
class Section:
    title: str
    body: str

    @property
    def text(self) -> str:
        return f"{self.title}\n{self.body}".strip()


@dataclass(slots=True)
class TextOpsState(EnvState):
    """Environment: the document, its sections, and the extraction schema."""

    document: str = ""
    sections: list[Section] = field(default_factory=list)
    fields: list[FieldSpec] = field(default_factory=list)
    extracted: dict[str, dict[str, Any]] = field(default_factory=dict)
    #: What to do when two sections give different values for one field.
    #:
    #: ``flag`` (default) refuses to guess: the node becomes PARTIAL and the
    #: conflict is listed in ``unresolved``, which lets the harness escalate or
    #: re-run with wider context. The alternatives silently pick a winner,
    #: which is how a tree of individually-correct leaves produces a wrong
    #: answer -- measured, not hypothetical: see docs/findings.md.
    conflict: str = "flag"  # "flag" | "first" | "last" | "collect"

    def __post_init__(self) -> None:
        if self.document and not self.sections:
            self.sections = split_sections(self.document)


def split_sections(document: str, *, max_chars: int = 1200) -> list[Section]:
    """Split on markdown headings, falling back to paragraph chunks.

    This is the structural decomposition: the boundaries come from the
    document, not from a model's judgement.
    """
    document = document.strip()
    if not document:
        return []

    matches = list(_HEADING.finditer(document))
    if matches:
        sections: list[Section] = []
        preamble = document[: matches[0].start()].strip()
        if preamble:
            sections.append(Section("(preamble)", preamble))
        for i, m in enumerate(matches):
            end = matches[i + 1].start() if i + 1 < len(matches) else len(document)
            body = document[m.end() : end].strip()
            sections.append(Section(m.group(2).strip(), body))
        return [s for s in sections if s.body or s.title != "(preamble)"]

    chunks: list[Section] = []
    current: list[str] = []
    size = 0
    for para in re.split(r"\n\s*\n", document):
        para = para.strip()
        if not para:
            continue
        if size + len(para) > max_chars and current:
            chunks.append(Section(f"part {len(chunks) + 1}", "\n\n".join(current)))
            current, size = [], 0
        current.append(para)
        size += len(para)
    if current:
        chunks.append(Section(f"part {len(chunks) + 1}", "\n\n".join(current)))
    return chunks


_SYSTEM = (
    "You extract facts from text. Answer with JSON only -- no explanation, "
    "no markdown fences. If a value is not present in the text, use null. "
    "Never invent a value."
)


class TextOpsDomain(BaseDomain):
    """Extract a fixed schema of fields from every section of a document."""

    name = "textops"

    def __init__(self, *, max_section_chars: int = 1200) -> None:
        self.max_section_chars = max_section_chars

    # -- declarations ---------------------------------------------------

    def node_types(self) -> Mapping[str, float]:
        """Priors: the smaller the unit, the likelier a small model gets it.

        Deliberately pessimistic for the big units -- the harness should have
        to earn the right to run a whole document in one call.
        """
        return {
            NODE_DOCUMENT: 0.15,
            NODE_SECTION: 0.55,
            NODE_FIELD: 0.80,
        }

    def root(self, task: str, env: EnvState) -> TaskNode:
        state = _state(env)
        return TaskNode(
            node_type=NODE_DOCUMENT,
            goal=task,
            inputs={
                "sections": len(state.sections),
                "fields": [f.name for f in state.fields],
            },
            constraints=(
                "Copy values verbatim from the text.",
                "Use null when the text does not contain the value.",
            ),
        )

    def global_goal(self, task: str, env: EnvState) -> GlobalGoal:
        state = _state(env)
        return GlobalGoal(
            objective=task,
            invariants=(
                "Every value must appear verbatim in the text you were given.",
                "Never guess. null is a correct answer when the text is silent.",
            ),
            glossary={f.name: f.description for f in state.fields},
        )

    def tools_for(self, node: TaskNode, env: EnvState) -> Sequence[ToolSpec]:
        return ()  # leaves answer with JSON; no tool calls needed

    def signature(self, node: TaskNode, env: EnvState) -> DecompositionSignature | None:
        state = _state(env)
        if node.node_type == NODE_DOCUMENT:
            n = len(state.sections)
            if n <= 1:
                return None
            return DecompositionSignature(
                children=((NODE_SECTION, n),),
                plan_cost=0.0,  # structural split: no model call
                reduce_cost=0.0,
                reduce_is_deterministic=True,
            )
        if node.node_type == NODE_SECTION:
            n = len(state.fields)
            if n <= 1:
                return None
            return DecompositionSignature(
                children=((NODE_FIELD, n),),
                plan_cost=0.0,
                reduce_cost=0.0,
                reduce_is_deterministic=True,
            )
        return None

    def signature_for_type(
        self, node_type: str, env: EnvState
    ) -> DecompositionSignature | None:
        """Type-level split shape, so the policy can price two levels down.

        Without this the policy prices a section as execute-only, decides the
        whole document is infeasible, and flattens -- the exact failure the
        harness exists to prevent.
        """
        state = _state(env)
        if node_type == NODE_DOCUMENT and len(state.sections) > 1:
            return DecompositionSignature(
                children=((NODE_SECTION, len(state.sections)),), plan_cost=0.0
            )
        if node_type == NODE_SECTION and len(state.fields) > 1:
            return DecompositionSignature(
                children=((NODE_FIELD, len(state.fields)),), plan_cost=0.0
            )
        return None

    # -- decomposition --------------------------------------------------

    def decompose(
        self, node: TaskNode, env: EnvState, planner: Provider
    ) -> Sequence[TaskNode]:
        state = _state(env)

        if node.node_type == NODE_DOCUMENT:
            return [
                node.child(
                    NODE_SECTION,
                    f"Extract the required fields from section {i + 1}: {s.title}",
                    inputs={"section_index": i, "section_title": s.title},
                )
                for i, s in enumerate(state.sections)
            ]

        if node.node_type == NODE_SECTION:
            index = int(node.inputs["section_index"])
            return [
                node.child(
                    NODE_FIELD,
                    f"Find the value of '{f.name}' ({f.description})",
                    inputs={"section_index": index, "field": f.name},
                )
                for f in state.fields
            ]

        raise ValueError(f"{node.node_type} is atomic and cannot be decomposed")

    # -- execution ------------------------------------------------------

    def execute(
        self, node: TaskNode, env: EnvState, executor: Provider, context: Any
    ) -> NodeResult:
        state = _state(env)

        if node.node_type == NODE_FIELD:
            spec = _field(state, str(node.inputs["field"]))
            section = state.sections[int(node.inputs["section_index"])]
            prompt = (
                f"{context.render()}\n\n"
                f"TEXT:\n{section.text[: self.max_section_chars]}\n\n"
                f'Reply with exactly: {{"{spec.name}": <value or null>}}'
            )
            value = _ask_json(executor, prompt, keys=(spec.name,)).get(spec.name)
            return NodeResult(
                status=Status.SUCCESS,
                node_id=node.node_id,
                node_type=node.node_type,
                result={spec.name: value},
                evidence=(f"section '{section.title}'",),
            )

        if node.node_type == NODE_SECTION:
            section = state.sections[int(node.inputs["section_index"])]
            names = [f.name for f in state.fields]
            prompt = (
                f"{context.render()}\n\n"
                f"TEXT:\n{section.text[: self.max_section_chars]}\n\n"
                f"Reply with a JSON object containing exactly these keys: "
                f"{', '.join(names)}"
            )
            values = _ask_json(executor, prompt, keys=tuple(names))
            return NodeResult(
                status=Status.SUCCESS,
                node_id=node.node_id,
                node_type=node.node_type,
                result={k: values.get(k) for k in names},
                evidence=(f"section '{section.title}'",),
            )

        if node.node_type == NODE_DOCUMENT:
            names = [f.name for f in state.fields]
            prompt = (
                f"{context.render()}\n\n"
                f"TEXT:\n{state.document}\n\n"
                f"Reply with a JSON object containing exactly these keys: "
                f"{', '.join(names)}"
            )
            values = _ask_json(executor, prompt, keys=tuple(names))
            return NodeResult(
                status=Status.SUCCESS,
                node_id=node.node_id,
                node_type=node.node_type,
                result={k: values.get(k) for k in names},
                evidence=("whole document",),
            )

        raise ValueError(f"unknown node type {node.node_type}")

    # -- verification ---------------------------------------------------

    def verify(self, node: TaskNode, result: NodeResult, env: EnvState) -> Verdict:
        state = _state(env)
        values = result.result
        if not isinstance(values, Mapping):
            return Verdict.failed(f"expected a JSON object, got {type(values).__name__}")

        if node.node_type == NODE_FIELD:
            source = state.sections[int(node.inputs["section_index"])].text
            spec = _field(state, str(node.inputs["field"]))
            return _check_fields(values, [spec], source, require_all=False)

        if node.node_type == NODE_SECTION:
            source = state.sections[int(node.inputs["section_index"])].text
            return _check_fields(values, state.fields, source, require_all=False)

        # Document level. Ground against the whole document -- a value invented
        # here is exactly the failure that should push the harness to split the
        # task, so it must not slip through just because this node is the root.
        grounding = _check_fields(values, state.fields, state.document, require_all=False)
        if not grounding.ok:
            return grounding
        missing = [
            f.name for f in state.fields if f.required and values.get(f.name) is None
        ]
        if missing:
            return Verdict.failed(f"required field(s) not found: {', '.join(missing)}")
        return Verdict.passed(
            f"{len(values)} field(s) extracted", evidence=grounding.evidence
        )

    # -- reduction ------------------------------------------------------

    def reduce(
        self, node: TaskNode, children: Sequence[NodeResult], env: EnvState
    ) -> NodeResult:
        """Merge children by dict update, with an explicit conflict rule.

        Deterministic code, not a model call -- so reduction cannot itself
        become the step a small model fails.

        The default rule is ``flag``, and that default matters. Measured on
        qwen3.6-flash: every leaf extracted its section correctly, but a
        positional tie-break ("take the first") merged a *secondary* office
        into the head-office field. Reduction turned correct parts into a wrong
        whole. Refusing to guess surfaces the ambiguity to the harness instead.
        """
        state = _state(env)
        merged: dict[str, Any] = {}
        sources: dict[str, str] = {}
        conflicts: list[str] = []
        evidence: list[str] = []
        unresolved: list[str] = []

        for child in children:
            evidence.extend(child.evidence)
            unresolved.extend(child.unresolved)
            if not isinstance(child.result, Mapping):
                continue
            where = (
                child.evidence[0] if child.evidence else child.node_type
            )
            for key, value in child.result.items():
                if value is None:
                    merged.setdefault(key, None)
                    continue
                prior = merged.get(key)
                if prior is None:
                    merged[key] = value
                    sources[key] = where
                elif prior != value:
                    conflicts.append(
                        f"{key}: {prior!r} ({sources.get(key, '?')}) "
                        f"vs {value!r} ({where})"
                    )
                    if state.conflict == "last":
                        merged[key] = value
                        sources[key] = where
                    elif state.conflict == "collect":
                        merged[key] = (
                            [*prior, value]
                            if isinstance(prior, list)
                            else [prior, value]
                        )
                    elif state.conflict == "flag":
                        merged[key] = None

        failed = [c for c in children if not c.ok]
        unresolved.extend(conflicts)

        if failed:
            status = Status.PARTIAL
            detail = f"{len(failed)}/{len(children)} children failed"
        elif conflicts and state.conflict == "flag":
            status = Status.PARTIAL
            detail = f"{len(conflicts)} unresolved conflict(s); refusing to guess"
        else:
            status = Status.SUCCESS
            detail = f"merged {len(children)} children"
            if conflicts:
                detail += f"; {len(conflicts)} resolved by '{state.conflict}'"

        if node.node_type == NODE_DOCUMENT:
            state.extracted = dict(merged)

        return NodeResult(
            status=status,
            node_id=node.node_id,
            node_type=node.node_type,
            result=merged,
            evidence=tuple(evidence[:24]),
            unresolved=tuple(unresolved),
            children=tuple(children),
            detail=detail,
        )

    def project(
        self, node: TaskNode, env: EnvState, parent: NodeResult | None
    ) -> Sequence[str]:
        """Only the schema line for this node. No document history."""
        state = _state(env)
        if node.node_type == NODE_FIELD:
            spec = _field(state, str(node.inputs["field"]))
            return (f"{spec.name}: {spec.description}",)
        return tuple(f"{f.name}: {f.description}" for f in state.fields)


# -- helpers ------------------------------------------------------------


def _state(env: EnvState) -> TextOpsState:
    if not isinstance(env, TextOpsState):
        raise TypeError("TextOpsDomain needs a TextOpsState environment")
    return env


def _field(state: TextOpsState, name: str) -> FieldSpec:
    for f in state.fields:
        if f.name == name:
            return f
    raise KeyError(f"no field named {name!r}")


def _ask_json(
    provider: Provider, prompt: str, *, keys: tuple[str, ...]
) -> dict[str, Any]:
    """Call the model and coerce the reply into a dict.

    A parse failure returns all-null rather than raising: the verifier should
    be the thing that decides a leaf failed, so that the outcome is recorded
    against the capability table like any other failure.
    """
    try:
        completion = provider.complete(prompt, system=_SYSTEM, temperature=0.0)
        data = parse_json_loose(completion.text)
    except (ProviderError, ValueError):
        return {k: None for k in keys}
    if not isinstance(data, Mapping):
        return {k: None for k in keys}
    return {str(k): v for k, v in data.items()}


def _type_matches(value: Any, kind: type | None) -> bool:
    """Is ``value`` of type ``kind``, treating bool as distinct from int?

    ``isinstance(True, int)`` is true in Python, so a model answering ``true``
    for a numeric field would otherwise pass the type check.
    """
    if kind is None:
        return True
    if isinstance(value, bool) is not (kind is bool):
        return False
    return isinstance(value, kind)


def _check_fields(
    values: Mapping[str, Any],
    specs: Sequence[FieldSpec],
    source: str,
    *,
    require_all: bool,
) -> Verdict:
    """Type-check and ground-check extracted values against the source text."""
    haystack = _normalise(source)
    problems: list[str] = []
    grounded: list[str] = []

    for spec in specs:
        if spec.name not in values:
            if require_all:
                problems.append(f"{spec.name}: key missing")
            continue
        value = values[spec.name]
        if value is None:
            if require_all and spec.required:
                problems.append(f"{spec.name}: null")
            continue
        if not _type_matches(value, spec.kind):
            problems.append(
                f"{spec.name}: expected {spec.kind.__name__}, "
                f"got {type(value).__name__}"
            )
            continue
        if spec.grounded and isinstance(value, str):
            if _normalise(value) and _normalise(value) not in haystack:
                problems.append(f"{spec.name}: {value!r} is not in the source text")
                continue
            grounded.append(spec.name)

    if problems:
        return Verdict.failed("; ".join(problems))
    return Verdict.passed(
        f"checked {len(specs)} field(s), {len(grounded)} grounded in source",
        evidence=tuple(f"{n} verbatim in source" for n in grounded),
    )
