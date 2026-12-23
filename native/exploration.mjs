import { digest } from './policy.mjs'

export async function disagreement(text, candidates, probe, signal) {
  if (typeof probe !== 'function' || typeof text !== 'string' || text.length > 1024) return
  const codes = [...new Set(candidates)].slice(-2)
  if (codes.length < 2) return
  let args
  try { args = JSON.parse(text).args } catch { return }
  if (!Array.isArray(args) || args.length > 16) return
  const observed = []
  for (const candidate of codes) {
    signal?.throwIfAborted()
    let value
    try { value = await probe({ candidate, args: structuredClone(args) }, signal) } catch {
      signal?.throwIfAborted()
      return
    }
    signal?.throwIfAborted()
    if (typeof value !== 'string' || !value || value.length > 128) return
    observed.push(digest(value))
  }
  if (observed[0] !== observed[1]) return { args, observed }
}

export function exploration(source, goal) {
  const seen = new Set(), parents = [], evidence = new Map(), claims = [], proposed = new Set()
  let stale = 0, turn = 0, focus = 0, best
  function observe(code, checks, origin = 'host') {
    if (!Array.isArray(checks) || !checks.length || checks.length > 16 ||
        !checks.every(item => ['pass', 'fail'].includes(item?.status) &&
          typeof item.feedback === 'string' && item.feedback.length <= 1024)) return
    if (best && best.checks.length !== checks.length) return
    const passed = checks.map(item => item.status === 'pass')
    const behavior = digest(JSON.stringify(passed))
    const repeated = seen.has(behavior)
    seen.add(behavior)
    stale = repeated ? stale + 1 : 0
    const hash = digest(code)
    const parent = { hash, code, passed, checks, behavior, origin }
    if (!best || passed.filter(Boolean).length > best.passed.filter(Boolean).length) best = parent
    if (!parents.some(item => item.hash === hash)) parents.push(parent)
    for (const [index, check] of checks.entries()) {
      if (check.feedback) evidence.set(index, { reference: hash, requirement: check.feedback, origin })
    }
    return { hash, behavior, repeated }
  }
  function question() {
    if (stale >= 2) { turn++; stale = 0; focus = 0 }
    const missing = best?.passed.flatMap((value, index) => value ? [] : [index]) ?? []
    const index = missing.length ? missing[focus++ % missing.length] : undefined
    const preserve = best?.passed.flatMap((value, index) => value && evidence.has(index) ? [evidence.get(index)] : []) ?? []
    return { goal, method: ['independent', 'reverse', 'decompose', 'compose'][turn % 4],
      dependency: index, unresolved: evidence.get(index), preserve,
      ...(claims.length && { hypothesisOnly: claims.at(-1) }) }
  }
  function hypothesis(text) {
    if (typeof text === 'string' && text.length <= 512 && text.trim()) claims.push(text)
  }
  function snapshot() {
    return { goal: digest(goal), source: digest(source), distinct: seen.size, switches: turn,
      hypotheses: claims.map(value => digest(value)), observations: parents.map(({ hash, behavior, origin }) =>
        ({ hash, behavior, origin })), references: [...evidence].map(([index, item]) =>
        ({ index, reference: item.reference, requirement: digest(item.requirement) })) }
  }
  function combine() {
    const latest = parents.at(-1)
    if (!latest) return
    const right = difference(source, latest.code)
    if (!right) return
    for (const prior of parents.slice(0, -1).reverse()) {
      if (!prior.passed.some((value, pos) => value && !latest.passed[pos]) ||
          !latest.passed.some((value, pos) => value && !prior.passed[pos])) continue
      const left = difference(source, prior.code)
      if (!left) continue
      const [first, second] = [left, right].sort((a, b) => a.start - b.start)
      if (first.end > second.start || first.start === second.start) continue
      const code = source.slice(0, first.start) + first.text + source.slice(first.end, second.start) +
        second.text + source.slice(second.end)
      if (parents.some(item => item.code === code) || proposed.has(digest(code))) continue
      proposed.add(digest(code))
      return { code, dependencies: [prior.hash, latest.hash] }
    }
  }
  return { observe, question, hypothesis, snapshot, combine }
}

function difference(source, code) {
  if (source === code) return
  let start = 0, suffix = 0
  while (source[start] === code[start]) start++
  while (suffix < Math.min(source.length, code.length) - start &&
      source.at(-1 - suffix) === code.at(-1 - suffix)) suffix++
  return { start, end: source.length - suffix, text: code.slice(start, code.length - suffix) }
}
