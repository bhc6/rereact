"""The routing policy: execute, decompose, or escalate.

For every node the harness compares three options on the same two axes --
probability of success and expected cost -- and takes the cheapest option that
clears the reliability bar ``tau``. This is the whole algorithm::

    p = capability.p_hat(model, node_type)      # from verifier logs
    r = retry limit

    EXECUTE    P = 1-(1-p)^r          E[C] = c_exec * (1-(1-p)^r)/p
    DECOMPOSE  P = P_plan * prod P_i * P_reduce
               E[C] = c_plan + sum E[C_i] + c_reduce
    ESCALATE   P = p_hat(bigger model) ...     E[C] = that tier's cost

The retry geometry is the reason leaf verification matters so much. With
p = 0.8 and 20 leaves, no verification gives 0.8^20 ~ 1% end-to-end. Verify and
retry up to 3 times and each leaf is effectively 0.992, so 20 of them give
~85%. The cost model charges for the expected number of attempts, so retries
are not free.

Caveat worth stating plainly: retries are not independent in reality. The
cost model assumes they are, which makes EXECUTE look slightly better than it
is. :class:`RetryPolicy` is what claws that back -- it forces each retry to
differ (new evidence, failure fed back, or a different tier).
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import ClassVar

from .capability import CapabilityTable, Ladder
from .types import Decision, DecompositionSignature

_EPS = 1e-9

#: When no option clears ``tau``, decomposition has to beat flat execution by
#: this factor to be worth the extra calls. Just above 1.0: the bar is "better
#: at all", because a flat attempt below tau is mostly wasted budget anyway.
_SPLIT_MARGIN = 1.05


def batch_key(node_type: str, width: int) -> str:
    """Capability key for ``node_type`` answered ``width``-at-a-time.

    Batched and solo performance are different skills, so they get different
    keys. Mixing them would let one confused 8-way call poison the estimate the
    harness uses to decide whether to decompose at all.
    """
    return node_type if width <= 1 else f"{node_type}@{width}"


def retry_success(p: float, retries: int) -> float:
    """P(at least one of ``retries`` independent attempts succeeds)."""
    p = min(max(p, 0.0), 1.0)
    return 1.0 - (1.0 - p) ** max(1, retries)


def expected_attempts(p: float, retries: int) -> float:
    """Expected attempts spent before success or exhaustion.

    Truncated geometric: sum_{k=0}^{r-1} (1-p)^k.
    """
    p = min(max(p, 0.0), 1.0)
    if p <= _EPS:
        return float(max(1, retries))
    q = 1.0 - p
    r = max(1, retries)
    return (1.0 - q**r) / p


@dataclass(frozen=True, slots=True)
class Option:
    """One candidate action for a node, scored."""

    decision: Decision
    model_id: str
    p_success: float
    expected_cost: float
    detail: str = ""

    def feasible(self, tau: float) -> bool:
        return self.p_success >= tau


@dataclass(slots=True)
class Budget:
    """Hard ceilings for one run. Exceeding any of them stops the run."""

    max_depth: int = 4
    max_nodes: int = 200
    max_calls: int = 400
    max_cost: float = float("inf")
    max_seconds: float = float("inf")
    max_fan_in: int = 8

    def __post_init__(self) -> None:
        if self.max_depth < 1:
            raise ValueError("max_depth must be >= 1")
        if self.max_fan_in < 2:
            raise ValueError("max_fan_in must be >= 2")


@dataclass(slots=True)
class RetryPolicy:
    """How many times a leaf may be retried, and what must change each time.

    ``require_difference`` is not decoration. Re-running an identical prompt at
    temperature 0 reproduces the identical failure, so a retry that changes
    nothing is pure cost. Each retry must carry the failure text forward, add
    evidence, or move up a tier.
    """

    max_attempts: int = 3
    require_difference: bool = True
    escalate_on_last: bool = True

    def __post_init__(self) -> None:
        if self.max_attempts < 1:
            raise ValueError("max_attempts must be >= 1")


@dataclass(slots=True)
class Policy:
    """Scores the three options and picks one.

    ``tau`` is the reliability bar. ``lambda_*`` weight the cost terms in the
    objective  max P(success) - lambda_1*tokens - lambda_2*latency -
    lambda_3*calls, which the harness collapses into a single ``expected_cost``
    expressed in the ladder's cost unit.
    """

    force_flat: ClassVar[bool] = False
    ladder: Ladder
    capability: CapabilityTable
    budget: Budget = field(default_factory=Budget)
    retry: RetryPolicy = field(default_factory=RetryPolicy)
    tau: float = 0.85
    #: Probability that a planner produces a usable split at all.
    p_plan: float = 0.9
    #: Probability that combining children's results succeeds (1.0 if the
    #: reducer is deterministic code rather than a model call).
    p_reduce_model: float = 0.9
    #: Below this, attempting a node is not worth any spend at all. Distinct
    #: from ``tau``: between the two, the harness tries anyway and says so.
    p_floor: float = 0.02
    #: Whether a failed execution may fall back to decomposition. True for the
    #: real policy -- that fallback *is* as-needed decomposition. Baselines set
    #: it False so a fixed rule stays fixed and remains a usable control.
    adaptive: bool = True

    # -- batch width ----------------------------------------------------

    def batch_reliability(self, model_id: str, node_type: str, width: int) -> float:
        """Estimated chance one item survives a batch of ``width``.

        Success rate cannot rise with width -- more simultaneous questions is
        never easier -- so a measured failure at width 3 caps the estimate for
        4 and 8. That monotonicity is what stops the policy from rediscovering
        the same failure once per width; without it a model that cannot batch
        at all still gets tried at every size.

        An unmeasured width inherits the nearest measured narrower one, or the
        solo rate if there is none. Deliberately *not* ``p**width``: batched
        siblings share one context, so their errors correlate heavily and
        independence is the wrong model. The exploration rule below is what
        keeps that optimism cheap -- the estimate is only ever used one step
        beyond proven ground.
        """
        if width <= 1:
            return self.capability.p_hat(model_id, node_type)

        estimate = self.capability.p_hat(model_id, node_type)
        for m in range(2, width + 1):
            key = batch_key(node_type, m)
            if self.capability.trials(model_id, key):
                # Measured: it both replaces the inherited guess and caps
                # everything wider, since wider can never do better.
                estimate = min(estimate, self.capability.p_hat(model_id, key))
        return estimate

    def batch_width(self, model_id: str, node_type: str, offered: int) -> int:
        """How many leaves of ``node_type`` this model should take at once.

        Width is **earned**, exactly as depth is. The harness never assumes a
        model can hold eight questions at once: it tries two, and widens only
        while the verifier keeps agreeing. Exactly one unmeasured step past the
        widest width that has paid off is allowed, so a wrong guess costs a
        single call -- and that call's outcome is recorded, so it is not
        repeated.

        Within that ceiling the choice is by **cost**. A failed batch is not a
        failed node: every item it gets wrong is re-run alone with retries and
        escalation intact. Per item::

            batch(n) = 1/n + (1 - p_n) * solo        solo = E[attempts]

        so width ``n`` beats solo whenever ``p_n > 1 - (1 - 1/n)/solo``. The
        successes arrive n-for-one; the failures cost what they would have
        anyway. One criterion serves twice: the same comparison that picks the
        width also decides which widths count as proven.
        """
        if offered <= 1:
            return 1

        solo = expected_attempts(
            self.capability.p_hat(model_id, node_type), self.retry.max_attempts
        )

        def per_item(n: int) -> float:
            p_n = self.batch_reliability(model_id, node_type, n)
            return 1.0 / n + (1.0 - p_n) * solo

        best_n, best_cost = 1, solo
        proven = 1
        for n in range(2, offered + 1):
            cost = per_item(n)
            measured = self.capability.trials(model_id, batch_key(node_type, n)) > 0
            if measured and cost >= solo - _EPS:
                break  # this width was tried and does not pay; go no wider
            if cost < best_cost - _EPS:
                best_n, best_cost = n, cost
            if measured:
                proven = n
            elif n > proven:
                break  # one unmeasured step only
        return best_n

    # -- individual options ---------------------------------------------

    def score_execute(self, model_id: str, node_type: str) -> Option:
        p = self.capability.p_hat(model_id, node_type)
        r = self.retry.max_attempts
        tier = self.ladder.get(model_id)
        cost = tier.cost_per_call * expected_attempts(p, r)
        return Option(
            decision=Decision.EXECUTE,
            model_id=model_id,
            p_success=retry_success(p, r),
            expected_cost=cost,
            detail=f"p_hat={p:.3f} retries={r}",
        )

    def score_escalate(self, model_id: str, node_type: str) -> Option | None:
        """Best option available from a strictly more expensive tier."""
        best: Option | None = None
        for tier in self.ladder.above(model_id):
            opt = self.score_execute(tier.model_id, node_type)
            # Escalation re-enters the policy at the higher tier, so a tier
            # that is both likelier and cheaper than another dominates it.
            if best is None or (
                opt.p_success > best.p_success + _EPS
                or (
                    abs(opt.p_success - best.p_success) <= _EPS
                    and opt.expected_cost < best.expected_cost
                )
            ):
                best = opt
        if best is None:
            return None
        return Option(
            decision=Decision.ESCALATE,
            model_id=best.model_id,
            p_success=best.p_success,
            expected_cost=best.expected_cost,
            detail=f"escalate to {best.model_id} ({best.detail})",
        )

    def score_decompose(
        self,
        model_id: str,
        signature: DecompositionSignature | None,
        *,
        depth: int,
        lookahead: Callable[[str], DecompositionSignature | None] | None = None,
    ) -> Option | None:
        """Estimate decomposing, using the domain's declared child shape.

        Children are scored one level down with the same policy, recursively in
        expectation rather than by actually planning -- planning first and
        scoring after would mean paying the planner before knowing whether to
        call it.

        ``lookahead`` maps a node type to its own signature, which lets a child
        be priced as decomposable in turn. Recursion terminates at
        ``budget.max_depth``.
        """
        if signature is None or not signature.children:
            return None
        if depth + 1 >= self.budget.max_depth:
            return None
        if signature.fan_out > self.budget.max_fan_in:
            return None

        tier = self.ladder.get(model_id)
        p_total = self.p_plan
        cost = signature.plan_cost * tier.cost_per_call

        for child_type, count in signature.children:
            child = self.best_for_type(
                model_id, child_type, depth=depth + 1, lookahead=lookahead
            )
            if child is None:
                return None
            p_total *= child.p_success**count
            cost += child.expected_cost * count

        if signature.reduce_is_deterministic:
            cost += signature.reduce_cost
        else:
            # A model-run reduction is itself a node that can fail, and its
            # context holds every child summary -- the fan-in bound is what
            # keeps it inside a small model's reach.
            p_total *= self.p_reduce_model
            cost += max(signature.reduce_cost, 1.0) * tier.cost_per_call

        return Option(
            decision=Decision.DECOMPOSE,
            model_id=model_id,
            p_success=p_total,
            expected_cost=cost,
            detail=f"fan_out={signature.fan_out}",
        )

    # -- combination ----------------------------------------------------

    def best_for_type(
        self,
        model_id: str,
        node_type: str,
        *,
        depth: int,
        lookahead: Callable[[str], DecompositionSignature | None] | None = None,
    ) -> Option | None:
        """Cheapest feasible option for a node type, used when pricing a split.

        This has to mirror the real recursion: a child that is too hard to
        execute may still be cheap to decompose. Scoring it as execute-only
        would price every two-level subtree as infeasible, and the harness
        would flatten into exactly the behaviour it exists to avoid.
        """
        options: list[Option] = [self.score_execute(model_id, node_type)]

        if lookahead is not None:
            sig = lookahead(node_type)
            sub = self.score_decompose(
                model_id, sig, depth=depth, lookahead=lookahead
            )
            if sub is not None:
                options.append(sub)

        esc = self.score_escalate(model_id, node_type)
        if esc is not None:
            options.append(esc)

        # Best-effort, not strict: a child that misses ``tau`` is still what
        # the kernel will attempt when it gets there (and it will retry,
        # escalate and decompose on failure). Returning ``None`` here would
        # tell the parent the subtree is impossible and flatten the tree.
        return self._pick(options) or max(options, key=lambda o: o.p_success)

    def choose(
        self,
        model_id: str,
        node_type: str,
        *,
        depth: int,
        signature: DecompositionSignature | None,
        can_decompose: bool = True,
        lookahead: Callable[[str], DecompositionSignature | None] | None = None,
    ) -> Option:
        """Pick an option for a real node.

        Returns a :class:`Decision.FAIL` option when nothing clears ``tau`` and
        the best chance left is below ``p_floor`` -- an honest failure rather
        than a hopeful attempt that spends the budget anyway.
        """
        options: list[Option] = [self.score_execute(model_id, node_type)]

        if can_decompose:
            dec = self.score_decompose(
                model_id, signature, depth=depth, lookahead=lookahead
            )
            if dec is not None:
                options.append(dec)

        esc = self.score_escalate(model_id, node_type)
        if esc is not None:
            options.append(esc)

        picked = self._pick(options)
        if picked is not None:
            return picked

        # Nothing clears the bar. This is the as-needed case, and the ordering
        # here is the heart of the design: prefer splitting the problem over
        # spending the budget on a flat attempt the estimates already say will
        # fail. ADaPT's headline result -- an executor with only atomic skills
        # going from 3.3% to 41.7% on ALFWorld -- comes from this branch.
        fallback = max(options, key=lambda o: o.p_success)
        split = next((o for o in options if o.decision is Decision.DECOMPOSE), None)

        if split is not None and split.p_success > fallback.p_success * _SPLIT_MARGIN:
            return Option(
                decision=Decision.DECOMPOSE,
                model_id=split.model_id,
                p_success=split.p_success,
                expected_cost=split.expected_cost,
                detail=f"below tau={self.tau:.2f}; decomposing ({split.detail})",
            )

        if fallback.p_success < self.p_floor:
            return Option(
                decision=Decision.FAIL,
                model_id=model_id,
                p_success=fallback.p_success,
                expected_cost=0.0,
                detail=(
                    f"best option p={fallback.p_success:.4f} is below the "
                    f"floor of {self.p_floor:.2f}; not worth attempting"
                ),
            )
        return Option(
            decision=fallback.decision,
            model_id=fallback.model_id,
            p_success=fallback.p_success,
            expected_cost=fallback.expected_cost,
            detail=f"below tau={self.tau:.2f}; best effort ({fallback.detail})",
        )

    def _pick(self, options: Sequence[Option]) -> Option | None:
        feasible = [o for o in options if o.feasible(self.tau)]
        if not feasible:
            return None
        return min(feasible, key=lambda o: (o.expected_cost, -o.p_success))
