import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateLocal } from '../local.mjs'
import { proposalBudget, allocation, sourcePolicy } from '../revision.mjs'
import { evaluate, extract } from '../../examples/interface_score.mjs'
import { grade } from '../../examples/host_replay_score.mjs'
import { requireHostNode } from '../../examples/repo_hosts.mjs'

test('only trusted local settings raise the output ceiling or allocate thought tokens', async () => {
  const settings = []
  const chat = { async generateResponse(history, options) {
    settings.push([options.maxTokens, options.budgets.thoughtTokens])
    return { response: 'ok', metadata: {} }
  } }
  const request = { messages: [{ role: 'user', content: 'Hello' }], max_tokens: 2000, thoughtTokens: 999 }
  await generateLocal(chat, request)
  const generation = { outputLimit: 1536, thoughtTokens: 512 }
  await generateLocal(chat, request, undefined, generation)
  await generateLocal(chat, { ...request, max_completion_tokens: 20 }, undefined, generation)
  assert.deepEqual(settings, [[768, 0], [1536, 512], [20, 19]])
  await assert.rejects(generateLocal(chat, request, undefined, { thoughtTokens: -1 }), /generation limits/)
})

test('only internal proposal calls report aggregate thought usage within the output ceiling', async () => {
  const chat = { async generateResponse(history, options) {
    assert.equal(options.budgets.thoughtTokens, 19)
    options.onResponseChunk({ segmentType: 'thought', tokens: [1, 2] })
    options.onResponseChunk({ tokens: [3] })
    return { response: 'ok', metadata: {} }
  } }
  const request = { messages: [{ role: 'user', content: 'Hello' }], max_tokens: 20, [proposalBudget]: 256 }
  assert.deepEqual(await generateLocal(chat, request), { content: 'ok', calls: [], thoughtUsed: 2 })
  assert(!JSON.stringify(request).includes('256'))
})

test('adaptive exploration stops after three stalls and resets on a verified improvement', () => {
  const policy = sourcePolicy({ mode: 'adaptive', rounds: 5, thoughtTokens: 256 })
  for (const thoughtTokens of [-1, 385, false, 0.1])
    assert.throws(() => sourcePolicy({ ...policy, thoughtTokens }))
  assert.deepEqual(sourcePolicy({ mode: 'recursive', rounds: 4 }), { mode: 'recursive', rounds: 4 })
  const review = { data: { checks: ['a', 'b'].map(feedback => ({ status: 'fail', feedback })) } }
  assert.equal(allocation(policy, []).thoughtTokens, 0)
  assert.equal(allocation(policy, [{}], review).thoughtTokens, 256)
  assert.equal(allocation(policy, [{}], review).focus, 'a')
  assert.equal(allocation(policy, [{}, {}], review).focus, 'b')
  assert.equal(allocation(policy, [{}, {}, {}], review).stop, 'no-progress')
  assert.equal(allocation(policy, [{}, {}, { improved: true }], review).thoughtTokens, 0)
})

test('host preflight rejects unsupported Node before generation', () => {
  for (const version of ['22.20.0', '24.22.2', '25.1.0', '26.13.0']) assert.throws(() => requireHostNode(version), /DSH trials/)
  for (const version of ['24.22.3', '26.13.1']) requireHostNode(version)
})

test('semantic recovery stays separate from strict submission and unsupported output', () => {
  const result = extract({ finish_reason: 'stop', message: { content: 'Use this:\nreturn x + 9' } })
  assert.equal(result.strict, false)
  assert.equal(evaluate(0, result.expression), 'pass')
  assert.equal(evaluate(0, 'x + 2'), 'wrong')
  assert.equal(evaluate(0, 'other(x)'), 'unsupported')
  const tool = args => ({ finish_reason: 'tool_calls', message: {
    tool_calls: [{ function: { name: 'edit', arguments: JSON.stringify(args) } }] } })
  const args = { file_path: 'src/module0.py', old_string: 'return x + 2', new_string: 'return x + 9' }
  assert.equal(grade(0, 'dsh', tool(args)).status, 'pass')
  assert.equal(grade(0, 'dsh', tool({ ...args, old_string: '2:     return x + 2' })).status, 'anchor')
  assert.equal(grade(0, 'dsh', tool({ ...args, new_string: args.old_string })).status, 'noop')
})
