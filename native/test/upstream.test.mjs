import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { localServer } from '../local.mjs'
import { upstreamChat } from '../upstream.mjs'
import { verifyTrace } from '../recursive.mjs'

test('a byte-limited upstream reduces large observations and reports verified coverage', async context => {
  const sizes = []
  const api = createServer(async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const chunk of request) body += chunk
    sizes.push(Buffer.byteLength(body))
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'noted' } }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }))
  })
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
  context.after(() => api.close())
  const engine = upstreamChat({ REREACT_BASE_URL: 'http://127.0.0.1:' + api.address().port,
    REREACT_API_KEY: 'provider' }, 'configured', { window: 16000 })
  const messages = [{ role: 'user', content: 'Summarize the notes.' },
    { role: 'assistant', tool_calls: [{ id: 'one', type: 'function',
      function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'one', content: '资料 example '.repeat(2400) }]
  let result
  await engine.respond({ model: 'rereact', messages, rereact_trace: true },
    { writeHead() {}, end(data) { result = JSON.parse(data) } }, AbortSignal.timeout(5000), { external: true })
  await engine.close()
  assert.ok(sizes.length > 2 && sizes.every(size => size <= 16000))
  assert.equal(result.usage.total_tokens, sizes.length * 11)
  assert.ok(verifyTrace(messages, result.rereact_trace).leaves > 1)
})

test('the upstream is trusted configuration, never chosen by a client', () => {
  for (const url of ['http://remote.example/v1', 'https://user@example.org', 'https://example.org/?api_key=test'])
    assert.throws(() => upstreamChat({ REREACT_BASE_URL: url, REREACT_API_KEY: 'fixture' }, 'model'))
  assert.throws(() => upstreamChat({ REREACT_BASE_URL: 'https://example.org',
    REREACT_SERVE_KEY: 'same', REREACT_API_KEY: 'same' }, 'model'))
})

test('the upstream preserves the host tool pair, aggregates usage and projects only the alias', async context => {
  const calls = []
  const responses = ['Unknown', null, 'observed', 'cross check', 'confirmed']
  const api = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer provider')
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    calls.push(body)
    assert.equal(body.model, 'configured')
    assert.ok(!Object.hasOwn(body, 'rereact_trace'))
    const content = responses.shift()
    const message = { role: 'assistant', content }
    if (content === null) message.tool_calls = [{ type: 'function', id: 'private',
      function: { name: 'read', arguments: '{"path":"fixture"}' } }]
    res.end(JSON.stringify({ choices: [{ message, finish_reason: content === null ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }))
  })
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
  context.after(() => api.close())
  const engine = upstreamChat({ REREACT_BASE_URL: 'http://127.0.0.1:' + api.address().port,
    REREACT_API_KEY: 'provider' }, 'configured')
  const server = await localServer(engine, { key: 'client' })
  context.after(async () => { await server.close(); await engine.close() })
  const headers = { Authorization: 'Bearer client', 'Content-Type': 'application/json' }
  const url = server.env.REREACT_BASE_URL
  const listing = await (await fetch(url + '/models', { headers })).json()
  assert.deepEqual(listing.data.map(item => item.id), ['rereact'])
  const request = { model: 'rereact', messages: [{ role: 'user', content: 'Inspect the record' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }], rereact_trace: true }
  const ask = async () => (await fetch(url + '/chat/completions',
    { method: 'POST', headers, body: JSON.stringify(request) })).json()
  const first = await ask()
  assert.equal(first.usage.total_tokens, 6)
  const answer = first.choices[0].message
  assert.notEqual(answer.tool_calls[0].id, 'private')
  request.messages.push(answer, { role: 'tool', tool_call_id: answer.tool_calls[0].id, content: 'data' })
  const second = await ask()
  assert.equal(second.usage.total_tokens, 9)
  assert.equal(second.choices[0].message.content, 'confirmed')
  assert.equal(second.rereact_reasoning[0].resumed, true)
  assert.equal(calls.length, 5)
})
