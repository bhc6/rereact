import { test } from 'node:test'
import assert from 'node:assert/strict'
import { automatic, generateLocal, localServer } from '../local.mjs'
import { deepenTrace, recursiveView, reviewTrace, splitSource, traceMessages, verifyTrace } from '../recursive.mjs'
import { Runtime } from '../runtime.mjs'

const count = text => text.length
const source = 'prefix\r\n' + 'α🪢拼\n'.repeat(2300) + 'UNIQUE-ID 829405\n' + 'end\n'.repeat(3400)
const user = content => ({ role: 'user', content })
const system = { role: 'system', content: 'Stay read-only' }
const tool = { role: 'tool', content: source, tool_call_id: 'read-1' }
const messages = [system, user('older unrelated question'), user('Find UNIQUE-ID'), {
  role: 'assistant', tool_calls: [{ id: 'read-1', function: { name: 'read', arguments: '{}' } }],
}, tool]
const signal = new AbortController().signal
const options = { count, window: 12000, reserve: 1024, signal }
const note = prompt => prompt.includes('UNIQUE-ID 829405') ? 'See "UNIQUE-ID 829405"' : 'UNKNOWN'

test('local sampling honors the requested seed and temperature and defaults to greedy', async () => {
  const observed = []
  const chat = { async generateResponse(history, settings) {
    observed.push([settings.temperature, settings.seed, settings.maxTokens])
    return { response: 'ok', metadata: {} }
  } }
  const request = { messages: [user('q')], max_tokens: 128 }
  await generateLocal(chat, request, signal)
  await generateLocal(chat, { ...request, temperature: 0.1, seed: 42 }, signal)
  assert.deepEqual(observed, [[0, undefined, 128], [0.1, 42, 128]])
  const server = await localServer({ respond: assert.fail }, { key: 'test', port: 0 })
  try {
    for (const invalid of [{ temperature: -1 }, { temperature: '1' }, { seed: 0.1 }, { seed: 2 ** 32 }]) {
      const response = await fetch(server.env.REREACT_BASE_URL + '/chat/completions', {
        method: 'POST', headers: { authorization: 'Bearer test' },
        body: JSON.stringify({ ...request, model: 'rereact', ...invalid }),
      })
      assert.equal((await response.json()).error.message, 'Unsupported local request')
    }
  } finally {
    await server.close()
  }
})

test('splitSource partitions exact UTF-16 ranges including CRLF, emoji and unbroken lines', () => {
  for (const raw of [source, 'a'.repeat(19000), '🌍'.repeat(15000), 'a\r\n'.repeat(9000)]) {
    const spans = splitSource(raw, count, 3700)
    const parts = spans.map(({ start, end }) => raw.slice(start, end))
    assert.equal(parts.join(''), raw)
    assert.ok(parts.every(part => part.length <= 3700 && part.isWellFormed() && !part.endsWith('\r')))
  }
  assert.throws(() => splitSource('😀', count, 1), /context/)
  assert.throws(() => splitSource('too long'.repeat(1000), count, 50), /context/)
})

test('a complete binary trace verifies every leaf, merge and exact quote against the original tool result', async () => {
  const prompts = []
  const result = await recursiveView(messages, { ...options, reviewMode: 'off', infer: async prompt => {
    prompts.push(prompt)
    return note(prompt)
  } })
  const { trace } = result
  const { calls, leaves } = verifyTrace(messages, JSON.parse(JSON.stringify(trace)))
  assert.equal(calls, leaves * 2 - 1)
  assert.equal(prompts.length, calls)
  assert.ok(leaves > 2)
  assert.ok(prompts.every(prompt => !prompt.includes('older unrelated') && prompt.includes('Find UNIQUE-ID')))
  const materials = prompts.filter(prompt => prompt.includes('Report relevant facts')).map(prompt =>
    prompt.split('\nMaterial:\n')[1].split('\nTask for reference:')[0])
  assert.equal(materials.join(''), source)
  assert.equal(result.messages.at(-1).tool_call_id, 'read-1')
  assert.match(result.messages.at(-1).content, /UNIQUE-ID 829405/)
  assert.equal(messages.at(-1).content, source)
  const quote = trace.sources[0].root.quote
  assert.equal(source.slice(quote.start, quote.end), 'UNIQUE-ID 829405')
  assert.throws(() => verifyTrace([...messages.slice(0, -1), { ...tool, content: source + '.' }], trace))
  for (const corrupt of [
    item => item.root.children.pop(),
    item => item.root.children.reverse(),
    item => item.root.children[1].start++,
    item => { item.root.children[0].note = 'another note' },
    item => item.root.quote.end++,
    item => item.matches.pop(),
  ]) {
    const edited = structuredClone(trace)
    corrupt(edited.sources[0])
    assert.throws(() => verifyTrace(messages, edited), /Invalid source trace/)
  }
})

test('unmatched quotations stay unverified and no model note can add a source range', async () => {
  const result = await recursiveView(messages, { ...options, infer: async () => '"invented passage"' })
  assert.equal(result.trace.sources[0].root.quote, undefined)
  assert.doesNotMatch(result.messages.at(-1).content, /"exactQuote":/)
  assert.equal(result.trace.sources[0].matches.length, 1)
})

test('extra recursion splits only unquoted leaves, preserves source and replays the new merges', async () => {
  const base = await recursiveView(messages, { ...options, infer: note })
  const initial = verifyTrace(messages, base.trace)
  assert.equal(base.trace.version, 1)
  const result = await deepenTrace(messages, base.trace, { ...options, infer: note })
  assert.equal(verifyTrace(messages, result.trace).leaves, 2 * initial.leaves - 1)
  assert.deepEqual(traceMessages(messages, result.trace), result.messages)
  assert.deepEqual(verifyTrace(messages, base.trace), initial)
  const signal = AbortSignal.abort()
  await assert.rejects(deepenTrace(messages, base.trace, { ...options, signal, infer: assert.fail }), { name: 'AbortError' })
})

