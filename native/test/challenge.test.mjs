import { test } from 'node:test'
import assert from 'node:assert/strict'
import { challengeEdit, solveContract } from '../challenge.mjs'
import { tasks } from '../../examples/contract_cases.mjs'
import { held } from '../../examples/contract_score.mjs'
import { assess } from '../../examples/loop_cases.mjs'

const block = code => ({ content: '\x60\x60\x60js\n' + code + '\n\x60\x60\x60' })
const candidate = 'function increment(value) { return value }'
const correction = 'function increment(value) { return value + 1 }'
const defaults = {
  goal: 'Increment by one', visible: [[[0], 1]], candidate, signal: new AbortController().signal,
  verify: async () => ({ status: 'pass' }), observe: async code => code === candidate ? [2] : [3],
}

test('challenge predictions do not see implementation or prior expectations and only return a suggestion', async () => {
  const answers = [{ content: '[[[0],1],[[2],3],[[2],3]]' }, { content: '[3]' }, block(correction)]
  const prompts = [], trace = []
  const result = await challengeEdit({ ...defaults, infer: prompt => { prompts.push(prompt); return answers.shift() },
    record: event => trace.push(event) })
  assert.deepEqual(result, { status: 'suggestion', suggestion: correction })
  assert.equal(prompts.length, 3)
  assert(!prompts[0].includes(candidate) && !prompts[1].includes(candidate))
  assert(!prompts[1].includes('[[2],3]'))
  assert(prompts[2].includes(candidate))
  assert.equal(trace[0].agreed, 1)
  assert.equal(trace[0].probes[0].mismatch, true)
  assert(!JSON.stringify(trace).includes(candidate))
})

test('externally supplied inputs require two agreeing predictions and exclude previously seen values', async () => {
  const predictions = [{ content: '[1,3,8]' }, { content: '[3,7]' }]
  const result = await challengeEdit({ ...defaults, probeInputs: [[0], [2], [6]], infer: () => predictions.shift(),
    observe: (code, args) => {
      assert.deepEqual(args, [[2]])
      return [3]
    } })
  assert.equal(result.status, 'no-conflict')
  const invalid = await challengeEdit({ ...defaults, probeInputs: [[1, 2]], infer: () => assert.fail() })
  assert.equal(invalid.status, 'invalid-tests')
})

test('malformed, duplicated or disagreed predictions cannot trigger code execution', async () => {
  for (const reply of [{ content: '[[[0],1]]' }, { content: '[[[2],4]]' }, { content: '[[[2],3]]', truncated: true },
    { content: '[[[{"__proto__":1}],3]]' }, { calls: [{}] }, { content: '[[[1e999],2]]' }]) {
    const replies = [reply, { content: '[3]' }]
    const result = await challengeEdit({ ...defaults, infer: () => replies.shift(), observe: () => assert.fail() })
    assert(!result.suggestion)
  }
})

test('uncertain verification, regression, inconsistent execution and cancellation block suggestions', async () => {
  for (const status of ['unknown', 'fail', 'pass']) {
    const replies = [{ content: '[[[2],3]]' }, { content: '[3]' }, block(correction)]
    const result = await challengeEdit({ ...defaults, infer: () => replies.shift(), observe: async () => [2],
      verify: () => ({ status }) })
    assert(!result.suggestion)
  }
  const controller = new AbortController()
  await assert.rejects(challengeEdit({ ...defaults, signal: controller.signal, infer: () => controller.abort() }),
    { name: 'AbortError' })
})

test('independent contract generation omits the incorrect implementation and checks replacements', async () => {
  const prompts = []
  const result = await solveContract({ ...defaults, source: candidate, signature: 'function increment(value) {',
    infer: prompt => { prompts.push(prompt); return block(prompts.length === 1 ? candidate : correction) } })
  assert.equal(result.candidate, correction)
  assert(!prompts[1].includes(candidate))
  assert.equal(result.attempts[0].status, 'duplicate')
})

test('development fixtures have failing originals, disjoint inputs and positive controls', async () => {
  const known = ['values.filter(value => value.length > 0)', '((index % size) + size) % size',
    'Object.keys(record).find(key => record[key] === target) ?? null',
    'items.filter((value, index) => index === 0 || value !== items[index - 1])']
  for (const [index, task] of tasks.entries()) {
    const inputs = new Set(task.visible.map(([args]) => JSON.stringify(args)))
    assert(held[index].every(([args]) => !inputs.has(JSON.stringify(args))))
    const signal = AbortSignal.timeout(3000)
    const issues = []
    const originalStatus = await assess(task, task.source, task.visible, signal, issue => issues.push(issue))
    if (originalStatus.status === 'unknown') assert.deepEqual(issues, ['non-json'])
    else assert.equal(originalStatus.status, 'fail')
    if (task.split !== 'new-development') continue
    const original = task.signature + '\n  return ' + known.shift() + '\n}'
    assert.equal((await assess(task, original, [...task.visible, ...held[index]], signal)).status, 'pass')
  }
  assert.equal(known.length, 0)
})
