import { test } from 'node:test'
import assert from 'node:assert/strict'
import { behaviorSearch } from '../behavior.mjs'
import { contrastEdit } from '../contrast.mjs'
import { branch } from '../../examples/behavior_trials.mjs'
import { replayBranch } from '../../examples/behavior_score.mjs'
import { digest } from '../policy.mjs'

test('behavior evidence ignores passing details and rotates unresolved cases without storing code', () => {
  const search = behaviorSearch()
  const failed = feedback => ({ status: 'fail', feedback })
  const pass = feedback => ({ status: 'pass', feedback })
  assert.equal(search.observe([failed('x'.repeat(1025))]), undefined)
  assert.equal(search.observe([failed('first'), failed('second'), pass('private')]).repeated, false)
  assert.equal(search.observe([failed('first'), failed('second'), pass('other')]).repeated, true)
  assert.equal(search.next().counterexample, 'first')
  assert.equal(search.observe([pass('ok'), failed('second'), pass('ok')]).improved, true)
  assert.equal(search.observe([failed('first'), pass('ok'), pass('ok')]).improved, false)
  const plans = Array.from({ length: 5 }, () => search.next())
  assert.equal(new Set(plans.map(plan => plan.approach)).size, 5)
  assert(plans.every(plan => plan.counterexample === 'second'))
})

test('resampling and behavior trials isolate proposals, skip duplicates and reject corrupted replay', async () => {
  const signature = 'function double(value) {'
  const source = '/* >>> double(2)\n4\n*/\n' + signature + '\n  return value + 7\n}'
  const task = { source, index: 7, initial: [] }
  for (const arm of ['evidence', 'resample']) {
    const calls = [], prompts = []
    const result = await branch(task, arm, request => {
      const prompt = request.messages[0].content
      prompts.push(prompt)
      assert(!prompt.includes('value + 7') && !prompt.includes('value - 6'))
      const reply = { content: '\x60\x60\x60js\n' + signature + '\n  return ' +
        (calls.length < 2 ? 'value - 6' : 'value * 2') + '\n}\n\x60\x60\x60' }
      calls.push({ request: digest(JSON.stringify(request)), reply, tokens: 66, ms: 1 })
      return reply
    }, AbortSignal.timeout(5000))
    assert.deepEqual(result.steps.map(step => step.status), ['failed', 'duplicate', 'pass'])
    assert.equal(new Set(prompts).size, arm === 'evidence' ? 3 : 1)
    const row = JSON.parse(JSON.stringify({ arm, calls, result }))
    await replayBranch(task, row)
    row.calls[0].request = 'wrong'
    await assert.rejects(replayBranch(task, row))
  }
  await assert.rejects(branch(task, 'evidence', () => assert.fail(), AbortSignal.abort()), { name: 'AbortError' })
})

test('local contrast preserves comments and unrelated expressions and requires a unique checked candidate', async () => {
  const source = 'const earlier = a + b\nconst accepts = value => value /* < */ < limit'
  const start = source.indexOf('value /*')
  const expected = source.replace('*/ <', '*/ <=')
  const options = { source, start, end: source.length }
  const unique = await contrastEdit({ ...options, verify: code => ({ status: code === expected ? 'pass' : 'fail' }) })
  assert.equal(unique.candidate, expected)
  assert.equal(unique.attempts.length, 3)
  for (const status of ['pass', 'unknown', 'fail']) {
    const result = await contrastEdit({ ...options, verify: code => ({ status: code === source ? 'fail' : status }) })
    assert.equal(result.stop, status === 'pass' ? 'ambiguous' : status === 'fail' ? 'exhausted' : 'unknown')
    assert(!result.candidate)
  }
  assert.equal((await contrastEdit({ ...options, budget: 2, verify: () => assert.fail() })).stop, 'budget')
  assert.equal((await contrastEdit({ ...options, verify: () => ({ status: 'pass' }) })).stop, 'baseline-pass')
  const controller = new AbortController()
  await assert.rejects(contrastEdit({ ...options, signal: controller.signal, verify: () => controller.abort() }),
    { name: 'AbortError' })
})