test('direct source rechecks use verbatim spans, no additional inference and reject changed offsets', async () => {
  const base = await recursiveView(messages, { ...options, infer: () => 'UNKNOWN' })
  const result = await reviewTrace(messages, base.trace, { ...options, reviewMode: 'sources', infer: assert.fail })
  assert.equal(result.trace.version, 3)
  const { selected } = result.trace.review.attempts[0]
  assert.ok(source.slice(selected.start, selected.end).includes('UNIQUE-ID 829405'))
  assert.match(result.messages.at(-1).content, /Rechecked source passages/)
  assert.equal(verifyTrace(messages, result.trace).reviews, 0)
  selected.end++
  assert.throws(() => verifyTrace(messages, result.trace))
})

test('a full review window retains charged calls in the trace without losing the original view', async () => {
  const batch = [user('find record'), ...messages.slice(-2, -1), { ...tool,
    content: Array.from({ length: 1400 }, (_, index) => 'record ' + index + '\n').join('') }]
  const base = await recursiveView(batch, { ...options, infer: () => 'UNKNOWN' })
  for (const cause of ['prompt', 'answer']) {
    let calls = 0
    const result = await reviewTrace(batch, base.trace, {
      ...options, reviewMode: 'more', infer: () => { calls++; return '1' },
      count: text => (cause === 'prompt' ? calls && text.startsWith('Locate evidence') :
        text.includes('Rechecked source passages')) ? 50000 : text.length,
    })
    assert.equal(verifyTrace(batch, result.trace).reviews, calls)
    assert.equal(calls, cause === 'prompt' ? 1 : 3)
    if (cause === 'prompt') assert.equal(result.trace.review.stopped, 'budget')
    else assert.deepEqual(result.messages, base.messages)
    assert.deepEqual(traceMessages(batch, result.trace), result.messages)
  }
})

test('local automatic only retries window overflow, gives children no tools and preserves host tools for the root', async () => {
  const request = { messages, model: 'rereact', tools: [{ function: { name: 'read' } }] }
  let calls = 0
  let trace
  const result = await automatic(request, async input => {
    if (++calls === 1) throw Error('Local context window exceeded')
    if (!input.tools) {
      assert.equal(input.messages[0], system)
      assert.equal(input.messages.length, 2)
      return { content: note(input.messages[1].content) }
    }
    assert.equal(input.tools, request.tools)
    assert.equal(input.messages.at(-1).tool_call_id, 'read-1')
    return { content: 'complete' }
  }, signal, count, { window: 12000, onTrace: value => { trace = value } })
  assert.equal(result.content, 'complete')
  assert.equal(calls, verifyTrace(messages, trace).calls + 2)
  let failures = 0
  await assert.rejects(automatic(request, async () => {
    failures++
    throw Error('Unpaired tool result')
  }, signal, count, { window: 12000 }), /Unpaired/)
  assert.equal(failures, 1)
})

test('an interrupted or incomplete branch cannot produce a final answer', async () => {
  const control = new AbortController()
  let calls = 0
  await assert.rejects(recursiveView(messages, { ...options, signal: control.signal, infer: async () => {
    calls++
    control.abort()
    return 'ok'
  } }), { name: 'AbortError' })
  assert.equal(calls, 1)
  await assert.rejects(recursiveView(messages, { ...options, infer: async () => ' ' }), /Incomplete/)
  await assert.rejects(recursiveView([user('too long'.repeat(30000))], { ...options, infer: assert.fail }), /context/)
})

const overflow = { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }
const finish = { type: 'finish', reason: { kind: 'stop' } }
const backing = { provider: 'example', model: 'small' }
const info = () => ({ context: { contextWindow: 24000 } })

test('online adapter handles a pre-output overflow once with two branches and total usage', async () => {
  let trace
  let peak = 0
  let active = 0
  let calls = 0
  const runtime = new Runtime({ resolveModelInfo: info, async *stream(input) {
    if (++calls === 1) return yield overflow
    if (!input.tools) {
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setImmediate(resolve))
      active--
      yield { type: 'text-delta', text: note(input.messages.at(-1).content[0].text) }
    } else {
      assert.equal(input.messages.at(-1).tool_call_id, 'read-1')
      yield { type: 'text-delta', text: 'answer' }
    }
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } }
    yield finish
  } }, backing, { onTrace: value => { trace = value } })
  const result = await Array.fromAsync(runtime.stream({ messages, signal, tools: [] }))
  assert.equal(peak, 2)
  assert.equal(verifyTrace(messages, trace).calls, calls - 2)
  assert.equal(result[0].text, 'answer')
  assert.equal(result[1].usage.inputTokens, 5 * (calls - 1))
  assert.equal(result[1].usage.outputTokens, calls - 1)
})

test('online streams never replay after output or intercept host compaction', async () => {
  let calls = 0
  const runtime = new Runtime({ resolveModelInfo: info, async *stream(input) {
    calls++
    if (!input.purpose) yield { type: 'text-delta', text: 'started' }
    yield overflow
  } }, backing)
  for (const purpose of ['compaction', undefined]) {
    const chunks = await Array.fromAsync(runtime.stream({ messages, signal, purpose }))
    assert.equal(chunks.at(-1), overflow)
  }
  assert.equal(calls, 2)
})
