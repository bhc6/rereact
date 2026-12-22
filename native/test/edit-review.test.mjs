import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generalStep } from '../general.mjs'

const path = 'pkg/engine.rs'
const tool = (name, fields) => ({ function: { name, parameters: {
  properties: Object.fromEntries(fields.map(field => [field, {}])),
} } })
const pi = (oldText, newText) => ({ path, edits: [{ oldText, newText }] })
const dsh = (old_string, new_string) => ({ file_path: path, old_string, new_string, replace_all: false })
const proposal = params => ({ calls: [{ functionName: 'edit', params }] })
const source = 'alpha()\nalpha()\nreturn left + right'
const replacement = { oldText: 'left + right', newText: 'left - right' }
const revision = { content: JSON.stringify(replacement) }
function request(host = pi) {
  const field = host === pi ? 'path' : 'file_path'
  const params = { [field]: path, offset: 4, limit: 3 }
  const content = host === pi ? source + '\n\n[4 more lines in file. Use offset=7 to continue.]' :
    '<path>pkg/engine.rs</path>\n<type>file</type>\n<content>\n4: alpha()\n5: alpha()\n6: return left + right\n\n(End of file - total 6 lines)\n</content>'
  return { tools: [tool('read', [field]), tool('edit', Object.keys(host('', '')))],
    messages: [{ role: 'system', content: 'Preserve permissions.' }, { role: 'user', content: 'Edit the operation to subtract.' },
      { role: 'assistant', tool_calls: [{ id: 'one', function: { name: 'read', arguments: JSON.stringify(params) } }] },
      { role: 'tool', tool_call_id: 'one', content }] }
}
async function exercise(input, ...answers) {
  const steps = [], traces = []
  const result = await generalStep(input, async step => {
    if (steps.length) {
      assert.equal(step.messages[0], input.messages[0])
      assert.deepEqual(step.tools, [])
      assert.equal(step.tool_choice, 'none')
    }
    steps.push(step)
    assert.ok(answers.length)
    return answers.shift()
  }, new AbortController().signal, trace => traces.push(trace))
  assert.equal(answers.length, 0)
  return { result, steps, traces }
}

test('same-source revision is rechecked before returning either host format', async () => {
  for (const host of [pi, dsh]) {
    const input = request(host)
    const { result, traces } = await exercise(input, proposal(host('6: return left + right', 'bad')),
      revision, { content: 'return left + right' }, { content: 'PASS' })
    assert.deepEqual(result, proposal(host(replacement.oldText, replacement.newText)))
    assert.equal(traces[0].accepted, true)
    assert.equal(traces[0].attempts[0].reason, 'absent')
    assert.doesNotMatch(JSON.stringify(traces), /alpha|right|engine/)
    assert.equal(input.messages.length, 4)
  }
})

test('one critique passes its objection to one revision and a second rejection stops', async () => {
  const { steps, traces, result } = await exercise(request(), proposal(pi('left + right', 'right - left')),
    { content: 'return left + right' }, { content: 'wrong argument order' }, revision, { content: 'PASS with reservations' })
  assert.match(steps[3].messages.at(-1).content, /wrong argument order/)
  assert.equal(traces[0].attempts.length, 2)
  assert.equal(traces[0].accepted, false)
  assert.match(result.content, /unresolved/)
})

test('multiple matches, no-op, unknown arguments and attempted path changes are never authorized as revisions', async () => {
  for (const [before, after, reason] of [['alpha()', 'beta()', 'ambiguous'], ['right', 'right', 'unchanged'],
    ['alpha()\nalpha()', 'alpha()\nalpha(unit=4)', 'unconfirmed-argument']]) {
    const { result, traces } = await exercise(request(), proposal(pi(before, after)),
      { content: JSON.stringify({ ...replacement, path: '../other' }) })
    assert.ok(!result.calls)
    assert.equal(traces[0].attempts[0].reason, reason)
  }
})

test('an unchanged retry, tool call or truncated verdict cannot approve an edit', async () => {
  const original = proposal(pi(replacement.oldText, replacement.newText))
  for (const rejected of [proposal(pi('left', 'right')), { content: 'PASS', truncated: true }]) {
    const { result } = await exercise(request(), original, { content: 'NONE' }, rejected, revision)
    assert.ok(!result.calls)
  }
  assert.equal((await exercise(request(), original, { content: 'NONE' }, { content: 'PASS' })).result, original)
})

