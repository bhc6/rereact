import assert from 'node:assert/strict'
import { test } from 'node:test'
import { automatic } from '../local.mjs'

const original = 'def shift(value):\n    return value - 1'
function input(source = original, goal = 'Fix shift.\nassert shift(0) == 2\nassert shift(3) == 5') {
  const params = { path: 'sample', offset: 1, limit: 30 }
  return { tools: [{ function: { name: 'edit', parameters: { properties: { path: {}, edits: {} } } } }],
    messages: [{ role: 'user', content: goal }, { role: 'assistant', tool_calls: [{ id: 'one',
      function: { name: 'read', arguments: JSON.stringify(params) } }] },
    { role: 'tool', tool_call_id: 'one', content: source }] }
}
const edit = (newText, oldText = 'value - 1') => ({ calls: [{ functionName: 'edit',
  params: { path: 'sample', edits: [{ oldText, newText }] } }] })
const revise = (newText, oldText = 'value - 1') => ({ content: JSON.stringify({ oldText, newText }) })
async function exercise(request, replies, verifyEdit, controller = new AbortController()) {
  const prompts = [], traces = []
  const answer = await automatic(request, async step => {
    if (prompts.length) {
      assert.deepEqual(step.tools, [])
      assert.equal(step.tool_choice, 'none')
    }
    prompts.push(step.messages.at(-1).content)
    assert.ok(replies.length)
    return replies.shift()
  }, controller.signal, text => text.length, { zeroDomain: true, verifyEdit, onReasoning: event => traces.push(event) })
  assert.equal(replies.length, 0)
  return { answer, prompts, trace: traces.at(-1) }
}

test('two distinct failures reach the model before an independently checked correction', async () => {
  const { answer, prompts, trace } = await exercise(input(), [edit('value + 1'), revise('2'), revise('value + 2')])
  assert.deepEqual(answer, edit('value + 2'))
  assert.match(prompts[1], /actual.*1/)
  assert.match(prompts[2], /actual.*2/)
  assert.deepEqual(trace.attempts.map(item => item.execution), ['fail', 'fail', 'pass'])
  assert.doesNotMatch(JSON.stringify(trace), /actual|shift|expected/)
})

test('unsupported assertions and non-scalar evaluations cannot be approved by a PASS reply', async () => {
  const blocked = await exercise(input(original, 'Fix shift.\nassert shift(0) != 9'), [edit('value + 1')])
  assert.equal(blocked.trace.attempts[0].execution, 'unknown')
  assert.ok(!blocked.answer.calls)
  const invalid = await exercise(input(), [edit('unknown(value)'), { content: 'PASS' }])
  assert.ok(!invalid.answer.calls)
})

test('host check receives a literal replacement and can correct a non-code edit', async () => {
  const checked = []
  const { answer, prompts } = await exercise(input('cost: $2', 'Change the amount.'),
    [edit('$&', '$2'), revise('$3', '$2')], async (candidate, signal) => {
      assert.ok(Object.isFrozen(candidate))
      assert.ok(!signal.aborted)
      checked.push(candidate.candidate)
      return candidate.candidate === 'cost: $3' ? { status: 'pass' } :
        { status: 'fail', feedback: 'The amount must be numeric.' }
    })
  assert.deepEqual(checked, ['cost: $&', 'cost: $3'])
  assert.match(prompts[1], /must be numeric/)
  assert.deepEqual(answer, edit('$3', '$2'))
})

test('a host failure, timeout or malformed response cannot silently fall back to approval', async () => {
  for (const check of [() => ({ status: 'unknown' }), () => true, () => { throw Error('private details') }]) {
    const { answer, trace } = await exercise(input(), [edit('value + 2')], check)
    assert.ok(!answer.calls)
    assert.doesNotMatch(JSON.stringify({ trace, answer }), /private details/)
  }
  const controller = new AbortController()
  await assert.rejects(exercise(input(), [edit('value + 2')], () => {
    controller.abort()
    return { status: 'pass' }
  }, controller), { name: 'AbortError' })
})

test('host approval cannot override a failed explicit example, retries stop on duplicates or budget', async () => {
  const duplicate = await exercise(input(), [edit('1'), revise('1')], () => ({ status: 'pass' }))
  assert.ok(!duplicate.answer.calls)
  assert.equal(duplicate.trace.attempts.length, 1)
  const exhausted = await exercise(input(), [edit('1'), revise('2'), revise('3')])
  assert.ok(!exhausted.answer.calls)
  assert.equal(exhausted.trace.attempts.length, 3)
})

test('partial windows are labeled and do not masquerade as a complete function', async () => {
  const request = input(original + '\n\n[20 more lines in file. Use offset=3 to continue.]')
  const { answer } = await exercise(request, [edit('value + 1')], candidate => {
    assert.equal(candidate.complete, false)
    assert.equal(candidate.source, original)
    return { status: 'unknown' }
  })
  assert.ok(!answer.calls)
})

test('a final group checks distinct sibling proposals in order and returns only the first verified change', async () => {
  const blocks = ['3', '4', 'value + 2', '99'].map(expression =>
    '\x60\x60\x60python\ndef shift(value):\n    return ' + expression + '\n\x60\x60\x60').join('\n')
  const { answer, trace } = await exercise(input(), [edit('3'), revise('2'), { content: blocks }])
  assert.deepEqual(trace.attempts.map(item => item.execution), ['fail', 'fail', 'fail', 'pass'])
  assert.deepEqual(answer, edit('    return value + 2', '    return value - 1'))
})
