import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initialTask } from '../../examples/behavior_trials.mjs'
import { branch } from '../../examples/recursive_trials.mjs'
import { costs, replay } from '../../examples/recursive_score.mjs'
import { compare } from '../../examples/recursive_compare.mjs'
import { digest } from '../policy.mjs'

test('a control-only proposal cannot become an inherited solution or suppress a recursive attempt', async () => {
  const source = '/* >>> twice(2)\n4\n*/\nfunction twice(x) {\n  return x + 7\n}'
  const code = source.replace('x + 7', 'x * 2')
  const repeat = { code, hash: digest(code), checks: [true] }
  const row = { index: 5, result: { candidates: { repeat }, selected: { masked: null } },
    calls: ['first', 'repeat', 'masked'].map(arm => ({ arm, tokens: 10, ms: 20 })) }
  const task = initialTask(source, row)
  assert.deepEqual(task.initial, [])
  assert.equal(task.selected, undefined)
  assert.equal(task.costs.length, 2)
  row.result.selected.masked = repeat.hash
  assert.throws(() => initialTask(source, row))
  const frozen = { rounds: 1, plannerTokens: 100, solverTokens: 200 }
  const calls = []
  const result = await branch(task, frozen, (kind, request) => {
    const reply = { content: kind === 'plan' ? '1. Check doubling' :
      '\x60\x60\x60js\nfunction twice(x) {\n  return x * 2\n}\n\x60\x60\x60' }
    calls.push({ kind, reply, request: digest(JSON.stringify(request)), tokens: 15, ms: 25 })
    return reply
  }, AbortSignal.timeout(5000))
  assert.equal(result.stop, 'pass')
  assert.equal(result.selected, repeat.hash)
  const event = JSON.parse(JSON.stringify({ index: task.index, result, calls }))
  await replay(task, frozen, event)
  event.result.selected = null
  await assert.rejects(replay(task, frozen, event))
  event.result.selected = result.selected
  event.calls[0].request = 'changed'
  await assert.rejects(replay(task, frozen, event))
})

test('paired costs include inherited and extra calls and require complete, unique, matched samples', () => {
  const base = { id: 'one', arm: 'base', delivered: false, tokens: 10, ms: 20, timeouts: 0 }
  const total = costs([base], [{ tokens: 15, ms: 30 }])
  assert.deepEqual(total, { baseTokens: 10, extraTokens: 15, tokens: 25,
    baseMs: 20, extraMs: 30, ms: 50, timeouts: 0 })
  assert.throws(() => costs([], [{ tokens: null, ms: 1 }]))
  const left = { id: base.id, delivered: true, ...total }
  const other = { ...base, arm: 'other', tokens: 17, ms: 31 }
  const run = (rows, controls = [base, other], count = 1) =>
    compare({ rows }, { rows: controls }, 'other', count)
  assert.equal(run([left]).summary.wins, 1)
  assert.throws(() => run([{ ...left, tokens: total.extraTokens }]))
  assert.throws(() => run([{ ...left, ms: total.extraMs }]))
  assert.throws(() => run([{ ...left, timeouts: 1 }]))
  assert.throws(() => run([left], [base, { ...other, id: 'two' }]))
  assert.throws(() => run([left, left], [base, other], 2))
  assert.throws(() => run([left], [base]))
})
