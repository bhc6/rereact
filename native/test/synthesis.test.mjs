import assert from 'node:assert/strict'
import test from 'node:test'
import { scalarTarget, synthesize } from '../synthesis.mjs'
import { synthesisStep } from '../edit-review.mjs'
import { compileScalar } from '../semantic.mjs'

const source = 'def subtotal(price, count):\n    return price + count'
const goal = 'Fix subtotal.\nassert subtotal(3, 5) == 15\nassert subtotal(0, 2) == 0\nassert subtotal(2, 7) == 14'

test('search shares behavior across expressions and validates a multi-argument solution', () => {
  const target = scalarTarget('def other():\n    pass\n\n' + source, goal)
  const result = synthesize(target)
  assert.ok(result.distinct < result.considered)
  assert.equal(compileScalar(result.after).evaluate([-8, 12]), -96)
  assert.throws(() => synthesize(target, AbortSignal.abort()), { name: 'AbortError' })
})

test('a shared intermediate expression can be reused without exhausting the search', () => {
  const rule = goal.replace('== 15', '== 64').replace('== 0', '== 4').replace('== 14', '== 81')
  const result = synthesize(scalarTarget(source, rule))
  assert.equal(compileScalar(result.after).evaluate([4, 1]), 25)
  assert.ok(result.considered < 4096)
})

test('unsupported, contradictory, weak or ambiguous observations cannot authorize an expression', () => {
  for (const input of [source + '\n' + source, '@decorator\n' + source, source + '\n    print(price)'])
    assert.equal(scalarTarget(input, goal), undefined)
  for (const input of [goal.split('\n').slice(0, 3).join('\n'), goal + '\nassert subtotal(3, 5) == 33',
    goal + '\nassert other(0) == 2', goal.replace('3, 5', 'danger(), 5')])
    assert.equal(scalarTarget(source, input), undefined)
  const result = synthesize(scalarTarget(source, goal.replace('== 15', '== "unreachable"')))
  assert.equal(result.after, undefined)
  assert.ok(result.considered <= 32000 && result.distinct <= 4096)
})

for (const pi of [true, false]) test('synthesis respects evidence and the host verdict ' + (pi ? 'Pi' : 'DSH'), async () => {
  const path = 'pkg/order.py'
  const field = pi ? 'path' : 'file_path'
  const properties = pi ? { path: {}, edits: {} } : { file_path: {}, old_string: {}, new_string: {} }
  const request = { tools: [{ function: { name: 'edit', parameters: { properties } } }] }
  const history = [
    { role: 'assistant', tool_calls: [{ id: 'first', function: { name: 'read',
      arguments: JSON.stringify({ [field]: path }) } }] },
    { role: 'tool', tool_call_id: 'first', content: pi ? source :
      '<path>pkg/order.py</path>\n<type>file</type>\n<content>\n1: def subtotal(price, count):\n' +
      '2:     return price + count\n\n(End of file - total 2 lines)\n</content>' },
  ]
  const events = []
  const run = (status, answer = {}) => synthesisStep({ goal, history }, request, answer, input => {
    assert.equal(input.source, source)
    assert.equal(input.path, path)
    return { status }
  }, AbortSignal.timeout(2000), event => events.push(event))
  for (const status of ['unknown', 'fail']) assert.equal((await run(status)).calls, undefined)
  const result = await run('pass')
  assert.equal(result.calls[0].params[field], path)
  assert.equal(events.length, 3)
  assert.doesNotMatch(JSON.stringify(events), /subtotal|price/)
  assert.equal(await run('pass', { content: 'Permission denied' }), undefined)
  assert.equal(await run('pass', { calls: [{ functionName: 'grep' }] }), undefined)
  history[1].isError = true
  assert.equal(await run('pass'), undefined)
})
