import { digest } from './policy.mjs'

const approaches = [
  'Derive the rule from the specification. Trace the failing case by hand before implementing.',
  'Start from a simple exhaustive solution. Prefer direct computation over shortcuts.',
  'Find an invariant that holds after each step. Check the initial state, termination and boundaries.',
  'Derive the result backwards from the required output. Use a different representation if useful.',
  'Separate the problem into independent stages and check the input and output of each stage.',
  'Use a straightforward reference algorithm. Check ties, ordering and empty inputs where applicable.',
]

export function behaviorSearch() {
  const seen = new Set()
  const failures = new Map()
  let attempt = 0
  const used = new Set()
  let best
  function observe(checks) {
    if (!Array.isArray(checks) || !checks.length || checks.length > 16 ||
        !Array.from(checks).every(check => ['pass', 'fail'].includes(check?.status) &&
          typeof check.feedback === 'string' && check.feedback.length <= 1024)) return
    const behavior = digest(JSON.stringify(checks.map(({ status, feedback }) =>
      status === 'pass' ? [status] : [status, feedback])))
    const repeated = seen.has(behavior)
    seen.add(behavior)
    const passed = checks.map(check => check.status === 'pass')
    const improved = !best || best.length === checks.length &&
      best.every((value, index) => !value || passed[index]) && passed.some((value, index) => value && !best[index])
    if (improved) best = passed
    for (const [index, check] of checks.entries()) {
      if (check.status === 'fail' && check.feedback) failures.set(index, check.feedback)
    }
    return { behavior, repeated, improved }
  }
  function next() {
    const unresolved = [...failures].filter(([index]) => !best?.[index])
    const focus = unresolved.length ? unresolved[attempt % unresolved.length][1] : undefined
    if (used.size === approaches.length) used.clear()
    let approach = attempt > seen.size ? approaches.length - 1 : attempt % approaches.length
    while (used.has(approach)) approach = (approach + 1) % approaches.length
    used.add(approach)
    attempt++
    return { approach, instruction: approaches[approach], ...(focus && { counterexample: focus }) }
  }
  return { observe, next }
}
