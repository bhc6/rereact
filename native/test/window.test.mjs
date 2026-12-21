import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chatTurns, focusedWindow, historyWindow, summaryRequest } from '../window.mjs'

const count = input => input.length
const user = content => ({ role: 'user', content })

test('a follow-up is a new user turn with previous replies in the model role', () => {
  const messages = [user('Remember my name'), { role: 'assistant', content: 'OK' }, user('Which name?')]
  assert.deepEqual(chatTurns(messages, count, 1024), {
    turns: [{ type: 'user', text: 'Remember my name' }, { type: 'model', response: ['OK'] }],
    prompt: 'Which name?',
  })
  assert.equal(chatTurns(messages, count, 20), undefined)
  assert.equal(chatTurns([...messages, { role: 'tool', content: 'result' }], count, 1024), undefined)
})
const pair = (id, content) => [
  { role: 'assistant', tool_calls: [{ id, function: { name: 'read', arguments: JSON.stringify({ file_path: id }) } }] },
  { role: 'tool', tool_call_id: id, content },
]

test('long requests preserve the task, policy, latest diagnostic and paired evidence, leaving history intact', () => {
  const messages = [{ role: 'system', content: 'Policy' }, user('Original goal')]
  for (let index = 0; index < 120; index++) messages.push(...pair('path-' + index, 'row ' + index + ' '.repeat(100)))
  messages.push(user('Focused step at depth 2. Read the latest.'), ...pair('latest', 'start' + '.'.repeat(8000) + 'end'))
  const before = JSON.stringify(messages)
  const view = historyWindow(messages, count, 940)
  assert.ok(view.length <= 940)
  assert.match(view, /Policy.*Original goal.*Focused step.*latest.*start.*shortened.*end/s)
  assert.doesNotMatch(view, /path-0"/)
  assert.equal(JSON.stringify(messages), before)
  assert.throws(() => historyWindow(messages, count, 30), /context exceeded/)
})

test('a summary request keeps the user task and prior checkpoint while fitting the actual window', () => {
  const summary = user('You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize.')
  const prior = user('This is an automatically generated checkpoint condensing history.\n<compacted-summary>carry me</compacted-summary>')
  const messages = [prior, user('continue the migration'), ...pair('src', 'x'.repeat(4000)), summary]
  assert.ok(summaryRequest(messages))
  assert.equal(summaryRequest([user('Discuss context checkpoint compaction')]), false)
  assert.match(historyWindow(messages, count, 850), /carry me.*continue the migration.*src.*COMPACTION/s)
})

test('orphan results are not spliced onto unrelated calls and small sessions stay intact', () => {
  const messages = [user('First'), ...pair('file', 'contents'), ...pair('other', 'unrelated').slice(1), user('Follow-up')]
  const output = historyWindow(messages, count, 800)
  assert.match(output, /First.*file.*contents.*Follow-up/s)
  assert.doesNotMatch(output, /omitted|unrelated/)
})

test('a focused step retains higher priority instructions, the checkpoint and permission reminder', () => {
  const messages = [{ role: 'system', content: 'policy' }, { role: 'developer', content: 'instructions' },
    user('This is an automatically generated checkpoint condensing prior messages.\n<compacted-summary>prior</compacted-summary>'),
    user('<system-reminder>read-only'), user('Inspect'), user('Focused step at depth 1. Read.'), ...pair('old', 'irrelevant')]
  const view = focusedWindow(messages, 'new task', count, 500)
  assert.match(view, /policy.*instructions.*read-only.*prior.*Focused step.*new task/s)
  assert.doesNotMatch(view, /irrelevant/)
  assert.throws(() => focusedWindow(messages, 't'.repeat(800), count, 500), /context exceeded/)
})

test('a long checkpoint cannot crowd out the latest tool result or force a hidden policy truncation', () => {
  const messages = [user('This is an automatically generated checkpoint condensing earlier work.\n<compacted-summary>'
    + 'x'.repeat(5000) + '</compacted-summary>'), user('Continue'), ...pair('src', 'result')]
  assert.match(historyWindow(messages, count, 700), /shortened.*Continue.*src.*result/s)
  assert.throws(() => historyWindow([{ role: 'system', content: 'x'.repeat(600) }, ...messages], count, 450),
    /context exceeded/)
})
