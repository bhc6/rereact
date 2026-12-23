import { parse } from 'acorn'
import { digest } from './policy.mjs'

const alternatives = [
  ['<', '<=', '>', '>='], ['===', '!=='], ['==', '!='], ['&&', '||'],
  ['+', '-'], ['*', '/', '%'], ['&', '|', '^'], ['<<', '>>', '>>>'],
]

function operators(source, start, end) {
  const tokens = []
  const root = parse(source, { ecmaVersion: 'latest', sourceType: 'module', onToken: tokens })
  const positions = []
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()
    if (current.start >= end || current.end <= start) continue
    if (['BinaryExpression', 'LogicalExpression'].includes(current.type) &&
        current.start >= start && current.end <= end) {
      const choices = alternatives.find(group => group.includes(current.operator))
      if (choices) {
        const token = tokens.find(item => item.start >= current.left.end && item.end <= current.right.start &&
          item.value === current.operator)
        if (token) positions.push({ start: token.start, end: token.end, original: current.operator, choices })
      }
    }
    for (const value of Object.values(current)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) stack.push(child)
      } else if (value?.type) stack.push(value)
    }
  }
  return positions.sort((left, right) => left.start - right.start)
}

export async function contrastEdit({ source, start, end, verify, signal, budget = 16 }) {
  if (typeof source !== 'string' || !source || source.length > 8192 ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > source.length || end <= start ||
      !Number.isSafeInteger(budget) || budget < 1 || budget > 64 || typeof verify !== 'function')
    throw Error('Expected bounded editable range and authorized verifier')
  const trace = { source: digest(source), start, end, attempts: [] }
  const finish = (stop, candidate) => ({ ...trace, stop, ...(candidate && { candidate }) })
  signal?.throwIfAborted()
  let sites
  try { sites = operators(source, start, end) } catch { return finish('unsupported') }
  const variants = sites.flatMap(site => site.choices.filter(operator => operator !== site.original)
    .map(operator => ({ start: site.start, end: site.end, operator })))
  if (!variants.length) return finish('no-alternative')
  if (variants.length > budget) return finish('budget')
  async function check(code) {
    signal?.throwIfAborted()
    let verdict
    try { verdict = await verify(code, signal) } catch {}
    signal?.throwIfAborted()
    return ['pass', 'fail'].includes(verdict?.status) ? verdict.status : 'unknown'
  }
  const initial = await check(source)
  if (initial !== 'fail') return finish(initial === 'pass' ? 'baseline-pass' : 'unknown')
  let proposed
  for (const variant of variants) {
    const code = source.slice(0, variant.start) + variant.operator + source.slice(variant.end)
    const status = await check(code)
    trace.attempts.push({ ...variant, hash: digest(code), status })
    if (status === 'unknown') return finish('unknown')
    if (status === 'pass') {
      if (proposed) return finish('ambiguous')
      proposed = code
    }
  }
  return proposed ? finish('unique', proposed) : finish('exhausted')
}
