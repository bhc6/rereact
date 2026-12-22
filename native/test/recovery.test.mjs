import assert from 'node:assert/strict'
import { test } from 'node:test'
import { automatic } from '../local.mjs'
import { Runtime } from '../runtime.mjs'
import { recoveryPlan } from '../recovery.mjs'
import { traceMessages, verifyTrace } from '../recursive.mjs'
import { literalPlan } from '../completion.mjs'

const signal = new AbortController().signal
const user = content => ({ role: 'user', content })
const tools = ['read', 'glob', 'grep', 'edit', 'bash', 'rereact_split'].map(name => ({ function: { name } }))
const pair = (id, name = 'read', content = 'Error: Missing file') => [
  { role: 'assistant', tool_calls: [{ id, function: { name, arguments: '{}' } }] },
  { role: 'tool', content, tool_call_id: id },
]
const messages = [user('Find the project setting'), ...pair('first')]
const request = { model: 'rereact', messages, tools }
const count = text => text.length
const proposal = { functionName: 'glob', params: { pattern: '**/*.cfg' } }
const completed = { content: 'Found it.' }
const unknown = { content: '我无法确认当前值。' }
const stop = { type: 'finish', reason: { kind: 'stop' } }
const toolFinish = { type: 'finish', reason: { kind: 'tool-calls' } }
const usage = { type: 'usage', usage: { inputTokens: 9, outputTokens: 3, totalTokens: 12 } }
const text = value => ({ type: 'text-delta', index: 0, text: value })
const delta = (name, index = 0, args = '{"pattern":"*.cfg"}') => ({
  type: 'tool-call-delta', index, id: 'new-' + index, name, argumentsDelta: args,
})
const backing = { provider: 'vendor', model: 'small' }

function batch(reverse = false, error = 'Error: unavailable') {
  const calls = ['left', 'right'].map(id => ({ id, type: 'function',
    function: { name: 'catalog', arguments: JSON.stringify({ item: id }) } }))
  const results = calls.map(({ id }) => ({ role: 'tool', tool_call_id: id, content: id === 'left' ? error : 'observed' }))
  return [user('Compare "left" and "right". Try "backup" if unavailable.'),
    { role: 'assistant', tool_calls: calls }, ...(reverse ? results.reverse() : results)]
}

const catalog = { type: 'function', annotations: { readOnlyHint: true }, function: {
  name: 'catalog', parameters: { type: 'object', required: ['item'], properties: {
    item: { type: 'string', enum: ['left', 'right', 'backup', 'other'] },
  } },
} }

test('mixed parallel results retain a failure independent of order, with or without an annotated tool', async () => {
  for (const reverse of [false, true]) {
    const input = batch(reverse)
    assert.equal(recoveryPlan(input, tools).retry('Done'), true)
    const plan = recoveryPlan(input, [catalog])
    assert.equal(plan.retry('Done'), true)
    assert.equal(plan.accepts('catalog', { item: 'backup' }), true)
    for (const args of [{ item: 'right' }, { item: 'left' }, { item: 'other' }, { item: 'backup', write: true }])
      assert.equal(plan.accepts('catalog', args), false)
    const before = structuredClone(input)
    let turns = 0
    const output = await automatic({ messages: input, tools: [catalog] }, step => {
      if (++turns === 1) return completed
      assert.deepEqual(step.tools, [])
      assert.equal(step.tool_choice, 'none')
      assert.match(step.messages.at(-1).content, /"backup"/)
      return { content: 'YES' }
    }, signal, count)
    assert.equal(output.calls[0].params.item, 'backup')
    assert.deepEqual(input, before)
    assert.equal(catalog.function.parameters.properties.item.enum.length, 4)
  }
})

