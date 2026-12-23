import assert from 'node:assert/strict'
import { test } from 'node:test'
import { functionScope, projectExpression, preserveOperands } from '../function-scope.mjs'
import { reviewEdit } from '../edit-review.mjs'
import { currentTask } from '../scaling.mjs'
import { digest } from '../policy.mjs'
import { trial } from '../../examples/scope_trials.mjs'
import { replay } from '../../examples/scope_score.mjs'

const fence = text => ({ content: '\x60\x60\x60js\n' + text + '\n\x60\x60\x60' })
const original = 'function net(value) {\n  return value + fee\n}'
const moduleSource = 'const fee = 2\nexport ' + original + '\nfunction other() { return fee }\n'
const fixed = original.replace('+', '-')

test('a reformatted proposal can only contribute the corresponding single expression', () => {
  const proposal = 'function net(value) {\n  return value - fee;\n}\n'
  const source = original
  assert.deepEqual(projectExpression(source, 'value + fee', proposal), { oldText: 'value + fee', newText: 'value - fee' })
  for (const altered of [proposal.replace('return', 'other(); return'), proposal.replace('value - fee', 'g()'),
    proposal.replace('value - fee', 'value -\nfee'), proposal.replace('value - fee', 'value + fee')])
    assert(!projectExpression(source, 'value + fee', altered))
  assert(!projectExpression(source, 'value', proposal))
  const retain = newText => preserveOperands(source, { oldText: 'value + fee', newText })
  assert.deepEqual(retain('other - fee'), { oldText: 'value + fee', newText: 'value - fee' })
  for (const expression of ['value - fee', 'other + fee', 'other() - fee', 'value * 3', 'invalid('])
    assert(!retain(expression))
})

test('only a unique top-level function body may change and the module is reparsed', () => {
  const scope = functionScope(moduleSource, 'value + fee')
  assert.equal(scope.merge(fence(fixed)), moduleSource.replace('+', '-'))
  assert(scope.prompt(true).includes('const fee = 2'))
  assert(scope.prompt(true).includes('function other'))
  assert(!scope.prompt(true).includes('value + fee'))
  for (const bad of [fixed + '\nrun()', fixed + '\n' + original, fixed.replace('net', 'gross'),
    fixed.replace('value)', 'value, fee)'), fixed.replace('return', 'let let'), original,
    fixed + '\n// side effect', fixed.replace('value - fee', 'value -')]) {
    assert.equal(scope.merge(fence(bad)), undefined)
  }
  for (const target of [undefined, 'return', '2\nexport', 'missing', '']) assert(!functionScope(moduleSource, target))
  for (const value of [{ truncated: true }, { calls: [{}] }]) assert(!scope.merge({ ...fence(fixed), ...value }))
  const arrow = 'const count = (values) => { return 0 };'
  assert.equal(functionScope(arrow).merge(fence(arrow.replace('0', 'values.length'))), arrow.replace('0', 'values.length'))
})

function fixture(pi) {
  const field = pi ? 'path' : 'file_path'
  const params = pi ? { path: 'price.js', edits: [{ oldText: 'value + fee', newText: 'value * fee' }] } :
    { file_path: 'price.js', old_string: 'value + fee', new_string: 'value * fee' }
  const tools = [{ function: { name: 'edit', parameters: {
    properties: Object.fromEntries(Object.keys(params).map(name => [name, {}])) } } }]
  const messages = [{ role: 'system', content: 'Keep policy.' }, { role: 'user', content: 'Fix net to deduct the fee.' }]
  for (const [file, code] of [['caller.js', 'unrelated()\nconst total = net(invoice)'], ['price.js', moduleSource.trimEnd()]]) {
    const lines = code.split('\n')
    const content = pi ? code : '<path>' + file + '</path>\n<type>file</type>\n<content>\n' +
      lines.map((line, index) => (index + 1) + ': ' + line).join('\n') +
      '\n\n(End of file - total ' + lines.length + ' lines)\n</content>'
    messages.push({ role: 'assistant', tool_calls: [{ id: file, function: { name: 'read',
      arguments: JSON.stringify({ [field]: file }) } }] }, { role: 'tool', tool_call_id: file, content })
  }
  return { request: { messages, tools }, answer: { calls: [{ functionName: 'edit', params }] } }
}

