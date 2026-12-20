"""Flat and fixed-depth baselines.

* :class:`FlatBaseline` -- one model call for the whole task, retried. This is
  the "just ask the small model" control.
* :class:`FixedDepthBaseline` -- always decompose to a fixed depth, the
  plan-and-execute control. It never adapts to difficulty: easy nodes get
  split anyway, hard ones stop early.

Both report the same :class:`~rereact.trace.RunReport` as the harness, so the
bench can compare them directly.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field

from ..capability import CapabilityTable, Ladder
from ..context import GlobalGoal, NodeContext, digest_siblings
from ..domain import DomainPack, EnvState
from ..errors import BudgetExhausted, DomainError
from ..policy import Budget, RetryPolicy
from ..providers.base import Provider
from ..trace import RunContext, RunReport
from ..types import Decision, NodeResult, Status, TaskNode


@dataclass(slots=True)
class _Common:
    domain: DomainPack
    providers: dict[str, Provider]
    ladder: Ladder
    budget: Budget = field(default_factory=Budget)
    retry: RetryPolicy = field(default_factory=RetryPolicy)
    capability: CapabilityTable = field(default_factory=CapabilityTable)
    trace: bool = True

    def _attempt(
        self,
        node: TaskNode,
        env: EnvState,
        run: RunContext,
        goal: GlobalGoal,
        *,
        model_id: str,
        siblings: Sequence[NodeResult] = (),
    ) -> NodeResult:
        """Execute one node with retries. No escalation, no re-planning."""
        run.count("leaves")
        tier = self.ladder.get(model_id)
        provider = self.providers[model_id]
        last: NodeResult | None = None
        failure: str | None = None

        for attempt in range(1, self.retry.max_attempts + 1):
            if attempt > 1:
                run.count("retries")
            context = NodeContext(
                node=node,
                global_goal=goal,
                parent_bindings=dict(node.inputs),
                evidence=tuple(self.domain.project(node, env, None)),
                tools=tuple(self.domain.tools_for(node, env)),
                sibling_digest=digest_siblings(siblings),
                attempt=attempt,
                last_failure=failure,
            )
            run.charge(calls=1, cost=tier.cost_per_call)
            run.count("prompt_tokens", context.approx_tokens())

            result = self.domain.execute(node, env, provider, context)
            result.model_id = model_id
            result.attempts = attempt
            result.decision = Decision.EXECUTE

            verdict = self.domain.verify(node, result, env)
            run.log("execute", node, verdict.detail, model=model_id, verified=verdict.ok)
            if verdict.ok:
                result.status = Status.SUCCESS
                if result.state_delta:
                    env.apply_delta(result.state_delta)
                return result

            run.count("verifier_failures")
            failure = verdict.detail or "verification failed"
            result.status = Status.FAILURE
            result.detail = failure
            last = result

        return last or NodeResult(
            status=Status.FAILURE,
            node_id=node.node_id,
            node_type=node.node_type,
            model_id=model_id,
        )

    def _report(
        self, task: str, result: NodeResult, run: RunContext, env: EnvState, error: str | None
    ) -> RunReport:
        run.finish()
        return RunReport(
            task=task,
            result=result,
            stats=run.stats,
            events=tuple(run.events),
            final_state=env.snapshot(),
            error=error,
        )


class FlatBaseline(_Common):
    """One call for the whole task, retried. No decomposition at all."""

    name = "flat"

    def run(self, task: str, env: EnvState | None = None) -> RunReport:
        env = env if env is not None else EnvState()
        run = RunContext(self.budget, trace=self.trace)
        goal = self.domain.global_goal(task, env)
        root = self.domain.root(task, env)
        run.count("nodes")
        error: str | None = None
        try:
            result = self._attempt(
                root, env, run, goal, model_id=self.ladder.base.model_id
            )
        except BudgetExhausted as exc:
            error = str(exc)
            result = NodeResult(
                status=Status.BUDGET_EXHAUSTED,
                node_id=root.node_id,
                node_type=root.node_type,
                detail=str(exc),
            )
        return self._report(task, result, run, env, error)


@dataclass(slots=True)
class FixedDepthBaseline(_Common):
    """Always decompose to ``depth`` levels, then execute. Never adapts."""

    depth: int = 1
    name: str = "fixed-depth"

    def run(self, task: str, env: EnvState | None = None) -> RunReport:
        env = env if env is not None else EnvState()
        run = RunContext(self.budget, trace=self.trace)
        goal = self.domain.global_goal(task, env)
        root = self.domain.root(task, env)
        error: str | None = None
        try:
            result = self._solve(root, env, run, goal, remaining=self.depth)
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
        return self._report(task, result, run, env, error)

    def _solve(
        self,
        node: TaskNode,
        env: EnvState,
        run: RunContext,
        goal: GlobalGoal,
        *,
        remaining: int,
    ) -> NodeResult:
        run.deepen(node.depth)
        run.check()

        model_id = self.ladder.base.model_id
        can_split = remaining > 0 and self.domain.signature(node, env) is not None
        if not can_split:
            return self._attempt(node, env, run, goal, model_id=model_id)

        children = list(self.domain.decompose(node, env, self.providers[model_id]))
        run.count("decompositions")
        run.log("decompose", node, f"{len(children)} children")
        if not children:
            return self._attempt(node, env, run, goal, model_id=model_id)

        results: list[NodeResult] = []
        for child in children:
            results.append(self._solve(child, env, run, goal, remaining=remaining - 1))

        reduced = self.domain.reduce(node, results, env)
        reduced.node_id = node.node_id
        reduced.node_type = node.node_type
        reduced.decision = Decision.DECOMPOSE
        reduced.children = tuple(results)
        if reduced.state_delta:
            env.apply_delta(reduced.state_delta)
        verdict = self.domain.verify(node, reduced, env)
        if not verdict.ok and reduced.status is Status.SUCCESS:
            reduced.status = Status.PARTIAL
            reduced.detail = verdict.detail
        return reduced
