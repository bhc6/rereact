"""The recursive kernel.

``solve(node)`` is the whole thing::

    1. ask the policy: execute, decompose, or escalate?
    2. EXECUTE   -> run the leaf, verify it, retry on failure (each retry must
                    differ), escalate on the last attempt
       DECOMPOSE -> plan children, solve each recursively, reduce
       ESCALATE  -> re-enter at a higher tier
    3. record the verified outcome against (model, node_type) so the next run
       routes better

Two invariants hold everywhere:

* a child's context is assembled from projections, never inherited wholesale
* a node's success comes from the verifier, never from the model's own claim
"""

from __future__ import annotations

import json
import warnings
from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from typing import Any

from .batching import BatchingDomain, groups
from .capability import CapabilityTable, Ladder
from .concurrency import Parallelism, ResultCache, map_siblings
from .context import GlobalGoal, NodeContext, digest_siblings
from .domain import DomainPack, EnvState
from .errors import BudgetExhausted, DomainError, FanInExceeded, ProviderError
from .policy import Budget, Option, Policy, RetryPolicy, batch_key
from .providers.base import Provider
from .trace import RunContext, RunReport
from .types import Decision, NodeResult, Status, TaskNode, Verdict


@dataclass(frozen=True, slots=True)
class Run:
    """Shared run state and the worker budget available to this subtree."""

    env: EnvState
    ctx: RunContext
    goal: GlobalGoal
    workers: int = 1


