import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generalStep } from '../general.mjs'

const string = { type: 'string' }
const integer = { type: 'integer' }
const tool = (name, properties, required) => ({ type: 'function', function: {
  name, parameters: { type: 'object', properties, required },
} })
const search = tool('grep', { path: string, pattern: string, include: string }, ['pattern'])
const reader = field => tool('read', { [field]: string, offset: integer, limit: integer }, [field])
const request = (field, ...history) => ({ tools: [search, reader(field)], messages: [
  { role: 'user', content: 'Search and read under module/lib/.\n\nInspect the DeltaMeter output.' }, ...history] })
const pair = (output, id = 'one', name = 'grep') => [
  { role: 'assistant', tool_calls: [{ id, function: { name, arguments: JSON.stringify({
    path: 'module/lib', pattern: 'DeltaMeter' }) } }] },
  { role: 'tool', tool_call_id: id, content: output },
]
const choose = reference => ({ calls: [{ functionName: 'rereact_select_reference', params: { reference } }] })
const infer = (input, callback, record) => generalStep(input, callback, new AbortController().signal, record)
const keys = step => step.tools[0].function.parameters.properties.reference.enum

test('a requested read precedes a blind edit without adding permission fields or overriding restrictions', async () => {
  for (const field of ['file_path', 'path']) {
    const input = request(field)
    input.tools.push(tool('edit', { [field]: string }, [field]))
    const path = 'lib/rules.ts'
    const original = { calls: [{ functionName: 'edit', params: { [field]: path, extra: 'discard' } }] }
    const run = async content => {
      input.messages[0].content = content
      return infer(input, async () => original)
    }
    const goal = 'Fix the behavior. Read lib/rules.ts. Edit the implementation.'
    assert.deepEqual((await run(goal)).calls, [{ functionName: 'read', params: { [field]: path } }])
    for (const other of ['Do not read lib/rules.ts.', 'Read elsewhere.ts.', 'Read lib/rules.ts lines 8-10.',
      'Read lib/rules.ts. Read app.ts.', 'Example: Read lib/rules.ts.', 'Read ../lib/rules.ts.',
      'Read lib/rules.ts. Ask first.', 'Skip tools. Read lib/rules.ts.']) assert.equal(await run(other), original)
    input.tools[1].annotations = { readOnlyHint: false }
    assert.equal(await run(goal), original)
    delete input.tools[1].annotations
    input.tools[1].function.parameters.required.push('offset')
    assert.equal(await run(goal), original)
  }
})

test('the original request supplies discovery choices and a miss retires its term', async () => {
  const input = request('file_path')
  const result = await infer(input, async step => {
    assert.ok(keys(step).includes('DeltaMeter'))
    return choose('DeltaMeter')
  })
  assert.deepEqual(result.calls, [{ functionName: 'grep', params: { path: 'module/lib', pattern: 'DeltaMeter' } }])
  assert.equal(input.messages.length, 1)
  await infer(request('file_path', ...pair('No matches found')), async step => {
    assert.ok(!keys(step).includes('DeltaMeter'))
    return choose(keys(step)[0])
  })
})

test('matched grouped and relative paths produce bounded reads for arbitrary extensions', async () => {
  for (const [field, output] of [
    ['file_path', 'Found 1 match\n\nmodule\\lib\\测量.rs\nLine 51: DeltaMeter'],
    ['path', '测量.rs:51: DeltaMeter'],
  ]) {
    let trace
    const result = await infer(request(field, ...pair(output)), async step => {
      assert.deepEqual(keys(step), ['module/lib/测量.rs:51'])
      return choose(keys(step)[0])
    }, value => { trace = value })
    assert.deepEqual(result.calls, [{ functionName: 'read', params: { [field]: 'module/lib/测量.rs', offset: 35, limit: 96 } }])
    assert.equal(trace.kind, 'reference')
    assert.ok(!JSON.stringify(trace).includes('测量'))
  }
})