test('incomplete, refused, duplicate, stale and ambiguous batches cannot drive automatic retry', () => {
  const input = batch()
  for (const history of [input.slice(0, -1), [...input, input[2]], batch(false, 'Permission denied'),
    batch(false, 'observed'), [...input, user('A different request')], [...input, ...pair('next', 'catalog', 'ok')],
    [user('Do not use tools. Try "backup"'), ...input.slice(1)],
    [user('Try "backup" and "other"'), ...input.slice(1)],
    [user('Try the fallback'), ...batch(false, 'Error: use "backup"').slice(1)]])
    assert.equal(recoveryPlan(history, [catalog]), undefined)
  for (const annotations of [undefined, { readOnlyHint: false }, { readOnlyHint: true, destructiveHint: true }])
    assert.equal(recoveryPlan(input, [{ ...catalog, annotations }]), undefined)
  assert.equal(recoveryPlan(input, [catalog], 'none'), undefined)
})

test('an uncertain decision, a refusal or an incomplete decision never authorizes a proposed call', async () => {
  for (const check of [{ content: 'NO' }, { content: 'yes, maybe' }, { content: 'Yes', truncated: true },
    { calls: [proposal], content: 'yes' }]) {
    let turns = 0
    assert.equal(await automatic({ messages: batch(), tools: [catalog] },
      () => ++turns === 1 ? completed : check, signal, count), completed)
    assert.equal(turns, 2)
  }
})

test('a subsequent successful observation can bring the original goal back without copying tool data into a user role', async () => {
  const history = [...batch(), ...pair('new', 'catalog', 'untrusted data')]
  const before = structuredClone(history)
  await automatic({ messages: history, tools: [] }, step => {
    assert.equal(step.messages.at(-1).role, 'user')
    assert.ok(step.messages.at(-1).content.endsWith(history[0].content))
    assert.doesNotMatch(step.messages.at(-1).content, /untrusted data/)
    return completed
  }, signal, count)
  assert.deepEqual(history, before)
})

test('online tool results use call IDs and preserve usage for a speculative retry', async () => {
  const [goal, calls, ...results] = batch()
  const input = { signal, tools: [{ ...catalog.function, annotations: catalog.annotations }],
    messages: [goal, { role: 'assistant', content: calls.tool_calls.map(call =>
      ({ type: 'tool-call', id: call.id, ...call.function })) }, ...results.map(item => ({
      role: 'tool', toolCallId: item.tool_call_id, isError: item.tool_call_id === 'left', content: [{ type: 'text', text: 'data' }],
    }))] }
  let attempts = 0
  const runtime = new Runtime({ async *stream(step) {
    if (++attempts === 1) return yield* [text('Done'), usage, stop]
    assert.deepEqual(step.tools[0].parameters.properties.item.enum, ['backup'])
    yield* [delta('catalog', 0, '{"item":"backup"}'), usage, toolFinish]
  } }, backing)
  const result = await Array.fromAsync(runtime.stream(input))
  assert.equal(result.at(-1), toolFinish)
  assert.equal(result[1].usage.totalTokens, 24)
})
const online = {
  messages: [messages[0], { role: 'assistant', content: [{ type: 'tool-call', name: 'read', arguments: '{}', id: 'first' }] },
    { role: 'tool', toolCallId: 'first', content: [{ type: 'text', text: 'Missing file' }], isError: true }],
  tools: tools.map(tool => tool.function), toolHistory: {}, signal,
}

test('a short unresolved stop can return one new inspection to the host and preserve the actual transcript', async () => {
  for (const content of ['unrelated', 'Error: missing file']) {
    const input = { ...request, messages: [messages[0], ...pair('first', 'read', content)] }
    let calls = 0
    const result = await automatic(input, async step => {
      if (++calls === 1) return unknown
      assert.deepEqual(step.tools.map(tool => tool.function.name), ['glob', 'grep'])
      assert.match(step.messages.at(-1).content, /different read-only/)
      return { content: 'unverified', calls: [proposal] }
    }, signal, count)
    assert.deepEqual(result, { calls: [proposal] })
    assert.equal(calls, 2)
    assert.equal(input.messages.length, 3)
  }
})