@dataclass(slots=True)
class Harness:
    """Runs tasks for one domain over a ladder of models."""

    domain: DomainPack
    providers: dict[str, Provider]
    ladder: Ladder
    capability: CapabilityTable = field(default_factory=CapabilityTable)
    budget: Budget = field(default_factory=Budget)
    retry: RetryPolicy = field(default_factory=RetryPolicy)
    tau: float = 0.85
    learn: bool = True
    trace: bool = True
    #: Deprecated, retained in its original positional slot for compatibility.
    system_prompt: str | None = None
    #: Sibling concurrency. Default is sequential; raise it for domains whose
    #: leaves are independent and I/O-bound, which is the common case.
    parallelism: Parallelism = field(default_factory=Parallelism)
    #: Reuse of verified leaf results, keyed on the assembled context.
    #: ``None`` disables caching entirely.
    cache: ResultCache | None = None
    #: Decision rule. Defaults to the priced three-way policy; baselines pass a
    #: fixed rule instead, which is what makes them the *same* kernel rather
    #: than a parallel implementation that can drift out of sync.
    policy: Policy | None = None

    def __post_init__(self) -> None:
        if self.system_prompt is not None:
            warnings.warn(
                "Harness.system_prompt is deprecated and has no effect. "
                "Configure the system prompt in the domain or provider.",
                DeprecationWarning,
                stacklevel=3,
            )
        missing = [t.model_id for t in self.ladder.tiers if t.model_id not in self.providers]
        if missing:
            raise DomainError(f"no provider for ladder tier(s): {', '.join(missing)}")
        for node_type, prior in self.domain.node_types().items():
            self.capability.set_prior(node_type, prior)
        if self.policy is None:
            self.policy = Policy(
                ladder=self.ladder,
                capability=self.capability,
                budget=self.budget,
                retry=self.retry,
                tau=self.tau,
            )

    # -- entry point ----------------------------------------------------

    def run(self, task: str, env: EnvState | None = None) -> RunReport:
        """Solve ``task`` and return the result plus the full record."""
        env = env if env is not None else EnvState()
        run = RunContext(self.budget, trace=self.trace)
        goal = self.domain.global_goal(task, env)
        root = self.domain.root(task, env)
        state = Run(env=env, ctx=run, goal=goal, workers=self.parallelism.max_workers)
        error: str | None = None

        try:
            result = self._solve(root, state, parent_result=None, siblings=())
        except BudgetExhausted as exc:
            error = str(exc)
            result = NodeResult(
                status=Status.BUDGET_EXHAUSTED,
                node_id=root.node_id,
                node_type=root.node_type,
                detail=str(exc),
            )
        except DomainError as exc:
            error = f"domain error: {exc}"
            result = NodeResult(
                status=Status.FAILURE,
                node_id=root.node_id,
                node_type=root.node_type,
                detail=str(exc),
            )

        run.finish()
        return RunReport(
            task=task,
            result=result,
            stats=run.stats,
            events=tuple(run.events),
            final_state=env.snapshot(),
            error=error,
        )

    # -- recursion ------------------------------------------------------

    def _solve(
        self,
        node: TaskNode,
        r: Run,
        *,
        parent_result: NodeResult | None,
        siblings: Sequence[NodeResult],
        model_id: str | None = None,
    ) -> NodeResult:
        r.ctx.deepen(node.depth)
        r.ctx.check()

        model_id = model_id or self.ladder.base.model_id
        at_depth_limit = node.depth + 1 >= self.budget.max_depth
        signature = None if at_depth_limit else self.domain.signature(node, r.env)

        # A node whose input cannot be assembled is not "hard", it is
        # unreadable -- retrying or buying a bigger model at the same window
        # does not help. Splitting is the only move, so EXECUTE is taken off
        # the table entirely rather than priced and lost on cost.
        fits = self.policy.force_flat or self.domain.fits(node, r.env)
        if not fits and signature is None:
            return NodeResult(
                status=Status.FAILURE,
                node_id=node.node_id,
                node_type=node.node_type,
                decision=Decision.FAIL,
                model_id=model_id,
                detail="input is too large to assemble and cannot be split further",
            )

        def lookahead(node_type: str) -> Any:
            return self.domain.signature_for_type(node_type, r.env)

        if fits:
            option = self.policy.choose(
                model_id,
                node.node_type,
                depth=node.depth,
                signature=signature,
                can_decompose=signature is not None,
                lookahead=lookahead,
            )
        else:
            option = Option(
                decision=Decision.DECOMPOSE,
                model_id=model_id,
                p_success=1.0,
                expected_cost=0.0,
                detail="input too large to execute; splitting",
            )
        r.ctx.log(
            "decide",
            node,
            option.detail,
            decision=option.decision.value,
            model=option.model_id,
            p=round(option.p_success, 4),
            cost=round(option.expected_cost, 4),
        )

        if option.decision is Decision.FAIL:
            return NodeResult(
                status=Status.FAILURE,
                node_id=node.node_id,
                node_type=node.node_type,
                decision=Decision.FAIL,
                model_id=model_id,
                detail=option.detail,
            )

        if option.decision is Decision.ESCALATE:
            # Only buy a bigger model once splitting is off the table. The
            # whole premise is that depth is cheaper than parameters.
            if signature is not None:
                r.ctx.log("decompose-first", node, "split before escalating")
                return self._decompose(
                    node,
                    r,
                    model_id=model_id,
                    parent_result=parent_result,
                )
            r.ctx.count("escalations")
            r.ctx.log("escalate", node, f"{model_id} -> {option.model_id}")
            return self._solve(
                node,
                r,
                parent_result=parent_result,
                siblings=siblings,
                model_id=option.model_id,
            )

        if option.decision is Decision.DECOMPOSE:
            return self._decompose(
                node, r, model_id=option.model_id, parent_result=parent_result
            )

        result = self._execute(
            node,
            r,
            model_id=option.model_id,
            parent_result=parent_result,
            siblings=siblings,
            # Escalating costs money; splitting usually does not. In a
            # small-model-first harness the cheap move is tried first, so a
            # node that can still be split does not buy its way out.
            may_escalate=signature is None,
        )

        # As-needed decomposition. Up-front estimates are worst at cold start,
        # exactly when the harness has no data -- so a failed execution is the
        # strongest evidence available that this node is too big, and it is
        # acted on rather than merely logged. This is ADaPT's core move:
        # "intervening only if the task is too complex for the executor".
        if not result.ok and signature is not None and self.policy.adaptive:
            r.ctx.log("fallback", node, "executor failed; decomposing instead")
            fallback = self._decompose(
                node,
                r,
                model_id=self.ladder.base.model_id,
                # The failed attempt is a finished result *about this node*,
                # and it is the most informative thing the children can be
                # given: it says what was tried here and how it went wrong.
                # Passing the grandparent's result instead would discard the
                # one piece of evidence this level actually produced.
                parent_result=result,
            )
            if fallback.ok or not result.children:
                return fallback
        return result

    # -- leaf machinery -------------------------------------------------

    def _context(
        self,
        node: TaskNode,
        r: Run,
        *,
        parent_result: NodeResult | None,
        siblings: Sequence[NodeResult] = (),
        attempt: int = 1,
        last_failure: str | None = None,
    ) -> NodeContext:
        """Assemble ``C_v``.

        The one place the kernel builds a node's *context object*, so the
        projection rule -- a node never inherits its parent's transcript --
        holds for every path through the kernel, batched or not. A domain may
        still build its own request text without calling ``render()`` (LongMem
        does), so this is not the only place a prompt is written.
        """
        context = NodeContext(
            node=node,
            global_goal=r.goal,
            parent_bindings=dict(node.inputs),
            evidence=tuple(self.domain.project(node, r.env, parent_result)),
            tools=tuple(self.domain.tools_for(node, r.env)),
            sibling_digest=digest_siblings(siblings),
            attempt=attempt,
            last_failure=last_failure if self.retry.require_difference else None,
        )
        omitted = context.omitted_rules()
        if omitted:
            r.ctx.log(
                "rules_omitted",
                node,
                f"{len(omitted)} rule(s) did not fit in NodeContext.render()'s budget",
                rules=omitted,
            )
        return context

    def _accept(
        self,
        node: TaskNode,
        candidate: NodeResult,
        r: Run,
        *,
        model_id: str,
        attempt: int = 1,
        stat_key: str | None = None,
    ) -> Verdict:
        """Verify one leaf's output, record the outcome, apply its delta.

        The single gate through which a leaf becomes a success. Both the
        one-at-a-time path and the batched path go through it, so an answer
        obtained in a batch is held to exactly the same check as a solo one --
        batching changes how answers are obtained, never how they are judged.

        ``stat_key`` is the capability key the outcome is recorded under; the
        batched path passes a width-specific one so batched results never
        contaminate the solo estimate that drives decomposition.
        """
        candidate.model_id = model_id
        candidate.attempts = attempt
        candidate.decision = Decision.EXECUTE

        verdict = self.domain.verify(node, candidate, r.env)
        if self.learn:
            self.capability.record(model_id, stat_key or node.node_type, verdict.ok)

        if verdict.ok:
            candidate.status = Status.SUCCESS
            candidate.evidence = tuple(candidate.evidence) + tuple(verdict.evidence)
            if candidate.state_delta:
                r.env.apply_delta(candidate.state_delta)
        else:
            r.ctx.count("verifier_failures")
            candidate.status = Status.FAILURE
            candidate.detail = verdict.detail or "verification failed"
        return verdict

    def _cache_key(self, model_id: str, context: NodeContext, env: EnvState) -> str:
        """Include the source and verification inputs added outside NodeContext."""
        node = context.node
        extra = getattr(self.domain, "cache_inputs", None)
        identity = json.dumps(
            (self.domain.name, context.render(), extra(node, env) if extra else None),
            sort_keys=True,
            ensure_ascii=False,
        )
        return ResultCache.key(model_id, node.node_type, identity)

    def _reuse(
        self,
        node: TaskNode,
        cached: NodeResult,
        r: Run,
        model_id: str,
    ) -> NodeResult:
        """Adopt a cached result for this node."""
        reused = replace(
            cached,
            node_id=node.node_id,
            children=(),
            detail=f"{cached.detail} (cached)".strip(),
        )
        r.ctx.log("cache-hit", node, "reused a verified result", model=model_id)
        if reused.state_delta:
            r.env.apply_delta(reused.state_delta)
        return reused

    # -- leaf execution -------------------------------------------------

    def _execute(
        self,
        node: TaskNode,
        r: Run,
        *,
        model_id: str,
        parent_result: NodeResult | None,
        siblings: Sequence[NodeResult],
        may_escalate: bool = True,
    ) -> NodeResult:
        r.ctx.count("leaves")
        last_failure: str | None = None
        result: NodeResult | None = None

        for attempt in range(1, self.retry.max_attempts + 1):
            if attempt > 1:
                r.ctx.count("retries")

            # Last attempt on a leaf that keeps failing: move up a tier rather
            # than spend another identical call at this one. Suppressed when
            # the node can still be decomposed -- splitting is cheaper.
            if (
                may_escalate
                and self.retry.escalate_on_last
                and attempt == self.retry.max_attempts
                and last_failure is not None
            ):
                higher = self.ladder.above(model_id)
                if higher:
                    r.ctx.count("escalations")
                    r.ctx.log("escalate", node, f"{model_id} -> {higher[0].model_id} (retry)")
                    model_id = higher[0].model_id

            context = self._context(
                node,
                r,
                parent_result=parent_result,
                siblings=siblings,
                attempt=attempt,
                last_failure=last_failure,
            )

            # Cache lookup. Keyed on the assembled context, so a hit means
            # genuinely the same problem posed to the same model -- not merely
            # a similar-looking goal string.
            cache_key: str | None = None
            if self.cache is not None and last_failure is None:
                cache_key = self._cache_key(model_id, context, r.env)
                hit, cached = self.cache.get(cache_key)
                r.ctx.count("cache_hits" if hit else "cache_misses")
                if hit:
                    return self._reuse(node, cached, r, model_id)

            r.ctx.charge(calls=1, cost=self.ladder.get(model_id).cost_per_call)
            r.ctx.count("prompt_tokens", context.approx_tokens())

            # A provider that refuses one leaf must not end the run. Measured
            # on LongMemEval: two of sixty questions died outright because a
            # content filter rejected a single session out of fifty, and the
            # exception unwound past forty-nine good results. A refusal is a
            # failed leaf -- retried, escalated or routed around like any
            # other, and recorded so the policy learns from it.
            try:
                candidate = self.domain.execute(
                    node, r.env, self.providers[model_id], context
                )
            except (DomainError, ProviderError) as exc:
                last_failure = f"{type(exc).__name__}: {exc}"
                r.ctx.log(
                    "execute-error", node, last_failure, model=model_id, attempt=attempt
                )
                if self.learn:
                    self.capability.record(model_id, node.node_type, False)
                result = NodeResult(
                    status=Status.FAILURE,
                    node_id=node.node_id,
                    node_type=node.node_type,
                    model_id=model_id,
                    decision=Decision.EXECUTE,
                    detail=last_failure,
                )
                if r.ctx.remaining_calls() <= 0:
                    break
                continue
            verdict = self._accept(
                node, candidate, r, model_id=model_id, attempt=attempt
            )
            r.ctx.log(
                "execute",
                node,
                verdict.detail,
                model=model_id,
                attempt=attempt,
                verified=verdict.ok,
            )

            if verdict.ok:
                # Store only verified successes: caching a failure would make
                # the next retry return it instantly and never improve.
                if self.cache is not None and cache_key is not None:
                    self.cache.put(cache_key, candidate)
                return candidate

            last_failure = candidate.detail
            result = candidate

            if r.ctx.remaining_calls() <= 0:
                break

        final = result or NodeResult(
            status=Status.FAILURE,
            node_id=node.node_id,
            node_type=node.node_type,
            model_id=model_id,
            decision=Decision.EXECUTE,
        )
        final.status = Status.FAILURE
        final.unresolved = tuple(final.unresolved) + (node.goal,)
        return final

    # -- batched execution ----------------------------------------------

    def _try_batch(
        self,
        children: Sequence[TaskNode],
        r: Run,
        *,
        model_id: str,
        parent_result: NodeResult | None,
    ) -> list[NodeResult] | None:
        """Answer sibling leaves in grouped calls, or ``None`` to use the
        normal one-node-at-a-time path.

        Batching is skipped unless the domain opts in *and* every child is a
        leaf the policy would execute anyway. A child that should be decomposed
        must not be collapsed into a shared prompt -- that would undo the
        harness's whole premise to save a call.
        """
        if not isinstance(self.domain, BatchingDomain) or not children:
            return None

        for child in children:
            if self.domain.signature(child, r.env) is not None:
                return None  # at least one child wants splitting; batching is wrong

        plan = self.domain.batch_plan(children, r.env)
        if not plan.enabled:
            return None

        # The domain says how many leaves *may* share a call; the policy says
        # how many this model has earned the right to take. Width is priced on
        # verified outcomes exactly like depth is -- a model that cannot hold N
        # questions at once turns one saved call into N+1 spent ones.
        width = self.policy.batch_width(model_id, children[0].node_type, plan.size)
        if width <= 1:
            return None
        plan = replace(plan, size=width)

        out: list[NodeResult] = []
        for group in groups(children, plan):
            if len(group) == 1:
                out.append(
                    self._solve(
                        group[0], r, parent_result=parent_result, siblings=()
                    )
                )
            else:
                out.extend(
                    self._run_batch(
                        group,
                        r,
                        model_id=model_id,
                        parent_result=parent_result,
                    )
                )
            if not out[-1].ok and not self.domain.siblings_are_independent(
                children[0], r.env
            ):
                break  # same short-circuit as the sequential path
        return out

    def _run_batch(
        self,
        group: Sequence[TaskNode],
        r: Run,
        *,
        model_id: str,
        parent_result: NodeResult | None,
    ) -> list[NodeResult]:
        """One call for ``group``; every item verified separately.

        Items that fail verification are re-run alone through the full policy
        path -- retries, escalation and decomposition all still available. So
        the worst case is one wasted call, and the best case is N calls
        collapsed into 1. Nothing is accepted that a solo run would reject.
        """
        contexts = [
            self._context(n, r, parent_result=parent_result) for n in group
        ]

        cached: list[NodeResult | None] = [None] * len(group)
        if self.cache is not None:
            keys = [self._cache_key(model_id, ctx, r.env) for ctx in contexts]
            for i, node in enumerate(group):
                hit, value = self.cache.get(keys[i])
                r.ctx.count("cache_hits" if hit else "cache_misses")
                if hit:
                    cached[i] = self._reuse(node, value, r, model_id)

        todo = [i for i, c in enumerate(cached) if c is None]
        if not todo:
            return [c for c in cached if c is not None]

        r.ctx.charge(calls=1, cost=self.ladder.get(model_id).cost_per_call)
        r.ctx.count("batched_calls")
        r.ctx.count("prompt_tokens", max(contexts[i].approx_tokens() for i in todo))

        nodes = [group[i] for i in todo]
        r.ctx.log("batch", nodes[0], f"{len(nodes)} leaves in one call", model=model_id)
        stat_key = batch_key(nodes[0].node_type, len(nodes))

        try:
            answers = list(
                self.domain.execute_batch(
                    nodes, r.env, self.providers[model_id], [contexts[i] for i in todo]
                )
            )
        except (DomainError, ProviderError) as exc:
            answers = []
            r.ctx.log("batch-error", nodes[0], str(exc), model=model_id)

        if len(answers) != len(nodes):
            # A misaligned return means we cannot tell which answer belongs to
            # which node. Guessing would corrupt results, so the batch is
            # discarded and every node is re-run on its own. Record it against
            # this width so the policy stops choosing it.
            r.ctx.log(
                "batch-misaligned",
                nodes[0],
                f"expected {len(nodes)} results, got {len(answers)}",
            )
            if self.learn:
                self.capability.record(model_id, stat_key, False)
            answers = []

        # ``answers`` is now either empty (discarded) or exactly one per node,
        # so this zip never truncates silently.
        for slot, node, answer in zip(todo, nodes, answers, strict=False):
            verdict = self._accept(
                node, answer, r, model_id=model_id, stat_key=stat_key
            )
            r.ctx.log("execute", node, verdict.detail, model=model_id, verified=verdict.ok)
            if verdict.ok:
                r.ctx.count("leaves")
                # One call answered this leaf *and* its batch-mates, so the
                # call it would have cost alone is the saving. Counted only on
                # success: an item the batch got wrong is re-run solo and pays
                # for itself there.
                r.ctx.count("calls_saved")
                cached[slot] = answer
                if self.cache is not None:
                    self.cache.put(keys[slot], answer)

        # The batch itself cost one call, so the first success it delivered is
        # not a saving -- only the rest are.
        if any(cached[i] is not None for i in todo):
            r.ctx.count("calls_saved", -1)

        # Anything the batch did not settle gets the full solo treatment.
        for i, node in enumerate(group):
            if cached[i] is None:
                r.ctx.count("batch_fallbacks")
                cached[i] = self._solve(
                    node, r, parent_result=parent_result, siblings=()
                )
        return [c for c in cached if c is not None]

    # -- decomposition --------------------------------------------------

    def _decompose(
        self,
        node: TaskNode,
        r: Run,
        *,
        model_id: str,
        parent_result: NodeResult | None,
    ) -> NodeResult:
        planner = self.providers[model_id]
        # A structural split costs no model call; a pack that does call the
        # planner charges for it inside ``decompose``.
        r.ctx.check()

        children = list(self.domain.decompose(node, r.env, planner))
        r.ctx.count("decompositions")
        r.ctx.log("decompose", node, f"{len(children)} children", model=model_id)

        if not children:
            raise DomainError(f"decompose() returned no children for {node.node_type}")
        if len(children) > self.budget.max_fan_in:
            raise FanInExceeded(
                f"{node.node_type} produced {len(children)} children, "
                f"max_fan_in={self.budget.max_fan_in}; the planner must chunk"
            )

        # Siblings share only the parent's bindings, so they are independent
        # and can run concurrently. Wall-clock then tracks tree *depth* rather
        # than node count. Order is preserved either way, so a parallel run and
        # a sequential one produce the same tree.
        concurrent_group = self.parallelism.enabled and len(children) >= self.parallelism.min_batch
        width = min(r.workers, len(children)) if concurrent_group else 1
        child_run = replace(r, workers=r.workers // width)
        completed: list[NodeResult] = []

        # What a child is told its parent established. The node being split
        # has not produced a result yet -- that is what its children are for --
        # so the honest value is what *this* node was handed, carrying the
        # nearest completed ancestor down the tree.
        #
        # This was the hole in the downward residual: ``_decompose`` passed its
        # caller's ``parent_result`` through unchanged, so a child could never
        # learn anything a level above had worked out. Where an executed node
        # later decomposes as a fallback, that failed attempt IS a finished
        # result about this node, and it is the useful thing to hand down.
        handed_down = parent_result

        def solve_child(child: TaskNode) -> NodeResult:
            # In parallel mode a child cannot see its siblings' results --
            # they have not finished yet. That is a real constraint, not an
            # oversight: a domain whose children depend on each other must
            # keep ``max_workers=1`` or express the dependency as depth.
            seen = () if concurrent_group else tuple(completed)
            return self._solve(
                child,
                child_run,
                parent_result=handed_down,
                siblings=seen,
            )

        def record(result: NodeResult) -> NodeResult:
            completed.append(result)
            return result

        # Stop at the first failed child, or carry on past it? Ordered plans
        # want the former -- later steps are meaningless once an earlier one
        # fails. Independent children want the latter, and badly: measured,
        # stopping early on a map-style fan-out threw away fifteen good
        # sections to punish one bad one, costing 65 points of yield. The
        # domain is the only thing that knows which kind it has.
        independent = self.domain.siblings_are_independent(node, r.env)
        halt = None if independent else (lambda res: not res.ok)

        batched = self._try_batch(
            children, r, model_id=model_id, parent_result=parent_result
        )
        if batched is not None:
            results = batched
            completed = list(results)
        elif width > 1:
            r.ctx.count("parallel_batches")
            r.ctx.log("parallel", node, f"{len(children)} siblings on {width} workers")
            limits = replace(self.parallelism, max_workers=width)
            results = map_siblings(children, solve_child, limits, stop_early=halt)
            completed = list(results)
        else:
            results = []
            for child in children:
                result = record(solve_child(child))
                results.append(result)
                if halt is not None and halt(result):
                    break

        reduced = self.domain.reduce(node, results, r.env)
        reduced.node_id = node.node_id
        reduced.node_type = node.node_type
        reduced.decision = Decision.DECOMPOSE
        reduced.model_id = model_id
        reduced.children = tuple(results)
        if reduced.state_delta:
            r.env.apply_delta(reduced.state_delta)

        verdict = self.domain.verify(node, reduced, r.env)
        if not verdict.ok and reduced.status is Status.SUCCESS:
            reduced.status = Status.PARTIAL
            reduced.detail = verdict.detail or "reduction failed verification"
        r.ctx.log("reduce", node, reduced.detail, ok=reduced.ok)

        # Reduction can fail even when every child succeeded -- children see
        # one section each, so a conflict between them is only visible here.
        # That is a context problem, not a capability problem, and the fix is
        # a wider view: retry the node whole at a higher tier.
        if not reduced.ok and reduced.unresolved and all(c.ok for c in results):
            higher = self.ladder.above(model_id)
            if higher:
                r.ctx.count("escalations")
                r.ctx.log(
                    "escalate",
                    node,
                    f"unresolved after reduce; {model_id} -> {higher[0].model_id}",
                    unresolved=len(reduced.unresolved),
                )
                retried = self._execute(
                    node,
                    r,
                    model_id=higher[0].model_id,
                    parent_result=parent_result,
                    siblings=(),
                    may_escalate=False,
                )
                if retried.ok:
                    retried.children = tuple(results)
                    return retried
        return reduced


def build_harness(
    domain: DomainPack,
    tiers: Sequence[tuple[Provider, float]],
    **kwargs: Any,
) -> Harness:
    """Convenience constructor: pair providers with costs, cheapest first.

    >>> build_harness(pack, [(small, 1.0), (big, 25.0)])   # doctest: +SKIP
    """
    from .capability import ModelTier

    if not tiers:
        raise ValueError("at least one (provider, cost) tier is required")
    providers = {p.model_id: p for p, _ in tiers}
    ladder = Ladder(tuple(ModelTier(p.model_id, c) for p, c in tiers))
    return Harness(domain=domain, providers=providers, ladder=ladder, **kwargs)