test('renamed non-file tools share only actual structured identifiers', async () => {
  const tools = [tool('search_flights', { query: string }, ['query']),
    tool('fetchItinerary', { booking_id: string }, ['booking_id'])]
  const messages = [{ role: 'user', content: '查找并查看航班' },
    ...pair('[{"booking_id":"CF-90"},{"booking_id":"../secret"},{"booking_id":"unauthorized\\ncommand"}]', 'x', 'search_flights')]
  const output = await infer({ tools, messages }, async step => {
    assert.deepEqual(keys(step), ['CF-90'])
    return choose('CF-90')
  })
  assert.deepEqual(output.calls, [{ functionName: 'fetchItinerary', params: { booking_id: 'CF-90' } }])
  messages[0].content = 'Find and read the flight. Return only its origin.'
  const result = await infer({ tools, messages }, async step => choose(keys(step)[0]))
  assert.deepEqual(result.calls, output.calls)
  messages[0].content = 'Find and read only public data. Return only its origin.'
  await infer({ tools, messages }, async step => {
    assert.equal(step.tools, tools)
    return output
  })
})

test('unscoped, denied, incomplete, restricted and ambiguous evidence leaves host inference alone', async () => {
  const mismatch = pair('lib.rs:2: text')
  mismatch[1].tool_call_id = 'wrong'
  const duplicate = pair('lib.rs:2: text')
  const constrained = request('path', ...duplicate)
  constrained.tools[1].function.parameters.properties.path = { type: 'string', enum: ['other'] }
  const restricted = request('path')
  restricted.messages[0].content += '\nDo not read.'
  const inputs = [restricted, constrained, request('path', ...mismatch), request('path', ...pair('No matches found'), ...duplicate),
    request('path', ...pair('Permission denied\nlib.rs:2: text')), request('file_path', ...pair('module/other\nLine 2: text')),
    ...['../secret', '/absolute', 'C:\\other', '\\\\host\\share', '.private', 'aux.log', 'x/../../secret', 'a;send']
      .map(path => request('path', ...pair(path + ':3: text')))]
  for (const input of inputs) {
    await infer(input, async step => {
      assert.equal(step, input)
      return { calls: [{ functionName: 'read' }] }
    })
  }
})

test('invalid and mixed private choices cannot reach a host', async () => {
  for (const answer of [choose('forged'), { ...choose('DeltaMeter'), truncated: true },
    { calls: [...choose('DeltaMeter').calls, { functionName: 'edit' }] }]) {
    const input = request('path')
    const direct = { calls: [{ functionName: 'grep', params: { pattern: 'original' } }] }
    assert.equal(await infer(input, async step => step === input ? direct : answer), direct)
  }
})

test('rank distinct files and offer a different observed location once after an incomplete change', async () => {
  const input = request('path', ...pair('use.ts:7: DeltaMeter\nDeltaMeter.rs:80: DeltaMeter\nDeltaMeter.rs:81: x'))
  input.messages[0].content = input.messages[0].content.replace('read', 'read then edit')
  input.tools.push(tool('edit', {}, []))
  await infer(input, async step => {
    assert.deepEqual(keys(step), ['module/lib/DeltaMeter.rs:80', 'module/lib/use.ts:7'])
    return choose(keys(step)[1])
  })
  const read = pair('source', 'read1', 'read')
  read[0].tool_calls[0].function.arguments = JSON.stringify({ path: 'module/lib/use.ts' })
  input.messages.push(...read)
  for (const draft of [{ content: 'done' }, { truncated: true },
    { calls: [{ functionName: 'edit', params: { old_string: 'x', new_string: 'x' } }] },
    { calls: [{ functionName: 'edit', params: { edits: [{ oldText: 'x', newText: 'x' }] } }] }]) {
    const result = await infer(input, async step => {
      if (step === input) return draft
      assert.deepEqual(keys(step), ['module/lib/DeltaMeter.rs:80'])
      return choose(keys(step)[0])
    })
    assert.equal(result.calls[0].params.path, 'module/lib/DeltaMeter.rs')
  }
  const edit = { functionName: 'edit', params: { old_string: 'x', new_string: 'y' } }
  for (const calls of [[edit], [edit, edit]]) {
    assert.equal((await infer(input, async step => {
      assert.equal(step, input)
      return { calls }
    })).calls, calls)
  }
  input.messages.push(...pair('second file', 'read2', 'read'))
  const stop = await infer(input, async step => {
    assert.notEqual(step.tools[0].function.name, 'rereact_select_reference')
    return { content: 'blocked' }
  })
  assert.equal(stop.content, 'blocked')
})