test('DSH and Pi use observed callers, withhold the rejected body and require exact host verification', async () => {
  for (const pi of [true, false]) for (const status of ['pass', 'unknown']) {
    const { request, answer } = fixture(pi)
    const prompts = [], events = [], checked = []
    const result = await reviewEdit(currentTask(request.messages), request, answer, step => {
      assert.deepEqual(step.tools, [])
      assert.deepEqual(step.messages.slice(0, -1), request.messages.slice(0, 2))
      prompts.push(step.messages.at(-1).content)
      return fence(prompts.length === 1 ? fixed + '\nother()' : fixed)
    }, event => events.push(event), ({ candidate, path }) => {
      assert.equal(path, 'price.js')
      checked.push(candidate)
      return candidate.includes('value - fee') ? { status } : { status: 'fail', feedback: 'check failed' }
    }, AbortSignal.timeout(2000), undefined, { explore: true, checkSearch: { mode: 'function', rounds: 3 } })
    assert.equal(prompts.length, 2)
    assert(prompts[0].includes('value + fee'))
    assert(!prompts[1].includes('value + fee') && !prompts[1].includes('value * fee'))
    assert(prompts[1].includes('net(invoice)') && !prompts[1].includes('unrelated'))
    assert.deepEqual(checked, ['*', '+', '-'].map(op => moduleSource.trimEnd().replace('+', op)))
    assert.equal(events[0].search.scope.references[0].line, 2)
    assert(!JSON.stringify(events).includes('invoice'))
    if (status === 'unknown') assert(!result.calls)
    else {
      const params = result.calls[0].params
      const change = pi ? params.edits[0] : { oldText: params.old_string, newText: params.new_string }
      assert.equal(moduleSource.replace(change.oldText, change.newText), moduleSource.replace('+', '-'))
    }
  }
})

test('behavior retries share only structured check evidence across isolated host branches', async () => {
  for (const pi of [true, false]) {
    const { request, answer } = fixture(pi)
    const prompts = [], events = []
    const result = await reviewEdit(currentTask(request.messages), request, answer, step => {
      assert.equal(step.tool_choice, 'none')
      assert.deepEqual(step.tools, [])
      prompts.push(step.messages.at(-1).content)
      return fence(prompts.length === 1 ? original.replace('+', '/') : fixed)
    }, event => events.push(event), ({ candidate }) => candidate.includes('value - fee') ? { status: 'pass' } : {
      status: 'fail', feedback: 'raw failure text',
      checks: [{ status: 'fail', feedback: 'deduct charge' }, { status: 'pass', feedback: 'passing detail' }],
    }, AbortSignal.timeout(2000), undefined, { explore: true, checkSearch: { mode: 'behavior', rounds: 4 } })
    assert.equal(result.calls[0].functionName, 'edit')
    assert.equal(prompts.length, 2)
    for (const prompt of prompts) {
      assert(prompt.includes('deduct charge') && prompt.includes('net(invoice)'))
      assert(!/raw failure text|passing detail|value [+*/] fee/.test(prompt))
    }
    const nodes = events[0].search.nodes
    assert(nodes[0].repeated)
    assert.notEqual(nodes[0].approach, nodes[1].approach)
    assert(!JSON.stringify(events).includes('deduct charge'))
  }
})

test('recursive mode inserts an isolated planning node before each implementation node', async () => {
  const { request, answer } = fixture(true)
  const prompts = [], events = []
  const result = await reviewEdit(currentTask(request.messages), request, answer, step => {
    prompts.push(step.messages.at(-1).content)
    assert.deepEqual(step.tools, [])
    if (prompts.length % 2 === 1) return { content: '1. Preserve the function contract\n2. Deduct the fee exactly once' }
    return fence(prompts.length === 2 ? fixed : fixed)
  }, event => events.push(event), ({ candidate }) => candidate.includes('value - fee') ? { status: 'pass' } : {
    status: 'fail', feedback: 'check failed',
    checks: [{ status: 'fail', feedback: 'deduct charge' }],
  }, AbortSignal.timeout(2000), undefined, { explore: true, checkSearch: { mode: 'recursive', rounds: 2 } })
  assert.equal(result.calls[0].functionName, 'edit')
  assert.equal(prompts.length, 2)
  assert(prompts[0].includes('Decompose the original programming task'))
  assert(prompts[1].includes('independentObligations'))
  assert(!prompts[1].includes('value + fee'))
  assert(events[0].search.nodes[0].plan)
  assert.deepEqual(events[0].search.plans[0].count, 2)
  assert.equal(events[0].search.state.goal, digest('Fix net to deduct the fee.'))
  assert.equal(events[0].search.state.failures.length, 1)
  assert(!JSON.stringify(events).includes('Deduct the fee exactly once'))
})

test('blind trial pairs the second seeds, scores only documented examples, and detects tampered traces', async () => {
  const source = '/* >>> net(2)\n1\n*/\n' + original.replace('fee', '1')
  const calls = [], requests = []
  const result = await trial(source, 0, (arm, request) => {
    requests.push(request)
    const reply = fence(original.replace('fee', '1').replace('+', arm === 'masked' ? '-' : '*'))
    calls.push({ arm, key: digest(JSON.stringify(request)), reply, tokens: 20, ms: 1 })
    return reply
  })
  assert.equal(requests[1].seed, requests[2].seed)
  assert.deepEqual(result.candidates.masked.checks, [true])
  assert.equal(result.selected.masked, result.candidates.masked.hash)
  assert.equal(result.selected.repeat, result.selected.first)
  const row = JSON.parse(JSON.stringify({ index: 0, calls, result }))
  await replay(source, row, 0)
  row.result.selected.masked = result.selected.first
  await assert.rejects(replay(source, row, 0))
})
