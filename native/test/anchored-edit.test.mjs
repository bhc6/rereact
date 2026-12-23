import assert from 'node:assert/strict'
import test from 'node:test'
import { generalStep } from '../general.mjs'
import { Continuations } from '../continuation.mjs'

const observation = ['def increment(x):', '    return x', '', 'pass', 'pass'].join('\n')
const tool = (name, properties) => ({ type: 'function', function: { name, parameters: { properties } } })
function scenario(pi = true) {
  const field = pi ? 'path' : 'file_path'
  const params = { [field]: 'lib/calc.py', offset: 1, limit: 10 }
  const content = pi ? observation : '<path>lib/calc.py</path>\n<type>file</type>\n<content>\n' +
    observation.split('\n').map((line, index) => (index + 1) + ': ' + line).join('\n') +
    '\n\n(End of file - total 5 lines)\n</content>'
  return { tools: [tool('read', { [field]: {} }),
    tool('edit', pi ? { path: {}, edits: {} } : { file_path: {}, old_string: {}, new_string: {} })],
  messages: [{ role: 'user', content: 'Fix increment and edit the implementation.' },
    { role: 'assistant', tool_calls: [{ id: 'read1', function: { name: 'read', arguments: JSON.stringify(params) } }] },
    { role: 'tool', content, tool_call_id: 'read1' }] }
}

const draft = { content: '', truncated: true }
const proposal = (line = '2') => ({ calls: [{ functionName: 'rereact_replace_line',
  params: { line, replacement: '    return x + 1' } }] })
const run = (request, infer, verify) => generalStep(request, infer, new AbortController().signal,
  undefined, verify, { continuations: new Continuations(), lineRecovery: true })

test('ordinary host verification does not enable experimental line recovery', async () => {
  const request = scenario()
  const answer = await generalStep(request, async step => {
    assert.notEqual(step.tools?.[0]?.function.name, 'rereact_replace_line')
    return step === request ? draft : { content: 'UNKNOWN' }
  }, new AbortController().signal, undefined, () => assert.fail(), { continuations: new Continuations() })
  assert.ok(!answer.calls)
})

for (const pi of [false, true]) test('a truncated edit uses a checked source reference for ' + (pi ? 'Pi' : 'DSH'), async () => {
  const request = scenario(pi)
  const seen = []
  const result = await run(request, async step => {
    if (step === request) return draft
    assert.equal(step.tools[0].function.name, 'rereact_replace_line')
    assert.deepEqual(step.tools[0].function.parameters.properties.line.enum, ['1', '2'])
    return proposal()
  }, input => { seen.push(input); return { status: 'pass' } })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].candidate, observation.replace('return x', 'return x + 1'))
  const expected = pi ? { path: 'lib/calc.py', edits: [{ oldText: '    return x', newText: '    return x + 1' }] }
    : { file_path: 'lib/calc.py', old_string: '    return x', new_string: '    return x + 1' }
  assert.deepEqual(result.calls, [{ functionName: 'edit', params: expected }])
})

test('truncated edit recovery never releases unverified or out-of-view changes', async () => {
  for (const line of ['2', '4', '11']) {
    const request = scenario()
    let checks = 0
    const result = await run(request, async step => step === request ? draft :
      step.tools?.[0]?.function.name === 'rereact_replace_line' ? proposal(line) : { content: 'UNKNOWN' },
    () => { checks++; return { status: 'unknown' } })
    assert.equal(checks, line === '2' ? 1 : 0)
    assert.ok(!result.calls)
  }
})

test('no edit fallback on explicit restrictions, ambiguous paths or refusal', async () => {
  for (const problem of ['read-only', 'denied', 'ambiguous']) {
    const request = scenario()
    if (problem === 'read-only') request.messages[0].content += ' Do not edit.'
    if (problem === 'denied') request.messages.at(-1).content = 'Permission denied'
    if (problem === 'ambiguous') request.messages[1].tool_calls[0].function.arguments =
      JSON.stringify({ path: '../outside', offset: 1, limit: 10 })
    const result = await run(request, async step => {
      assert.notEqual(step.tools?.[0]?.function.name, 'rereact_replace_line')
      return step === request ? draft : { content: 'UNKNOWN' }
    }, () => assert.fail())
    assert.ok(!result.calls)
  }
})