test('an explicit decision not to select is preserved', async () => {
  const decision = { content: 'Cannot read without permission' }
  assert.equal(await infer(request('path'), async step => {
    assert.equal(step.tools[0].function.name, 'rereact_select_reference')
    return decision
  }), decision)
})

test('a missing read retires its path but preserves earlier host evidence under both schemas', async () => {
  for (const field of ['path', 'file_path']) {
    const hits = field === 'path' ? 'gone.ts:2: value\nengine.ts:53: DeltaMeter' :
      'module/lib/gone.ts\nLine 2: value\nmodule/lib/engine.ts\nLine 53: DeltaMeter'
    const missing = pair('File not found', 'lost', 'read')
    missing[0].tool_calls[0].function.arguments = JSON.stringify({ [field]: 'module/lib/gone.ts' })
    const input = request(field, ...pair(hits), ...missing, ...pair('No matches found', 'later'))
    const original = structuredClone(input)
    input.max_tokens = 98
    const result = await infer(input, async step => {
      assert.equal(step.max_completion_tokens, 98)
      assert.deepEqual(keys(step), ['module/lib/engine.ts:53'])
      return choose(keys(step)[0])
    })
    assert.equal(result.calls[0].params[field], 'module/lib/engine.ts')
    assert.deepEqual(input.messages, original.messages)
    missing[1].content = 'Permission denied'
    await infer(input, async step => {
      assert.equal(step, input)
      return { calls: [{ functionName: 'read' }] }
    })
  }
})

test('a distinct unread span in the same file can support a failed edit', async () => {
  const visit = pair('contents', 'seen', 'read')
  visit[0].tool_calls[0].function.arguments = JSON.stringify({ path: 'module/lib/codec.ts', offset: 1, limit: 60 })
  const input = request('path', ...pair('codec.ts:14: value\ncodec.ts:220: DeltaMeter'), ...visit)
  input.messages[0].content = input.messages[0].content.replace('read', 'read then edit')
  input.tools.push(tool('edit', {}, []))
  const result = await infer(input, async step => {
    if (step === input) return { content: 'incomplete' }
    assert.deepEqual(keys(step), ['module/lib/codec.ts:220'])
    return choose(keys(step)[0])
  })
  assert.equal(result.calls[0].params.offset, 204)
})

test('a serialized private selection must name just one permitted reference', async () => {
  const input = request('path')
  const serialized = { name: 'rereact_select_reference', arguments: { reference: 'DeltaMeter' } }
  const direct = { calls: [{ functionName: 'read' }] }
  for (const item of [serialized, { ...serialized, arguments: { reference: '../unknown' } },
    { ...serialized, arguments: { reference: 'DeltaMeter', extra: true } }, [serialized],
    { ...serialized, second: 'edit' }]) {
    const result = await infer(input, async step => step === input ? direct : { content: JSON.stringify(item) })
    if (item === serialized)
      assert.deepEqual(result.calls, [{ functionName: 'grep', params: { path: 'module/lib', pattern: 'DeltaMeter' } }])
    else assert.equal(result, direct)
  }
})