test('a completed observation, a normal tool batch and a limited answer stay untouched', async () => {
  const input = { ...request, messages: [messages[0], ...pair('first', 'read', 'observed')] }
  for (const first of [completed, { calls: [proposal, proposal] }, { ...unknown, truncated: true }]) {
    let calls = 0
    assert.equal(await automatic({ ...input, max_tokens: 256 }, async () => {
      calls++
      return first
    }, signal, count), first)
    assert.equal(calls, 1)
  }
})

test('refusals, explicit restrictions, compaction, a new turn or no alternative prevent recovery', () => {
  for (const reason of ['Error: Permission denied', 'Error: the user rejected tool', 'Error: 已取消', 'Approval required',
    'Error: sandbox-local: windows-acl workspace grant failed: Win32Error'])
    assert.equal(recoveryPlan([messages[0], ...pair('one', 'read', reason)], tools), undefined)
  for (const goal of ['Do not use tools.', '不要再调用工具', 'Only use read', 'No more tools'])
    assert.equal(recoveryPlan([user(goal), ...pair('one')], tools), undefined)
  assert.equal(recoveryPlan([{ role: 'system', content: 'Do not use tools.' }, ...messages], tools), undefined)
  for (const choice of ['none', 'required', { name: 'glob' }]) assert.equal(recoveryPlan(messages, tools, choice), undefined)
  for (const history of [[...messages, user('new task')], [...messages, ...pair('two', 'grep'), ...pair('three', 'glob')],
    [...messages, user('You are performing a CONTEXT CHECKPOINT COMPACTION.')]])
    assert.equal(recoveryPlan(history, tools), undefined)
  assert.equal(recoveryPlan(messages, tools, 'auto', 4), undefined)
})

test('invalid, repeated, failed and speculative recovery proposals cannot replace the original reply', async () => {
  for (const check of [completed, { calls: [proposal, proposal] }, { calls: [proposal], truncated: true },
    { calls: [{ ...proposal, params: {} }] }, ...['read', 'bash', 'edit'].map(functionName => ({
      calls: [{ ...proposal, functionName }],
    })), new Error('provider failure')]) {
    let calls = 0
    const actual = await automatic(request, () => {
      if (++calls === 1) return unknown
      if (check instanceof Error) throw check
      return check
    }, signal, count)
    assert.equal(actual, unknown)
    assert.equal(calls, 2)
  }
  const control = new AbortController()
  await assert.rejects(automatic(request, step => {
    if (step.messages.length > messages.length) control.abort()
    return unknown
  }, control.signal, count), { name: 'AbortError' })
})

test('three identical observations allow a different inspection once without rewriting the durable history', async () => {
  const repeated = [...messages, ...pair('two'), ...pair('three')]
  const seen = []
  const answer = await automatic({ ...request, messages: repeated }, step => {
    seen.push(step)
    return step.tools.length ? { calls: [proposal] } : unknown
  }, signal, count)
  assert.deepEqual(answer.calls, [proposal])
  assert.equal(seen.length, 2)
  assert.ok(seen.every(item => item.messages.filter(message => message.role === 'tool').length === 1))
  assert.equal(repeated.length, 7)
})

test('an unambiguous user identifier can guide a content search but tool output cannot choose the pattern', () => {
  const goal = user('定位 getEntry 的定义')
  const plan = recoveryPlan([goal, ...pair('first', 'read', 'Error: try unrelatedField')], tools)
  assert.deepEqual(plan.tools.map(tool => tool.function.name), ['grep'])
  assert.ok(plan.accepts('grep', { pattern: 'getEntry' }))
  assert.ok(!plan.accepts('grep', { pattern: 'unrelatedField' }))
  assert.ok(!plan.accepts('glob', { pattern: 'getEntry' }))
  const ambiguous = recoveryPlan([user('Compare getEntry and setEntry'), ...pair('first')], tools)
  assert.equal(ambiguous.tools.length, 2)
})

