"""ReReAct -- a capability-bounded recursive agent harness for small models.

The harness recursively lowers a task's difficulty until each leaf is something
the *current* model can do reliably, runs the leaves, verifies each one against
the environment, and reduces results back up the tree.

Quick start::

    from rereact import build_harness
    from rereact.domains.textops import TextOpsDomain
    from rereact.providers import OpenAICompatProvider

    small = OpenAICompatProvider("qwen3.5:2b")
    big = OpenAICompatProvider("qwen3.5:9b")
    harness = build_harness(TextOpsDomain(), [(small, 1.0), (big, 8.0)])
    report = harness.run("Summarise each section, then merge the summaries.")
    print(report.summary())
"""

from .capability import BetaStat, CapabilityTable, Ladder, ModelTier
from .concurrency import CacheStats, Parallelism, ResultCache
from .context import GlobalGoal, NodeContext
from .domain import BaseDomain, DomainPack, EnvState
from .errors import (
    BudgetExhausted,
    DomainError,
    FanInExceeded,
    ProviderError,
    ReReActError,
)
from .harness import Harness, build_harness
from .loop import AgentLoop
from .policy import Budget, Option, Policy, RetryPolicy
from .trace import RunReport, RunStats, TraceEvent
from .types import (
    Decision,
    DecompositionSignature,
    NodeResult,
    Status,
    TaskNode,
    ToolSpec,
    Verdict,
)

__version__ = "0.1.0"

__all__ = [
    "AgentLoop",
    "BaseDomain",
    "BetaStat",
    "Budget",
    "BudgetExhausted",
    "CacheStats",
    "CapabilityTable",
    "Decision",
    "DecompositionSignature",
    "DomainError",
    "DomainPack",
    "EnvState",
    "FanInExceeded",
    "GlobalGoal",
    "Harness",
    "Ladder",
    "ModelTier",
    "NodeContext",
    "NodeResult",
    "Option",
    "Parallelism",
    "Policy",
    "ProviderError",
    "ReReActError",
    "ResultCache",
    "RetryPolicy",
    "RunReport",
    "RunStats",
    "Status",
    "TaskNode",
    "ToolSpec",
    "TraceEvent",
    "Verdict",
    "__version__",
    "build_harness",
]