test('the location check cannot see a proposed replacement and detects a wrong unique target', async () => {
  const input = request()
  input.messages.at(-1).content = input.messages.at(-1).content.replace('alpha()', 'beta()')
  const { result, steps, traces } = await exercise(input, proposal(pi('beta()', 'unseen_candidate')),
    { content: 'return left + right' }, revision, { content: 'PASS' })
  assert.ok(!JSON.stringify(steps[1]).includes('unseen_candidate'))
  assert.equal(traces[0].attempts[0].reason, 'location-conflict')
  assert.equal(result.calls[0].params.edits[0].newText, replacement.newText)
})

test('unsupported batches and missing observation pairs do not initiate a rewrite', async () => {
  const action = proposal(pi('left', 'right'))
  const batch = { calls: [...action.calls, ...action.calls] }
  assert.equal((await exercise(request(), batch)).result, batch)
  const malformed = request()
  malformed.messages.at(-1).tool_call_id = 'wrong'
  assert.equal((await exercise(malformed, action)).result, action)
  const blocked = request()
  blocked.messages.at(-1).content = 'Permission denied'
  assert.equal((await exercise(blocked, action)).result, action)
})

test('cancellation prevents a proposal from reaching the host during review', async () => {
  const controller = new AbortController()
  await assert.rejects(generalStep(request(), async input => {
    if (input.tool_choice === 'none') controller.abort()
    return proposal(pi('left', 'right'))
  }, controller.signal), { name: 'AbortError' })
})

test('an invalid proposal can re-open another observed location without executing an edit', async () => {
  const input = request()
  input.messages[1].content = 'Search and read then edit under pkg/.'
  input.messages.splice(2, 0,
    { role: 'assistant', tool_calls: [{ id: 'grep1', function: { name: 'grep', arguments: '{"path":"pkg","pattern":"alpha"}' } }] },
    { role: 'tool', tool_call_id: 'grep1', content: 'engine.rs:4: alpha()\nother.rs:25: alpha()' })
  input.tools.push(tool('grep', ['path', 'pattern']))
  input.tools[0].function.parameters.properties = { path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }
  const replies = [proposal(pi('missing', 'incorrect')), { content: 'NONE' },
    { calls: [{ functionName: 'rereact_select_reference', params: { reference: 'pkg/other.rs:25' } }] }]
  const result = await generalStep(input, async () => replies.shift(), new AbortController().signal)
  assert.deepEqual(result.calls, [{ functionName: 'read', params: { path: 'pkg/other.rs', offset: 9, limit: 96 } }])
})

test('a unique task reference constrains a revision and prevents expansion to neighboring lines', async () => {
  const input = request()
  input.messages[1].content = 'Fix the left operand.'
  const { result, traces } = await exercise(input, proposal(pi('alpha()\nalpha()', 'noop')),
    { content: 'NO' }, { content: 'NONE' })
  assert.ok(!result.calls)
  assert.equal(traces[0].attempts[0].reason, 'unsupported')
  const expanded = { content: JSON.stringify({ oldText: source, newText: 'return 1' }) }
  const blocked = await exercise(input, proposal(pi('unknown', 'one')), expanded)
  assert.equal(blocked.traces[0].attempts[1].reason, 'expanded-scope')
  input.messages[1].content = 'Fix the left operand using Delta.'
  const lost = await exercise(input, proposal(pi('unknown', 'Delta')), revision)
  assert.equal(lost.traces[0].attempts[1].reason, 'lost-literal')
})

test('revising an explicit scalar preserves the text surrounding its replacement', async () => {
  const input = request()
  input.messages[1].content = 'Edit the northern label to Indigo.'
  input.messages.at(-1).content = 'northern: bronze\nsouthern: silver'
  for (const newText of ['Indigo', 'southern: Indigo', 'northern: Indigo']) {
    const change = { oldText: 'northern: bronze', newText }
    const valid = newText === 'northern: Indigo'
    const { traces } = await exercise(input, proposal(pi('silver', 'Indigo')),
      { content: JSON.stringify(change) }, ...valid ? [{ content: 'PASS' }] : [])
    assert.equal(traces[0].accepted, valid)
  }
})
