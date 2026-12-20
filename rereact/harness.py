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

from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from typing import Any

from .capability import CapabilityTable, Ladder
from .concurrency import Parallelism, ResultCache, map_siblings
from .context import GlobalGoal, NodeContext, digest_siblings
from .domain import DomainPack, EnvState
from .errors import BudgetExhausted, DomainError, FanInExceeded
from .policy import Budget, Policy, RetryPolicy
from .providers.base import Provider
from .trace import RunContext, RunReport
from .types import Decision, NodeResult, Status, TaskNode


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
    system_prompt: str | None = None
    #: Sibling concurrency. Default is sequential; raise it for domains whose
    #: leaves are independent and I/O-bound, which is the common case.
    parallelism: Parallelism = field(default_factory=Parallelism)
    #: Reuse of verified leaf results, keyed on the assembled context.
    #: ``None`` disables caching entirely.
    cache: ResultCache | None = None
    #: Built in ``__post_init__`` from the fields above; not a constructor arg.
    policy: Policy = field(init=False)

    def __post_init__(self) -> None:
        missing = [t.model_id for t in self.ladder.tiers if t.model_id not in self.providers]
        if missing:
            raise DomainError(f"no provider for ladder tier(s): {', '.join(missing)}")
        for node_type, prior in self.domain.node_types().items():
            self.capability.set_prior(node_type, prior)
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
        error: str | None = None

        try:
            result = self._solve(root, env, run, goal, parent_result=None, siblings=())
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
        env: EnvState,
        run: RunContext,
        goal: GlobalGoal,
        *,
        parent_result: NodeResult | None,
        siblings: Sequence[NodeResult],
        model_id: str | None = None,
    ) -> NodeResult:
        run.deepen(node.depth)
        run.check()

        model_id = model_id or self.ladder.base.model_id
        at_depth_limit = node.depth + 1 >= self.budget.max_depth
        signature = None if at_depth_limit else self.domain.signature(node, env)

        def lookahead(node_type: str) -> Any:
            return self.domain.signature_for_type(node_type, env)

        option = self.policy.choose(
            model_id,
            node.node_type,
            depth=node.depth,
            signature=signature,
            can_decompose=signature is not None,
            lookahead=lookahead,
        )
        run.log(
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
                run.log("decompose-first", node, "split before escalating")
                return self._decompose(
                    node,
                    env,
                    run,
                    goal,
                    model_id=model_id,
                    parent_result=parent_result,
                )
            run.count("escalations")
            run.log("escalate", node, f"{model_id} -> {option.model_id}")
            return self._solve(
                node,
                env,
                run,
                goal,
                parent_result=parent_result,
                siblings=siblings,
                model_id=option.model_id,
            )

        if option.decision is Decision.DECOMPOSE:
            return self._decompose(
                node, env, run, goal, model_id=option.model_id, parent_result=parent_result
            )

        result = self._execute(
            node,
            env,
            run,
            goal,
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
        if not result.ok and signature is not None:
            run.log("fallback", node, "executor failed; decomposing instead")
            fallback = self._decompose(
                node,
                env,
                run,
                goal,
                model_id=self.ladder.base.model_id,
                parent_result=parent_result,
            )
            if fallback.ok or not result.children:
                return fallback
        return result

    # -- leaf execution -------------------------------------------------

    def _execute(
        self,
        node: TaskNode,
        env: EnvState,
        run: RunContext,
        goal: GlobalGoal,
        *,
        model_id: str,
        parent_result: NodeResult | None,
        siblings: Sequence[NodeResult],
        may_escalate: bool = True,
    ) -> NodeResult:
        run.count("leaves")
        tier = self.ladder.get(model_id)
        provider = self.providers[model_id]
        tools = tuple(self.domain.tools_for(node, env))
        evidence = tuple(self.domain.project(node, env, parent_result))
        last_failure: str | None = None
        result: NodeResult | None = None

        for attempt in range(1, self.retry.max_attempts + 1):
            if attempt > 1:
                run.count("retries")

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
                    run.count("escalations")
                    run.log("escalate", node, f"{model_id} -> {higher[0].model_id} (retry)")
                    model_id = higher[0].model_id
                    tier = higher[0]
                    provider = self.providers[model_id]

            context = NodeContext(
                node=node,
                global_goal=goal,
                parent_bindings=dict(node.inputs),
                evidence=evidence,
                tools=tools,
                sibling_digest=digest_siblings(siblings),
                attempt=attempt,
                last_failure=last_failure if self.retry.require_difference else None,
            )

            # Cache lookup. Keyed on the assembled context, so a hit means
            # genuinely the same problem posed to the same model -- not merely
            # a similar-looking goal string.
            cache_key: str | None = None
            if self.cache is not None and last_failure is None:
                cache_key = ResultCache.key(model_id, node.node_type, context.render())
                hit, cached = self.cache.get(cache_key)
                run.count("cache_hits" if hit else "cache_misses")
                if hit:
                    reused = replace(
                        cached,
                        node_id=node.node_id,
                        children=(),
                        detail=f"{cached.detail} (cached)".strip(),
                    )
                    run.log("cache-hit", node, "reused a verified result", model=model_id)
                    if reused.state_delta:
                        env.apply_delta(reused.state_delta)
                    return reused

            run.charge(calls=1, cost=tier.cost_per_call)
            run.count("prompt_tokens", context.approx_tokens())

            candidate = self.domain.execute(node, env, provider, context)
            candidate.model_id = model_id
            candidate.attempts = attempt
            candidate.decision = Decision.EXECUTE

            verdict = self.domain.verify(node, candidate, env)
            if self.learn:
                self.capability.record(model_id, node.node_type, verdict.ok)

            run.log(
                "execute",
                node,
                verdict.detail,
                model=model_id,
                attempt=attempt,
                verified=verdict.ok,
            )

            if verdict.ok:
                candidate.status = Status.SUCCESS
                candidate.evidence = tuple(candidate.evidence) + tuple(verdict.evidence)
                if candidate.state_delta:
                    env.apply_delta(candidate.state_delta)
                # Store only verified successes: caching a failure would make
                # the next retry return it instantly and never improve.
                if self.cache is not None and cache_key is not None:
                    self.cache.put(cache_key, candidate)
                return candidate

            run.count("verifier_failures")
            last_failure = verdict.detail or "verification failed"
            candidate.status = Status.FAILURE
            candidate.detail = last_failure
            result = candidate

            if run.remaining_calls() <= 0:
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

    # -- decomposition --------------------------------------------------

    def _decompose(
        self,
        node: TaskNode,
        env: EnvState,
        run: RunContext,
        goal: GlobalGoal,
        *,
        model_id: str,
        parent_result: NodeResult | None,
    ) -> NodeResult:
        planner = self.providers[model_id]
        # A structural split costs no model call; a pack that does call the
        # planner charges for it inside ``decompose``.
        run.check()

        children = list(self.domain.decompose(node, env, planner))
        run.count("decompositions")
        run.log("decompose", node, f"{len(children)} children", model=model_id)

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
        parallel = self.parallelism.enabled and len(children) >= self.parallelism.min_batch
        completed: list[NodeResult] = []

        def solve_child(child: TaskNode) -> NodeResult:
            # In parallel mode a child cannot see its siblings' results --
            # they have not finished yet. That is a real constraint, not an
            # oversight: a domain whose children depend on each other must
            # keep ``max_workers=1`` or express the dependency as depth.
            seen = () if parallel else tuple(completed)
            return self._solve(
                child,
                env,
                run,
                goal,
                parent_result=parent_result,
                siblings=seen,
            )

        def record(result: NodeResult) -> NodeResult:
            completed.append(result)
            return result

        if parallel:
            run.count("parallel_batches")
            run.log("parallel", node, f"{len(children)} siblings concurrently")
            results = map_siblings(
                children,
                solve_child,
                self.parallelism,
                # Stop early on failure, exactly as the sequential path does:
                # later siblings usually depend on this one, and the parent
                # re-plans rather than burning budget on doomed work.
                stop_early=lambda r: not r.ok,
            )
            completed = list(results)
        else:
            results = []
            for child in children:
                result = record(solve_child(child))
                results.append(result)
                if not result.ok:
                    break

        reduced = self.domain.reduce(node, results, env)
        reduced.node_id = node.node_id
        reduced.node_type = node.node_type
        reduced.decision = Decision.DECOMPOSE
        reduced.model_id = model_id
        reduced.children = tuple(results)
        if reduced.state_delta:
            env.apply_delta(reduced.state_delta)

        verdict = self.domain.verify(node, reduced, env)
        if not verdict.ok and reduced.status is Status.SUCCESS:
            reduced.status = Status.PARTIAL
            reduced.detail = verdict.detail or "reduction failed verification"
        run.log("reduce", node, reduced.detail, ok=reduced.ok)

        # Reduction can fail even when every child succeeded -- children see
        # one section each, so a conflict between them is only visible here.
        # That is a context problem, not a capability problem, and the fix is
        # a wider view: retry the node whole at a higher tier.
        if not reduced.ok and reduced.unresolved and all(c.ok for c in results):
            higher = self.ladder.above(model_id)
            if higher:
                run.count("escalations")
                run.log(
                    "escalate",
                    node,
                    f"unresolved after reduce; {model_id} -> {higher[0].model_id}",
                    unresolved=len(reduced.unresolved),
                )
                retried = self._execute(
                    node,
                    env,
                    run,
                    goal,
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
