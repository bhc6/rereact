import { test } from 'node:test'
import assert from 'node:assert/strict'
import { automatic } from '../local.mjs'

const messages = [{ role: 'system', content: 'Policy.' }, { role: 'user', content: 'Inspect and edit under pkg/.' }]
const tools = ['lookup_tide', 'reserve_cell'].map(name => ({ function: { name } }))
const request = { messages, tools }
const split = (first, second) => ({ calls: [{ functionName: 'rereact_consider', params: { first, second } }] })
const run = (input, infer, options, signal = new AbortController().signal) =>
  automatic(input, infer, signal, text => text.length, { zeroDomain: true, ...options })

test('arbitrary host batch is preserved, no domain keyword routing or tool execution', async () => {
  const batch = { calls: tools.map(tool => ({ functionName: tool.function.name, params: {} })) }
  const result = await run(request, async input => {
    assert.equal(input.messages, messages)
    assert.equal(input.tools, tools)
    return batch
  })
  assert.equal(result, batch)
})

test('general text generation resumes inside the original allowance without tools or partial actions', async () => {
  const input = { messages, max_completion_tokens: 800, seed: 4, temperature: 0.5, top_p: 0.8 }
  const first = { content: 'a'.repeat(768), truncated: true }
  const complete = await run(input, async step => {
    if (step.messages === messages) return first
    assert.equal(step.tools, undefined)
    for (const field of ['seed', 'temperature', 'top_p']) assert.equal(step[field], input[field])
    assert.equal(step.max_tokens, 32)
    assert.deepEqual(step.messages.slice(0, 2), messages)
    return { content: 'done' }
  })
  assert.equal(complete.content, first.content + 'done')
  for (const options of [{ policy: { truncated: 0 } }, { remainingTokens: () => 2 }, { recursion: false }]) {
    assert.equal(await run(input, async step => {
      assert.equal(step.messages, messages)
      return first
    }, options), first)
  }
  const repeated = await run(input, async step => step.messages === messages ? first : { content: 'aaaa' })
  assert.equal(repeated, first)
  const action = { calls: [{ functionName: 'read' }], content: 'partial' }
  assert.equal(await run(input, async step => step.messages === messages ? first : action), first)
})

test('nested analysis keeps policies, hides host tools from children, merges in order', async () => {
  const replies = [{ content: 'draft' }, split('a', 'b'), split('c', 'd'), { content: 'C' }, { content: 'D' },
    { content: 'A' }, { content: 'B' }, { content: 'answer' }]
  let trace
  const result = await run(request, async input => {
    assert.equal(input.messages[0], messages[0])
    if (replies.length < 7 && replies.length > 1)
      assert.ok(input.tools.every(tool => tool.function.name === 'rereact_consider'))
    if (replies.length === 1) {
      assert.equal(input.tools, tools)
      assert.match(input.messages.at(-1).content, /"answer":"A".*"answer":"B"/)
    }
    return replies.shift()
  }, { onReasoning: value => { trace = value } })
  assert.equal(result.content, 'answer')
  assert.equal(trace.nodes.length, 2)
  assert.equal(trace.nodes[0].goal, trace.nodes[1].children[0].question)
  assert.equal(messages.length, 2)
})

test('duplicate questions and mixed private calls never reach the host', async () => {
  for (const result of [split('x', 'x'), { calls: [...split('x', 'y').calls, { functionName: 'reserve_cell' }] }]) {
    const calls = [{ content: 'clean' }, result]
    assert.equal((await run(request, async input => {
      if (calls.length === 2) assert.equal(input, request)
      return calls.shift()
    })).content, 'clean')
  }
})

test('forced choices, name collisions and cancellation respect the host', async () => {
  for (const input of [{ ...request, tool_choice: 'none' },
    { ...request, tools: [{ function: { name: 'rereact_consider' } }] }]) {
    await run(input, async received => { assert.equal(received, input); return { content: 'ok' } })
  }
  const controller = new AbortController()
  await assert.rejects(run(request, async () => { controller.abort(); return split('a', 'b') },
    {}, controller.signal), { name: 'AbortError' })
})

const observation = (id, key) => [
  { role: 'assistant', tool_calls: [{ id, function: { name: 'lookup_tide', arguments: JSON.stringify({ key }) } }] },
  { role: 'tool', tool_call_id: id, content: key + ' value' },
]

