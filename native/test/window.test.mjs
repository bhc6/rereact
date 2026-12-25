import assert from 'node:assert/strict'
import { test } from 'node:test'
import { focusedWindow, historyWindow, summaryRequest } from '../window.mjs'
import { localHistory, generateLocal } from '../local.mjs'

const count = input => input.length
const user = content => ({ role: 'user', content })

test('a follow-up is a new user turn with previous replies in the model role', () => {
  const messages = [user('Remember my name'), { role: 'assistant', content: 'OK' }, user('Which name?')]
  assert.deepEqual(localHistory(messages), [
    { type: 'user', text: 'Remember my name' }, { type: 'model', response: ['OK'] },
    { type: 'user', text: 'Which name?' },
  ])
})
const pair = (id, content) => [
  { role: 'assistant', tool_calls: [{ id, function: { name: 'read', arguments: JSON.stringify({ file_path: id }) } }] },
  { role: 'tool', tool_call_id: id, content },
]

test('local chat preserves the full DSH transcript, nested schemas and parallel call IDs', async () => {
  const first = pair('original', '41')
  const second = pair('other', '17')
  const large = 'A'.repeat(18000)
  const messages = [{ role: 'system', content: 'Policy' }, user('Read both'), {
    role: 'assistant', content: 'Checking', tool_calls: [...first[0].tool_calls, ...second[0].tool_calls],
  }, second[1], first[1], { role: 'assistant', content: [{ type: 'text', text: 'Values sent' }] },
  { role: 'developer', content: 'No edits' }, user(large), user('Actually, use the second value.')]
  const original = structuredClone(messages)
  const params = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  const tools = [{ function: { name: 'lookup', description: 'Lookup', parameters: params } }]
  const calls = [{ functionName: 'lookup', params: { path: 'one' } }, { functionName: 'lookup', params: { path: 'two' } }]
  const output = await generateLocal({ async generateResponse(history, options) {
    assert.deepEqual(history, [
      { type: 'system', text: 'Policy' }, { type: 'user', text: 'Read both' },
      { type: 'model', response: ['Checking',
        { type: 'functionCall', name: 'read', params: { file_path: 'original' }, result: '41', startsNewChunk: true },
        { type: 'functionCall', name: 'read', params: { file_path: 'other' }, result: '17', startsNewChunk: false },
        'Values sent'] },
      { type: 'system', text: 'No edits' }, { type: 'user', text: large },
      { type: 'user', text: 'Actually, use the second value.' },
    ])
    assert.deepEqual(options.functions, { lookup: { description: 'Lookup', params } })
    assert.throws(options.contextShift.size, /context window exceeded/)
    return { response: 'I will check', functionCalls: calls, metadata: { stopReason: 'functionCalls' } }
  } }, { messages, tools })
  assert.deepEqual(output, { content: 'I will check', calls })
  assert.deepEqual(messages, original)
})

test('only rereact narrows oversized read limits to the host cap, preserving paths and batches', async () => {
  const fields = { file_path: { type: 'string' },
    offset: { type: 'number', description: '1-based first line to return. Defaults to 1.' },
    limit: { type: 'number', description: 'Maximum number of lines to return. Defaults to 37.' } }
  const tools = ['read', 'edit'].map(name => ({ function: { name, parameters: { type: 'object', properties: fields } } }))
  const params = { file_path: 'src/notes.txt', offset: 17, limit: 1e16 }
  const calls = [{ functionName: 'read', params }, { functionName: 'edit', params },
    { functionName: 'read', params: { ...params, limit: 5 } }]
  const original = structuredClone(calls)
  const chat = { async generateResponse() { return { functionCalls: calls, metadata: {}, response: '' } } }
  const generate = async model => (await generateLocal(chat, { model, tools, messages: [user('Read')] })).calls
  assert.deepEqual(await generate('rereact-local'), original)
  assert.deepEqual(await generate('rereact'), [{ ...calls[0], params: { ...params, limit: 37 } }, ...calls.slice(1)])
  fields.limit.description = 'Default page size 37'
  assert.deepEqual(await generate('rereact'), original)
  fields.limit.maximum = 73
  assert.equal((await generate('rereact'))[0].params.limit, 73)
  assert.deepEqual(calls, original)
})

test('local backend rejects incomplete tool pairs and does not fabricate completed calls on truncation', async () => {
  const [call, result] = pair('a', '1')
  assert.throws(() => localHistory([result]), /Unpaired/)
  assert.throws(() => localHistory([call, user('followup'), result]), /Missing/)
  assert.throws(() => localHistory([call]), /Missing/)
  assert.throws(() => localHistory([{ ...call, tool_calls: [...call.tool_calls, ...call.tool_calls] }]), /Invalid/)
  assert.throws(() => localHistory([user([{ type: 'image_url' }])]), /text content/)
  const messages = [user('A tool failed. Continue.'), call, result, user('You are performing a CONTEXT CHECKPOINT COMPACTION.')]
  const output = await generateLocal({ async generateResponse(history, options) {
    assert.equal(options.functions, undefined)
    assert.equal(history.at(-1).text, messages.at(-1).content)
    assert.equal(history[0].text, messages[0].content)
    return { response: 'partial', metadata: { stopReason: 'maxTokens' } }
  } }, { messages, tools: [{ function: { name: 'read' } }], tool_choice: 'none' })
  assert.deepEqual(output, { content: 'partial', truncated: true })
})

test('guided requests preserve the task, policy, latest diagnostic and paired evidence, leaving history intact', () => {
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

test('a user request that opens like a steering note is still the current task', async () => {
  // Steering notes arrive as user-role text. Matching them by a short prefix
  // reclassified ordinary requests, so the latest task was skipped and an
  // older one answered instead.
  const { guidance } = await import('../window.mjs')
  const { currentTask } = await import('../scaling.mjs')
  for (const request of [
    'A tool I wrote keeps crashing on startup. Please fix server.js.',
    'After a change, the build breaks. Find why.',
    'Repeated calls to the API time out. Debug it.',
    'Plan abandoned last week -- revive it.',
  ]) {
    assert.equal(guidance(request), false, request)
    const task = currentTask([user('Original task: refactor parser.js'),
      { role: 'assistant', content: 'Done.' }, user(request)])
    assert.equal(task?.goal, request)
  }
})

test('every steering note the agent emits is still recognised', async () => {
  const { guidance } = await import('../window.mjs')
  const { Plan } = await import('../agent.mjs')
  const plan = new Plan()
  plan.expand(plan.validate([{ goal: 'g', tool: 'read' }], new Set(['read'])))
  for (const note of [
    plan.prompt(),
    new Plan().prompt(),
    'One direct tool call per focused step. Inspect its result before choosing the next action.',
    'One focused action. Use edit once if appropriate, or report a blocker. ',
    'After a change, consider an independent boundary case from the requirements. Verify behavior.',
    'A tool could not run. Respect permission decisions. Do not claim its work completed.',
    'A tool failed. Discard dependent steps. Inspect the error and current changes before retrying. ',
    'Repeated calls made no progress. Focused step. Use read once.',
    'The plan still has unexecuted actions. Continue if appropriate, or state what remains incomplete.',
    'Plan abandoned. Reassess unfinished work and report any blockers.',
    'Planning failed repeatedly. Take a direct action if appropriate, or report a blocker.',
    'The requested action was not available. Reassess the outstanding goal.',
    'The planned tool is no longer available. Reassess using the current tools.',
  ]) assert.equal(guidance(note), true, note)
})
