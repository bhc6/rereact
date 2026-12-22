import { compileScalar, probes } from './semantic.mjs'

function scalarCheck(source, goal) {
  const original = compileScalar(source)
  if (!original) return
  const assertions = goal.split(/\r?\n/).map(line => line.trim())
    .filter(line => line.startsWith('assert ' + original.name + '('))
  if (!assertions.length) return
  const cases = probes({ content: assertions.join('\n') }, original, true)
  if (!cases) return () => ({ status: 'unknown' })
  const test = ({ candidate }) => {
    const compiled = compileScalar(candidate)
    if (compiled?.signature !== original.signature)
      return { status: 'fail', feedback: 'Preserve the original signature and use only supported scalar expressions.' }
    for (const { args, expected } of cases) {
      const actual = compiled.evaluate(args)
      if (actual !== expected) return { status: 'fail',
        feedback: JSON.stringify({ args, expected, actual: actual ?? 'unsupported expression' }) }
    }
    return { status: 'pass' }
  }
  test.signature = original.signature
  return test
}

export function executionCheck({ source, goal, path, complete, offset }, verifyEdit, signal) {
  const local = complete && scalarCheck(source, goal)
  if (!local && !verifyEdit) return
  const evaluate = async (before, after) => {
    const candidate = source.replace(before, () => after)
    const input = Object.freeze({ source, candidate, path, complete, offset })
    for (const check of [verifyEdit, local]) {
      if (!check) continue
      signal?.throwIfAborted()
      let result
      try { result = await check(input, signal) } catch {
        signal?.throwIfAborted()
        return { status: 'unknown' }
      }
      signal?.throwIfAborted()
      if (result?.status === 'pass') continue
      if (result?.status !== 'fail') return { status: 'unknown' }
      const feedback = result.feedback
      return { status: 'fail', feedback: typeof feedback === 'string' && feedback.length <= 1024
        ? feedback : 'The check failed.' }
    }
    return { status: 'pass' }
  }
  evaluate.signature = local?.signature
  return evaluate
}
