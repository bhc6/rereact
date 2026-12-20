"""Context assembly: does a node see what it needs and nothing more?"""

from __future__ import annotations

from rereact.context import GlobalGoal, NodeContext, digest_siblings
from rereact.types import NodeResult, Status, TaskNode


def make_node(**kwargs) -> TaskNode:
    base = {"node_type": "leaf", "goal": "find the revenue figure"}
    base.update(kwargs)
    return TaskNode(**base)


def test_global_goal_reaches_every_depth():
    goal = GlobalGoal("extract financials", invariants=("never guess",))
    deep = make_node(depth=7)
    rendered = NodeContext(node=deep, global_goal=goal).render()
    assert "extract financials" in rendered
    assert "never guess" in rendered


def test_context_excludes_parent_transcript():
    goal = GlobalGoal("root task")
    ctx = NodeContext(node=make_node(), global_goal=goal)
    rendered = ctx.render()
    # Only the five projections appear; no conversation history section exists.
    assert "root task" in rendered
    assert "find the revenue figure" in rendered
    assert len(rendered) < 1000


def test_each_section_respects_its_budget():
    goal = GlobalGoal("x" * 5000, invariants=("y" * 5000,))
    node = make_node(goal="z" * 5000, inputs={"big": "w" * 5000})
    ctx = NodeContext(
        node=node,
        global_goal=goal,
        evidence=tuple(f"e{i}" * 500 for i in range(20)),
        budget_global=100,
        budget_local=120,
        budget_evidence=200,
    )
    rendered = ctx.render()
    assert len(rendered) < 1200, "context must stay bounded regardless of input size"


def test_deep_node_context_does_not_grow_with_depth():
    goal = GlobalGoal("task")
    shallow = NodeContext(node=make_node(depth=0), global_goal=goal).approx_tokens()
    deep = NodeContext(node=make_node(depth=9), global_goal=goal).approx_tokens()
    assert deep == shallow


def test_constraints_are_inherited_by_children():
    parent = make_node(constraints=("never send email",))
    child = parent.child("sub", "do a part of it", constraints=("stay offline",))
    assert "never send email" in child.constraints
    assert "stay offline" in child.constraints
    assert child.depth == parent.depth + 1
    assert child.parent_id == parent.node_id


def test_inherited_constraints_are_deduped():
    parent = make_node(constraints=("rule a",))
    child = parent.child("sub", "goal", constraints=("rule a", "rule b"))
    assert child.constraints == ("rule a", "rule b")


def test_failure_feedback_is_injected_for_retries():
    ctx = NodeContext(
        node=make_node(),
        global_goal=GlobalGoal("task"),
        attempt=2,
        last_failure="returned a value that is not in the source",
    )
    rendered = ctx.render()
    assert "not in the source" in rendered
    assert "different approach" in rendered


def test_sibling_digest_is_one_line_each():
    results = [
        NodeResult(
            status=Status.SUCCESS,
            node_id=f"n{i}",
            node_type="leaf",
            result="x" * 5000,
        )
        for i in range(10)
    ]
    digest = digest_siblings(results, limit=3)
    assert len(digest) == 3, "only the most recent siblings are carried forward"
    assert all(len(line) < 200 for line in digest)


def test_tools_are_injected_on_demand_only():
    ctx = NodeContext(node=make_node(), global_goal=GlobalGoal("t"))
    assert ctx.tools == ()


# -- bounded growth -----------------------------------------------------


def test_a_long_objective_is_summarised_not_truncated():
    """A task-sized goal must not become a task-sized constant in every node.

    Truncation is the dangerous failure here: it leaves a list that *looks*
    complete but silently drops the tail, so a node reads "extract a, b, c"
    when there were 500 fields. Naming the count is honest and constant-size.
    """
    names = ", ".join(f"field_{i}" for i in range(200))
    goal = GlobalGoal(objective=f"Extract {names} from the report.")
    rendered = goal.render()

    assert len(rendered) <= 600
    assert "more field(s)" in rendered, "the dropped remainder must be declared"
    assert "from the report" in rendered, "the objective's verb must survive"
    assert not rendered.rstrip().endswith("\u2026"), "a bare ellipsis hides the loss"


def test_the_global_goal_does_not_grow_with_the_task():
    """The property the whole design rests on: G* is O(1) in task size.

    A small goal is rendered whole, so it is naturally shorter than a big one.
    What must not happen is *unbounded* growth: past the budget the size has
    to stop tracking the task. The residual drift is the digit count in
    "and N more field(s)" -- logarithmic, and a few characters across four
    orders of magnitude.
    """
    sizes = []
    for n in (4, 40, 400, 4000, 40000):
        names = ", ".join(f"field_{i}" for i in range(n))
        sizes.append(len(GlobalGoal(objective=f"Extract {names} from it.").render()))

    assert max(sizes) <= 600, f"G* exceeded its budget: {sizes}"
    assert sizes[-1] - sizes[1] <= 5, (
        f"past the budget G* must be flat, not tracking the task: {sizes}"
    )


def test_a_short_objective_is_left_alone():
    goal = GlobalGoal(objective="Extract revenue and headcount from the report.")
    assert "Extract revenue and headcount from the report." in goal.render()


def test_a_long_objective_with_no_list_still_clips():
    """Prose has no structure to exploit, so clipping is the honest fallback."""
    goal = GlobalGoal(objective="x" * 2000)
    assert len(goal.render()) <= 600