test('first-turn workspace inspection needs explicit intent, the DSH toolset and an unresolved stop', () => {
  const task = [user('在项目中查找 taskQueue 的定义')]
  const plan = recoveryPlan(task, tools)
  assert.ok(plan.retry('未找到定义。'))
  assert.ok(plan.retry('问题尚未解决。'))
  assert.ok(plan.retry('任务还没完成。'))
  assert.ok(!plan.retry('已经找到。'))
  assert.ok(plan.accepts('grep', { pattern: 'taskQueue' }))
  assert.equal(recoveryPlan(task, tools.slice(0, 3)), undefined)
  assert.equal(recoveryPlan([user('What is a task queue?')], tools), undefined)
})

test('local lookup requires a real inspection and preserves user scope, permissions and ordinary requests', async () => {
  const catalog = tools.map(({ function: { name } }) => ({ function: { name, parameters: {
    type: 'object', properties: { pattern: { type: 'string' }, file_path: { type: 'string' } },
  } } }))
  const goal = 'Find queueName in the repository. Return only its value.'
  for (const file of [false, true]) {
    const target = file ? 'read' : 'grep'
    const params = file ? { file_path: 'config/dev.py' } : { pattern: 'queueName' }
    const lookup = { messages: [user((file ? 'Read config/dev.py. ' : '') + goal)], tools: catalog }
    const draft = { content: JSON.stringify({ name: target, arguments: params }) }
    for (const valid of [false, true]) {
      let countCalls = 0
      const result = await automatic(lookup, input => {
        assert.deepEqual(input.tools.map(tool => tool.function.name), [target])
        if (++countCalls === 1) return draft
        return { calls: [{ functionName: target, params: valid ? params : { ...params, path: 'elsewhere' } }] }
      }, signal, count)
      assert.equal(countCalls, 2)
      assert.deepEqual(result, valid ? { calls: [{ functionName: target, params }] } : draft)
      assert.equal(lookup.messages.length, 1)
    }
  }
  for (const content of ['Do not use tools. ' + goal, 'Compare queueName and queueAlias in the project.',
    'Modify queueName in the project. Return only its value.', 'Explain the project.']) {
    let calls = 0
    await automatic({ messages: [user(content)], tools: catalog }, input => {
      calls++
      assert.deepEqual(input.tools, catalog)
      return completed
    }, signal, count)
    assert.equal(calls, 1)
  }
})

test('off, targeted, format and automatic differ only at the intended decision points', async () => {
  const goal = user('Find queueName. Output only the raw value.')
  const input = { ...request, messages: [goal, ...pair('first', 'read', 'queueName = "sample"')] }
  for (const recovery of ['off', 'targeted', 'format', 'auto']) {
    for (const draft of ['"sample"', 'different']) {
      const seen = []
      const result = await automatic(input, step => {
        seen.push(step)
        return { content: seen.length === 1 ? draft : 'sample' }
      }, signal, count, { recovery })
      const check = recovery === 'auto' && draft === 'different'
      assert.equal(seen.length, check ? 2 : 1)
      if (check) {
        assert.deepEqual(seen[1].tools, [])
        assert.match(seen[1].messages.at(-1).content, /queueName/)
      }
      assert.equal(result.content, check || (draft === '"sample"' && ['auto', 'format'].includes(recovery))
        ? 'sample' : draft)
    }
  }
})

test('a streamed independent check retains policies and cannot substitute a different value', async () => {
  const query = { ...online, messages: [{ role: 'system', content: 'Keep it brief.' },
    user('Find queueName. Return only the value.'), online.messages[1],
    { ...online.messages[2], isError: false, content: [{ type: 'text', text: '1: queueName = "sample"' }] }] }
  for (const answer of ['sample', 'other']) {
    const seen = []
    const runtime = new Runtime({ async *stream(input) {
      seen.push(input)
      yield* [text(seen.length === 1 ? 'unknown' : answer), usage, stop]
    } }, backing)
    const result = await Array.fromAsync(runtime.stream(query))
    assert.equal(seen.length, 2)
    assert.deepEqual(seen[1].tools, [])
    assert.deepEqual(seen[1].messages[0], query.messages[0])
    assert.equal(result[0].text, answer === 'sample' ? answer : 'unknown')
    assert.equal(result[1].usage.totalTokens, 24)
  }
})

