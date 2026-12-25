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

from ..batching import BatchPlan
from ..context import UNTRUSTED_TEXT, GlobalGoal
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
NODE_SPAN = "span"  # a contiguous run of sections, when there are too many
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
    "Never invent a value. " + UNTRUSTED_TEXT
)


class TextOpsDomain(BaseDomain):
    """Extract a fixed schema of fields from every section of a document."""

    name = "textops"

    def __init__(
        self,
        *,
        max_section_chars: int = 1200,
        max_batch: int = 8,
        max_fan_out: int = 8,
    ) -> None:
        self.max_section_chars = max_section_chars
        #: Field leaves per batched call. 1 disables batching for this pack.
        self.max_batch = max_batch
        #: Children per split. A document with more sections than this is
        #: chunked into spans first, so fan-out stays bounded however long the
        #: document is -- the depth of the tree grows instead of its width.
        #: Must not exceed the harness's ``Budget.max_fan_in``.
        self.max_fan_out = max_fan_out

    # -- declarations ---------------------------------------------------

    def node_types(self) -> Mapping[str, float]:
        """Priors: the smaller the unit, the likelier a small model gets it.

        Deliberately pessimistic for the big units -- the harness should have
        to earn the right to run a whole document in one call.
        """
        return {
            NODE_DOCUMENT: 0.15,
            NODE_SPAN: 0.25,
            NODE_SECTION: 0.55,
            NODE_FIELD: 0.80,
        }

    def root(self, task: str, env: EnvState) -> TaskNode:
        state = _state(env)
        return TaskNode(
            node_type=NODE_DOCUMENT,
            goal=task,
            # Counts, not contents. Listing every field name here would put the
            # whole schema into INPUTS on every node, which is the same
            # leak the glossary used to cause -- the schema a node actually
            # needs arrives through ``project``.
            inputs={"sections": len(state.sections), "fields": len(state.fields)},
            constraints=(
                "Copy values verbatim from the text.",
                "Use null when the text does not contain the value.",
            ),
        )

    def global_goal(self, task: str, env: EnvState) -> GlobalGoal:
        """``G*`` -- what every node needs regardless of which subtree it is in.

        Deliberately *not* the field list. The glossary used to carry every
        field's description to every node at every depth, which made the
        global section grow with the task -- so a 128-field job put 4KB of
        schema in front of a leaf that needed one line of it. The schema is
        per-node evidence (``E_v``, see :meth:`project`), not a global
        invariant; only the rules that hold everywhere belong here.
        """
        return GlobalGoal(
            objective=task,
            invariants=(
                "Every value must appear verbatim in the text you were given.",
                "Never guess. null is a correct answer when the text is silent.",
            ),
        )

    def tools_for(self, node: TaskNode, env: EnvState) -> Sequence[ToolSpec]:
        return ()  # leaves answer with JSON; no tool calls needed

    def cache_inputs(self, node: TaskNode, env: EnvState) -> Any:
        state = _state(env)
        source, _ = self._source(node, state)
        specs = [
            (spec.name, spec.description, spec.grounded, repr(spec.kind), spec.required)
            for spec in self._fields_for(node, state)
        ]
        # ``_SYSTEM`` is sent with every leaf call but is not part of the
        # rendered context, so without it here a prompt edit would silently
        # serve answers generated under the previous wording.
        return source, specs, self.max_section_chars, _SYSTEM

    def siblings_are_independent(self, node: TaskNode, env: EnvState) -> bool:
        """Always true here: extraction is map-style.

        Section 7 does not depend on section 6, and the value of ``city`` does
        not depend on ``revenue``. One section failing says nothing about the
        others, so stopping at it would discard good work for no reason --
        measured at 65 points of yield when one section in sixteen failed.

        The reducer already handles a partial set: missing keys come back as
        ``None`` and the node reports PARTIAL, which lets the root escalate or
        retry exactly the part that is missing.
        """
        return True

    def fits(self, node: TaskNode, env: EnvState) -> bool:
        """Is this node's input small enough to put in front of the model?

        Two things can make a node too big, and both have to be checked or the
        harness fixes one axis while the other grows unchecked:

        * the **text** it must read -- bounded by splitting into spans
        * the **schema** it must answer for -- bounded by splitting into field
          groups

        A span of two sections with 128 fields to find is just as unreadable
        as a 128-section document, and only the second kind of split helps.
        Saying so here is what makes the policy split rather than retry.
        """
        state = _state(env)
        if node.node_type == NODE_FIELD:
            return True
        if self._too_wide(node, state):
            return False
        if node.node_type == NODE_SECTION:
            return True  # one section's text is capped by _ask's limit
        if node.node_type == NODE_DOCUMENT and "span" not in node.inputs:
            return len(state.document) <= self.max_section_chars
        start, end = self._range(node, state)
        size = sum(len(state.sections[i].text) + 2 for i in range(start, end))
        return size <= self.max_section_chars

    def _range(self, node: TaskNode, state: TextOpsState) -> tuple[int, int]:
        """The slice of sections a node covers. The whole document by default."""
        if "span" in node.inputs:
            start, end = node.inputs["span"]
            return int(start), int(end)
        return 0, len(state.sections)

    def _groups(self, count: int) -> list[tuple[int, int]]:
        """Cut ``count`` items into at most ``max_fan_out`` contiguous groups.

        Used for both axes: sections within a span, and fields within a node.
        Group size grows with the input so the *number* of children stays
        bounded -- 64 items become 8 groups of 8, and 512 become 8 groups of
        64 that each split again. Depth absorbs size, which is the premise:
        an unbounded fan-out would just move the context problem into the
        reducer.
        """
        if count <= self.max_fan_out:
            return [(i, i + 1) for i in range(count)]
        per = -(-count // self.max_fan_out)  # ceiling division
        return [(i, min(i + per, count)) for i in range(0, count, per)]

    def _too_wide(self, node: TaskNode, state: TextOpsState) -> bool:
        """Is this node responsible for more fields than it should answer at once?"""
        return len(self._fields_for(node, state)) > self.max_fan_out

    def signature(self, node: TaskNode, env: EnvState) -> DecompositionSignature | None:
        """Declared split shape.

        A node has two axes it can be cut along -- the **text** it reads and
        the **schema** it answers for. Text is cut first, and that order is
        load-bearing: cutting the schema first makes N children that each
        re-read the *same* full text, so the text axis never gets smaller and
        the work is multiplied by N for nothing. Narrowing the text first
        means the schema split, when it comes, happens over a small span.
        """
        state = _state(env)
        if node.node_type == NODE_FIELD:
            return None  # one field in one section is the leaf
        fields = self._fields_for(node, state)

        if node.node_type in (NODE_DOCUMENT, NODE_SPAN):
            start, end = self._range(node, state)
            n = end - start
            if n > 1:
                chunks = self._groups(n)
                child = NODE_SECTION if len(chunks) == n else NODE_SPAN
                return DecompositionSignature(
                    children=((child, len(chunks)),),
                    plan_cost=0.0,  # structural split: no model call
                    reduce_cost=0.0,
                    reduce_is_deterministic=True,
                )

        # Text is down to a single section (or this is a section node): now the
        # schema is the only thing left that can be too wide.
        if self._too_wide(node, state):
            return DecompositionSignature(
                children=((node.node_type, len(self._groups(len(fields)))),),
                plan_cost=0.0,
                reduce_cost=0.0,
                reduce_is_deterministic=True,
            )
        if len(fields) <= 1:
            return None
        return DecompositionSignature(
            children=((NODE_FIELD, len(fields)),),
            plan_cost=0.0,
            reduce_cost=0.0,
            reduce_is_deterministic=True,
        )

    def signature_for_type(
        self, node_type: str, env: EnvState
    ) -> DecompositionSignature | None:
        """Type-level split shape, so the policy can price two levels down.

        Without this the policy prices a section as execute-only, decides the
        whole document is infeasible, and flattens -- the exact failure the
        harness exists to prevent.
        """
        state = _state(env)
        if node_type in (NODE_DOCUMENT, NODE_SPAN) and len(state.sections) > 1:
            chunks = self._groups(len(state.sections))
            child = NODE_SECTION if len(chunks) == len(state.sections) else NODE_SPAN
            return DecompositionSignature(
                children=((child, len(chunks)),), plan_cost=0.0
            )
        if node_type == NODE_SECTION and len(state.fields) > 1:
            return DecompositionSignature(
                children=((NODE_FIELD, len(state.fields)),), plan_cost=0.0
            )
        return None

    # -- decomposition --------------------------------------------------

    def _split_schema(self, node: TaskNode, state: TextOpsState) -> list[TaskNode]:
        """Cut a node's field list into groups, keeping its text range.

        The second axis of recursion. A node answering for 128 fields is
        unreadable however short its text is, so it becomes N nodes of the
        same type, each owning a slice of the schema. The slices meet again in
        ``reduce``, which merges disjoint key sets without conflict.
        """
        fields = self._fields_for(node, state)
        keep = {
            k: v for k, v in node.inputs.items() if k in ("section_index", "span")
        }
        return [
            node.child(
                node.node_type,
                f"{node.goal} (fields {lo + 1}-{hi})",
                inputs={**keep, "fields": tuple(f.name for f in fields[lo:hi])},
            )
            for lo, hi in self._groups(len(fields))
        ]

    def _split_range(
        self, node: TaskNode, env: EnvState, planner: Provider
    ) -> Sequence[TaskNode]:
        """Split a document or span into sections, or into narrower spans.

        One method for both because they are the same operation at different
        scales: take the range this node owns, cut it into at most
        ``max_fan_out`` pieces, and hand each piece to a child. A piece that is
        a single section becomes a section node; anything wider stays a span
        and gets cut again. That is how an arbitrarily long document reaches
        leaf size without any node ever seeing more than it can hold.
        """
        state = _state(env)
        start, end = self._range(node, state)
        n = end - start
        fields = self._fields_for(node, state)

        # Text first, schema second -- see ``signature`` for why the order
        # matters. Only once the text is down to one section is the schema
        # the thing left to cut.
        if n <= 1:
            if self._too_wide(node, state):
                return self._split_schema(node, state)
            return [
                node.child(
                    NODE_FIELD,
                    f"Find the value of '{f.name}' ({f.description})",
                    inputs={"section_index": start, "field": f.name},
                )
                for f in fields
            ]

        # A node that owns a slice of the schema passes that slice down; one
        # that owns all of it passes nothing and children default to all.
        inherited = (
            {"fields": tuple(f.name for f in fields)}
            if len(fields) != len(state.fields)
            else {}
        )

        children: list[TaskNode] = []
        for lo, hi in self._groups(n):
            lo, hi = start + lo, start + hi
            if hi - lo == 1:
                s = state.sections[lo]
                children.append(
                    node.child(
                        NODE_SECTION,
                        f"Extract the required fields from section {lo + 1}: {s.title}",
                        inputs={
                            "section_index": lo,
                            "section_title": s.title,
                            **inherited,
                        },
                    )
                )
            else:
                children.append(
                    node.child(
                        NODE_SPAN,
                        f"Extract the required fields from sections {lo + 1}-{hi}",
                        inputs={"span": (lo, hi), **inherited},
                    )
                )
        return children

    decompose_document = _split_range
    decompose_span = _split_range

    def decompose_section(
        self, node: TaskNode, env: EnvState, planner: Provider
    ) -> Sequence[TaskNode]:
        """Split a section by field, or by field group if the schema is wide."""
        state = _state(env)
        if self._too_wide(node, state):
            return self._split_schema(node, state)

        index = int(node.inputs["section_index"])
        return [
            node.child(
                NODE_FIELD,
                f"Find the value of '{f.name}' ({f.description})",
                inputs={"section_index": index, "field": f.name},
            )
            for f in self._fields_for(node, state)
        ]

    # -- execution ------------------------------------------------------

    def _ask(
        self,
        executor: Provider,
        context: Any,
        text: str,
        names: Sequence[str],
        *,
        limit: int | None = None,
    ) -> dict[str, Any]:
        """One model call asking for exactly ``names`` out of ``text``.

        ``limit`` caps section text so one oversized section cannot blow a
        small model's context. It defaults to no cap: truncating a *document*
        would silently delete the answer, and a missing value is far harder to
        notice than a slow call.
        """
        shape = (
            f'Reply with exactly: {{"{names[0]}": <value or null>}}'
            if len(names) == 1
            else "Reply with a JSON object containing exactly these keys: "
            + ", ".join(names)
        )
        body = text if limit is None else text[:limit]
        prompt = f"{context.render()}\n\nTEXT:\n{body}\n\n{shape}"
        values = _ask_json(executor, prompt, keys=tuple(names))
        return {k: values.get(k) for k in names}

    def _source(self, node: TaskNode, state: TextOpsState) -> tuple[str, str]:
        """The text a node reads, and a label naming where it came from.

        One place that answers "what does this node see?", so the four execute
        methods and the four verifiers cannot drift apart -- a verifier
        grounding against different text than the executor was given is a
        silent, confusing failure.
        """
        if node.node_type == NODE_DOCUMENT and "span" not in node.inputs:
            return state.document, "whole document"
        if node.node_type in (NODE_FIELD, NODE_SECTION):
            section = state.sections[int(node.inputs["section_index"])]
            return section.text, f"section '{section.title}'"
        start, end = self._range(node, state)
        text = "\n\n".join(s.text for s in state.sections[start:end])
        return text, f"sections {start + 1}-{end}"

    def _run(
        self, node: TaskNode, env: EnvState, executor: Provider, context: Any
    ) -> NodeResult:
        """Ask for this node's fields out of this node's text.

        Every node type runs the same way; only the slice differs, and both
        slices come from ``_source`` and ``_fields_for``. The document node is
        the one exception: it gets no character cap, because truncating a
        whole document would silently delete the answer, and a missing value
        is far harder to notice than a slow call.
        """
        state = _state(env)
        text, where = self._source(node, state)
        if node.node_type == NODE_FIELD:
            names = [str(node.inputs["field"])]
        else:
            names = [f.name for f in self._fields_for(node, state)]
        whole_document = node.node_type == NODE_DOCUMENT and "span" not in node.inputs
        values = self._ask(
            executor,
            context,
            text,
            names,
            limit=None if whole_document else self.max_section_chars,
        )
        return self.leaf(node, values, (where,))

    execute_field = _run
    execute_section = _run
    execute_span = _run
    execute_document = _run

    # -- batched execution ----------------------------------------------

    def batch_plan(self, nodes: Sequence[TaskNode], env: EnvState) -> BatchPlan:
        """Field leaves of one section may share a call.

        They already share the section text, so batching them removes N-1
        copies of the same document from the wire as well as N-1 round trips.
        The cap exists because a small model's accuracy falls off with the
        number of simultaneous questions -- which is the failure the verifier
        catches, item by item, before anything is accepted.
        """
        if not nodes or any(n.node_type != NODE_FIELD for n in nodes):
            return BatchPlan(size=1)
        sections = {n.inputs.get("section_index") for n in nodes}
        if len(sections) != 1:
            return BatchPlan(size=1)  # different sections, different text
        return BatchPlan(size=self.max_batch, node_type=NODE_FIELD)

    def execute_batch(
        self,
        nodes: Sequence[TaskNode],
        env: EnvState,
        executor: Provider,
        contexts: Sequence[Any],
    ) -> Sequence[NodeResult]:
        """Ask for every field in the group with one call, one section of text.

        The reply is split back out per node, and each node's slice is returned
        as its own result so the kernel can verify it on its own terms.
        """
        state = _state(env)
        section = state.sections[int(nodes[0].inputs["section_index"])]
        names = [str(n.inputs["field"]) for n in nodes]
        values = self._ask(
            executor, contexts[0], section.text, names, limit=self.max_section_chars
        )
        return [
            self.leaf(n, {name: values.get(name)}, (f"section '{section.title}'",))
            for n, name in zip(nodes, names, strict=True)
        ]

    # -- verification ---------------------------------------------------

    def _check(self, node: TaskNode, result: NodeResult, env: EnvState) -> Verdict:
        """Type-check and ground every value against the text this node saw.

        Uses the same ``_source`` and ``_fields_for`` as execution, so the
        verifier can never ground against different text than the executor was
        given -- a mismatch there would reject correct answers for reasons no
        log would explain.
        """
        state = _state(env)
        values = _as_mapping(result)
        if values is None:
            return _not_an_object(result)
        source, _ = self._source(node, state)
        if node.node_type == NODE_FIELD:
            specs = [_field(state, str(node.inputs["field"]))]
        else:
            specs = self._fields_for(node, state)
        return _check_fields(values, specs, source, require_all=False)

    verify_field = _check
    verify_section = _check
    verify_span = _check

    def verify_document(
        self, node: TaskNode, result: NodeResult, env: EnvState
    ) -> Verdict:
        """Ground against the whole document, then require every field.

        The root is not exempt from grounding: a value invented here is exactly
        the failure that should push the harness to split the task. It carries
        the extra requirement that nothing required is still missing, because
        the root is the only node that answers for the task as a whole.
        """
        grounding = self._check(node, result, env)
        if not grounding.ok:
            return grounding

        state = _state(env)
        values = _as_mapping(result) or {}
        missing = [
            spec.name
            for spec in self._fields_for(node, state)
            if spec.required and values.get(spec.name) is None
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
        """The schema lines this node needs -- and only those.

        A field leaf needs one line. A wider node needs the fields it could
        plausibly contain, which is bounded by ``max_fan_out``: if the schema
        is bigger than that, the node is split by *field group* rather than
        handed the whole schema. That bound is what keeps a node's context
        independent of the task's size; without it the schema alone grows
        without limit and no amount of splitting the *text* helps.
        """
        state = _state(env)
        if node.node_type == NODE_FIELD:
            spec = _field(state, str(node.inputs["field"]))
            return (f"{spec.name}: {spec.description}",)
        return tuple(f"{f.name}: {f.description}" for f in self._fields_for(node, state))

    def _fields_for(self, node: TaskNode, state: TextOpsState) -> list[FieldSpec]:
        """The fields this node is responsible for.

        Defaults to all of them; a node carrying a ``fields`` binding owns
        just that slice, which is how a schema wider than ``max_fan_out`` gets
        divided up instead of being repeated whole at every node.
        """
        if node.node_type == NODE_FIELD:
            return [_field(state, str(node.inputs["field"]))]
        if "fields" in node.inputs and isinstance(node.inputs["fields"], tuple):
            wanted = set(node.inputs["fields"])
            return [f for f in state.fields if f.name in wanted]
        return list(state.fields)


# -- helpers ------------------------------------------------------------


def _as_mapping(result: NodeResult) -> Mapping[str, Any] | None:
    """The extracted values, or ``None`` if the model did not return an object."""
    return result.result if isinstance(result.result, Mapping) else None


def _not_an_object(result: NodeResult) -> Verdict:
    return Verdict.failed(f"expected a JSON object, got {type(result.result).__name__}")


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