test('branches disclose complete pairs, share ambiguous records and can rehydrate the original view', async () => {
  const history = [...messages, ...observation('first', 'north'), ...observation('second', 'south'),
    ...observation('third', 'shared')]
  const replies = [{ content: 'draft' }, split('north tide', 'south tide'),
    { content: 'NEED_CONTEXT' }, { content: 'north' }, { content: 'south' }, { content: 'merged' }]
  const seen = []
  const result = await run({ ...request, messages: history }, async input => {
    const ids = input.messages.filter(message => message.role === 'tool').map(message => message.tool_call_id)
    assert.deepEqual(input.messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? []), ids)
    seen.push(ids)
    return replies.shift()
  })
  assert.equal(result.content, 'merged')
  assert.deepEqual(seen[2], ['first', 'third'])
  assert.deepEqual(seen[3], ['first', 'second', 'third'])
  assert.deepEqual(seen[4], ['second', 'third'])
  assert.deepEqual(seen[5], seen[0])
})

test('identical observations reopen the decision without modifying host history', async () => {
  const history = [...messages, ...observation('a', 'north'), ...observation('b', 'north')]
  const answer = await run({ ...request, messages: history }, async input => {
    assert.match(input.messages.at(-1).content, /identical actions/)
    return { content: 'blocked' }
  })
  assert.equal(answer.content, 'blocked')
  assert.equal(history.length, 6)
})

test('the very first tool observation is a complete valid turn', async () => {
  const history = [...messages, ...observation('only', 'north')]
  const result = await run({ ...request, messages: history }, async () => ({ content: 'north value' }))
  assert.equal(result.content, 'north value')
})

test('missing resources offer discovery once when requested, never after a denial', async () => {
  const tools = ['get_coupon', 'lookup_catalog', 'delete_record'].map(name => ({ function: { name } }))
  const history = observation('one', 'purple')
  history[0].tool_calls[0].function.name = 'get_coupon'
  for (const [output, expected] of [['Resource not found', [tools[1]]], ['Permission denied', tools]]) {
    history[1].content = output
    const input = { messages: [{ role: 'user', content: 'Find a missing coupon.' }, ...history], tools }
    await run(input, async step => {
      assert.deepEqual(step.tools, expected)
      return { calls: [{ functionName: 'lookup_catalog', params: {} }] }
    })
    assert.equal(input.tools.length, 3)
  }
})

test('format review cannot invent a value or strip a sign', async () => {
  for (const candidate of ['123', '4', '24']) {
    const replies = ['Final value -24.', candidate]
    const result = await run({ messages: [{ role: 'user', content: 'Return only the change.' }] },
      async () => ({ content: replies.shift() }))
    assert.equal(result.content, 'Final value -24.')
  }
})

test('the discovery tool gets the requested directory, never the guessed absent path', async () => {
  const history = observation('first', 'absent')
  history[1].content = 'Error: File not found'
  const tool = { function: { name: 'find_item', parameters: { properties: { path: { type: 'string' } } } } }
  await run({ messages: [{ role: 'user', content: 'Search under workspace/lib/.' }, ...history],
    tools: [tool] }, async input => {
    assert.deepEqual(input.tools[0].function.parameters.properties.path.enum, ['workspace/lib'])
    assert.deepEqual(input.tools[0].function.parameters.required, ['path'])
    return { calls: [{ functionName: 'find_item' }] }
  })
  assert.equal(tool.function.parameters.required, undefined)
})

test('format review of a paired scalar requires agreement with both the draft and the tool', async () => {
  const history = observation('source', 'north')
  history[1].content = 'X-82'
  const input = { tools, messages: [{ role: 'user', content: 'Return only its value.' }, ...history] }
  for (const [draft, extracted, expected] of [
    ['It is **X-82**.', 'X-82', 'X-82'],
    ['It is X-83.', 'X-83', 'It is X-83.'],
    ['It is X-83.', 'X-82', 'It is X-83.'],
  ]) {
    const replies = [draft, draft, extracted]
    const answer = await run(input, async step => {
      if (replies.length === 1) assert.equal(step.tool_choice, 'none')
      return { content: replies.shift() }
    })
    assert.equal(answer.content, expected)
  }
})

test('paired alternating failed actions release the host with no new tool requests', async () => {
  const history = ['a', 'b', 'a', 'b'].flatMap((value, index) => {
    const events = observation(String(index), value)
    events[1].content = 'Error: File not found'
    return events
  })
  const result = await run({ ...request, messages: [...messages, ...history] }, async input => {
    assert.equal(input.tool_choice, 'none')
    assert.deepEqual(input.tools, [])
    return { content: 'unresolved' }
  })
  assert.equal(result.content, 'unresolved')
})