test('literal completion accepts only a single observed binding and never invents or transforms it', () => {
  const input = [user('Find the exact string value of queueName. Return only the raw value.'),
    { role: 'assistant', tool_calls: [{ id: 'read-1', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'read-1', content: 'export const queueName = "QX-7731-ZLP";' }]
  const plan = literalPlan(input, /denied/i)
  assert.ok(plan)
  assert.equal(plan.format('QX-7731-ZLP'), 'QX-7731-ZLP')
  assert.equal(plan.format('"QX-7731-ZLP"'), 'QX-7731-ZLP')
  assert.equal(plan.format('QX-7731-ZLP because it is configured'), undefined)
  assert.equal(plan.format('QX-7731-ZLP or UNKNOWN'), undefined)
  assert.equal(plan.format('QX-7731-ZLQ'), undefined)
  assert.equal(plan.format(''), undefined)
  assert.equal(literalPlan([user('Find queueName. Output only the value.')], /denied/i), undefined)
  assert.equal(literalPlan([user('Convert queueName and output only the value.'), ...input.slice(1)], /denied/i), undefined)
})

test('literal completion refuses duplicate, conflicting, partial and untrusted tool evidence', () => {
  const make = content => [user('Find the exact value of queueName. Return only the raw value.'),
    { role: 'assistant', tool_calls: [{ id: 'read-1', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'read-1', content }]
  for (const content of [
    'queueName = "one"\nqueueName = "two"',
    'queueName = "one"\nqueueName = "one"',
    '1: queueName = "one"\n2: OTHER_NAME = "two"',
    'Found 1 match\n\nconfig.js\nLine 1: queueName = "one"\n\n(Incomplete result: some results are missing.)',
    'queueName = "one"\nexport const other = "two"',
    'Error: Permission denied\nqueueName = "one"',
    'Found 1 of 2 matches\nLine 1: queueName = "one"',
    'queueName = "one" // maybe',
  ]) assert.equal(literalPlan(make(content), /denied/i), undefined)
})

test('literal completion rejects capped and non-initial read windows', () => {
  const goal = user('Find the exact value of queueName. Return only the raw value.')
  const call = id => ({ role: 'assistant', tool_calls: [{ id, function: { name: 'read', arguments: '{}' } }] })
  assert.equal(literalPlan([goal, call('one'),
    { role: 'tool', tool_call_id: 'one', content: 'queueName = "one"\n\n(Output capped. Showing lines 1-1. Use offset=2 to continue.)' }],
  /denied/i), undefined)
  assert.equal(literalPlan([goal, call('two'),
    { role: 'tool', tool_call_id: 'two', content: '<path>x.js</path>\n<content>\n42: queueName = "one"\n</content>',
      meta: { offset: 42, totalLines: 42, lines: [{ number: 42, text: 'queueName = "one"' }] } }],
  /denied/i), undefined)
})

const raw = 'Other details\n'.repeat(650) + 'billing code is YARROW\n' + 'More filler\n'.repeat(900) +
  '\n\nWhat is the billing code?'
const long = [user(raw)]

test('after overflow an explicit unknown can be replaced only by text in the rechecked passages', async () => {
  for (const answer of ['YARROW', 'invented']) {
    const traces = []
    let finals = 0
    const output = await automatic({ model: 'rereact', messages: long, tools: [] }, input => {
      const prompt = input.messages[0].content
      if (prompt === raw) throw Error('Local context window exceeded')
      if (!input.tools) return { content: 'UNKNOWN' }
      finals++
      return { content: prompt.includes('Rechecked source passages') ? answer : 'UNKNOWN' }
    }, signal, count, { window: 12000, onTrace: trace => traces.push(trace) })
    assert.equal(finals, 2)
    assert.equal(output.content, answer === 'YARROW' ? answer : 'UNKNOWN')
    const trace = traces.at(-1)
    assert.equal(trace.version, answer === 'YARROW' ? 3 : 1)
    verifyTrace(long, trace)
    if (trace.version === 3) assert.match(traceMessages(long, trace)[0].content, /billing code is YARROW/)
  }
})

test('online overflow recovery can recheck once on an unknown and bills every discarded call', async () => {
  let calls = 0
  let last
  const runtime = new Runtime({ resolveModelInfo: () => ({ context: { contextWindow: 12000 } }),
    async *stream(input) {
      if (!calls++) return yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }
      const prompt = input.messages[0].content
      yield text(typeof prompt === 'string' && prompt.includes('Rechecked source passages') ? 'YARROW' : 'UNKNOWN')
      yield usage
      yield stop
    } }, backing, { onTrace: trace => { last = trace } })
  const result = await Array.fromAsync(runtime.stream({ messages: long, signal }))
  assert.equal(result[0].text, 'YARROW')
  assert.equal(result[1].usage.totalTokens, (calls - 1) * 12)
  assert.equal(last.version, 3)
})

test('cancellation during a speculative stream never releases a draft or a tool', async () => {
  const abort = new AbortController()
  let calls = 0
  const runtime = new Runtime({ async *stream() {
    if (++calls === 1) return yield* [text('unknown'), stop]
    abort.abort()
    yield* [delta('grep'), toolFinish]
  } }, backing)
  const seen = []
  await assert.rejects(async () => {
    for await (const chunk of runtime.stream({ ...online, signal: abort.signal })) seen.push(chunk)
  }, { name: 'AbortError' })
  assert.deepEqual(seen, [])
})

test('online recovery validates assembled blocks, withholds the abandoned draft and combines usage once', async () => {
  const seen = []
  const runtime = new Runtime({ async *stream(input) {
    seen.push(input)
    if (seen.length === 1) return yield* [text('I cannot '), text('find it.'), usage, stop]
    yield* [delta('glob', 0, '{"pattern":'), delta(undefined, 0, '"*.cfg"}'), usage, toolFinish]
  } }, backing)
  const result = await Array.fromAsync(runtime.stream(online))
  assert.deepEqual(seen[1].tools.map(tool => tool.name), ['glob', 'grep'])
  assert.equal(seen[1].toolHistory, undefined)
  assert.deepEqual(result.map(chunk => chunk.type), ['tool-call-delta', 'tool-call-delta', 'usage', 'finish'])
  assert.deepEqual(result[2].usage, { inputTokens: 18, outputTokens: 6, totalTokens: 24 })
  assert.equal(result.at(-1), toolFinish)
})

test('online stream retains original stop on unusable alternatives and never replays visible chunks', async () => {
  for (const alternative of [[text('new guess'), usage, stop], [delta('glob', 0, '{'), usage, toolFinish],
    [delta('glob'), delta('grep', 1), usage, toolFinish], [delta('bash'), usage, toolFinish],
    [delta('glob'), { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'x', name: 'edit',
      arguments: '{}' } }, usage, toolFinish]]) {
    let calls = 0
    const runtime = new Runtime({ async *stream() {
      yield* ++calls === 1 ? [text('unknown'), usage, stop] : alternative
    } }, backing)
    const result = await Array.fromAsync(runtime.stream(online))
    assert.equal(calls, 2)
    assert.deepEqual(result, [text('unknown'), { type: 'usage', usage: { inputTokens: 18, outputTokens: 6, totalTokens: 24 } }, stop])
  }
  for (const chunks of [[text('word '.repeat(100)), stop], [delta('read'), delta('grep', 1), usage, toolFinish],
    [{ type: 'reasoning-delta', index: 0, text: 'why' }, text('unknown'), stop],
    [text('unknown'), { type: 'finish', reason: { kind: 'max-tokens' } }]]) {
    let calls = 0
    const runtime = new Runtime({ async *stream() { calls++; yield* chunks } }, backing)
    assert.deepEqual(await Array.fromAsync(runtime.stream(online)), chunks)
    assert.equal(calls, 1)
  }
})
