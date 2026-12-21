import { test } from 'node:test'
import assert from 'node:assert/strict'
import { currentTask, project } from '../scaling.mjs'
import { automatic } from '../local.mjs'
import { Runtime } from '../runtime.mjs'
import { agentModels } from '../models.mjs'
import { agentProfile } from '../run.mjs'

const signal = new AbortController().signal
const user = content => ({ role: 'user', content })
const count = text => text.length
const request = messages => ({ messages, model: 'rereact', tools: [] })
const pair = (id, content) => [
  { role: 'assistant', tool_calls: [{ id, function: { name: 'read', arguments: '{"file_path":"file.txt"}' } }] },
  { role: 'tool', tool_call_id: id, content },
]
const short = [user('Which file?'), ...pair('one', 'red')]
const source = 'first\n' + 'x'.repeat(11000) + '\nneedle=cerulean\n' + 'y'.repeat(16000) + '\nlast'

test('direct inference keeps small conversations and forwards tool calls unchanged', async () => {
  const result = { calls: [{ functionName: 'check', params: {} }] }
  const output = await automatic(request(short), async item => {
    assert.equal(item.messages, short)
    return result
  }, signal, count)
  assert.equal(result, output)
  assert.equal(currentTask([user('Question'), { ...user('ignore'), source: { kind: 'runtime-context' } }]).goal, 'Question')
})

const question = 'What is the inventory identifier for the Belgian warehouse?'
const answer = 'Antwerp code QX-7731-ZLP'
const records = filler => Array.from({ length: 1400 }, (_, index) =>
  index === 721 ? answer : filler + ' ' + index).join('\n')

for (const [name, filler] of [
  ['no shared keywords', 'Riga units count'],
  ['keyword distractors', 'Belgian warehouse inventory identifier pending'],
]) {
  test('default projection preserves every tool record with ' + name, async () => {
    const text = records(filler)
    const messages = [user(question), ...pair('one', text)]
    let calls = 0
    const view = await project(messages, { select: async () => { calls++; return '[]' } })
    assert.ok(view.messages.at(-1).content.includes(answer))
    assert.equal(view.messages.at(-1).content, text)
    assert.equal(calls, 0)
  })
}

test('online and local inference pass long user and tool messages to the backend intact by default', async () => {
  const text = records('Belgian warehouse inventory identifier pending')
  const big = user([{ type: 'text', text: question }, { type: 'text', text }])
  const messages = [big, ...pair('one', text)]
  const runtime = new Runtime({ async *stream(input) {
    assert.ok(input.messages === messages)
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }, { provider: 'foo', model: 'bar' })
  assert.equal((await Array.fromAsync(runtime.stream({ messages, signal }))).length, 1)
  const result = await automatic(request(messages), async input => {
    assert.ok(input.messages === messages)
    return { content: 'done' }
  }, signal, count)
  assert.equal(result.content, 'done')
})

test('local directory hints keep paths after the first forty entries', async () => {
  const text = Array.from({ length: 50 }, (_, index) => 'item-' + index + '.txt').join('\n')
  const messages = [user('List files in this directory'), ...pair('one', text)]
  messages[1].tool_calls[0].function = { name: 'glob', arguments: '{"pattern":"/*"}' }
  const tools = ['glob', 'rereact_split'].map(name => ({ function: { name } }))
  await automatic({ ...request(messages), tools }, async input => {
    assert.equal(input.messages.find(message => message.role === 'tool').content, text)
    return { content: 'done' }
  }, signal, count)
})

test('opt-in evidence is partitioned, selected by local IDs and merged in order without accepting invented text', async () => {
  const prompts = []
  const trace = []
  const input = [user('old unrelated detail'), user('look for needle'), ...pair('one', source)]
  const view = await project(input, { signal, selectEvidence: true, select: async prompt => {
    prompts.push(prompt)
    return prompt.includes('needle=cerulean') ? '[99999, -3, 1, "fabricated"]' : 'invented text'
  }, trace: event => trace.push(event) })
  assert.ok(prompts.length >= 3)
  assert.ok(prompts.every(prompt => prompt.includes('look for needle') &&
    !/old unrelated detail|depth \d|budget|fabricated|invented text/.test(prompt)))
  assert.ok(prompts.some(prompt => !prompt.includes('needle=cerulean')))
  assert.equal(trace[0].groups, 3)
  assert.match(view.messages.at(-1).content, /first.*needle=cerulean.*last/s)
  assert.match(view.messages.at(-1).content, /excerpt gap/)
  assert.doesNotMatch(view.messages.at(-1).content, /fabricated|invented text/)
  assert.equal(view.messages.at(-1).tool_call_id, 'one')
  assert.equal(input.at(-1).content, source)
})

test('opt-in local selection keeps the instruction and suffix of an oversized user message', async () => {
  const calls = []
  const system = { role: 'system', content: 'Do not edit files.' }
  const big = user('Find needle.\n' + source + '\nOnly the value please.')
  const result = await automatic(request([system, big]), async input => {
    calls.push(input)
    const prompt = input.messages.at(-1).content
    if (prompt.startsWith('Select evidence')) return { content: '[1]' }
    assert.match(prompt, /^Find needle.*needle=cerulean.*Only the value please.$/s)
    return { content: 'cerulean' }
  }, signal, count, { selectEvidence: true })
  assert.ok(calls.length >= 4)
  assert.ok(calls.every(item => item.messages[0] === system))
  assert.ok(calls.slice(0, -1).every(item => !item.tools))
  assert.equal(result.content, 'cerulean')
})

test('cancellation never discloses another partition or starts a final answer', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(project([user('Find needle'), ...pair('one', source)], {
    signal: controller.signal, selectEvidence: true, select: async () => { calls++; controller.abort(); return '[2]' },
  }), { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('two online branches overlap, stay isolated and account for all selection calls', async () => {
  let active = 0
  let peak = 0
  let selected = 0
  const runtime = new Runtime({ async *stream(input) {
    if (!input.tools) {
      selected++
      active++
      peak = Math.max(peak, active)
      await new Promise(resolve => setImmediate(resolve))
      active--
      assert.equal(input.system, 'Keep changes read-only')
      assert.ok(!JSON.stringify(input.messages).includes('old unrelated turn'))
      yield { type: 'text-delta', index: 0, text: '[1]' }
    } else assert.match(input.messages.at(-1).content[0].text, /needle=cerulean/)
    yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }, { provider: 'foo', model: 'bar' }, { selectEvidence: true })
  const messages = [user('old unrelated turn'), user([{ type: 'text', text: 'Find needle.\n' + source }])]
  const output = await Array.fromAsync(runtime.stream({ system: 'Keep changes read-only', messages, tools: [], signal }))
  assert.equal(peak, 2)
  assert.equal(output[0].usage.inputTokens, (selected + 1) * 7)
  assert.equal(output[0].usage.outputTokens, selected + 1)
})

test('identical consecutive tool results stop a stalled request, with no cross-turn or different-result matches', async () => {
  const repeated = [...short, ...pair('two', 'red'), ...pair('three', 'red')]
  const view = await project(repeated, { signal })
  assert.equal(view.stalled, true)
  assert.deepEqual(view.messages, [short[0], ...pair('three', 'red')])
  assert.equal(repeated.length, 7)
  for (const messages of [[...repeated, user('Please check again')], [...repeated, ...pair('four', 'blue')]]) {
    assert.equal((await project(messages, { signal })).messages, messages)
  }
})

test('alternating timeouts and denials preserve the last observation and unrelated failures', async () => {
  const other = pair('other', 'Error: timeout')
  other[0].tool_calls[0].function.arguments = '{"file_path":"other.txt"}'
  const reminder = { ...user('Repeat tool reminder'), source: { kind: 'repeat-tool-reminder' } }
  const messages = [user('Inspect'), ...pair('one', 'Error: timeout'), ...other,
    ...pair('two', 'Error: rejected'), reminder, ...pair('three', 'Error: timeout again')]
  const view = await project(messages, { signal })
  assert.equal(view.stalled, true)
  assert.deepEqual(view.messages, [messages[0], ...other, reminder, ...messages.slice(-2)])
  const interrupted = [...messages.slice(0, -2), user('Resume now'), ...messages.slice(-2)]
  assert.equal((await project(interrupted, { signal })).messages, interrupted)
  const progress = [...messages.slice(0, -2), ...pair('ok', 'success'), ...messages.slice(-2)]
  assert.equal((await project(progress, { signal })).messages, progress)
  const resolved = [...messages, ...pair('retry', 'success')]
  assert.equal((await project(resolved, { signal })).messages, resolved)
})

test('continuation respects a shared output budget, refuses duplicate output and never executes tools', async () => {
  const input = { ...request([user('Explain')]), max_tokens: 800 }
  const first = { truncated: true, content: 'a'.repeat(768) }
  const answer = await automatic(input, async step => {
    if (step.messages.length === 1) return first
    assert.equal(step.max_tokens, 32)
    assert.equal(step.tools, undefined)
    return { content: 'done' }
  }, signal, count)
  assert.equal(answer.content, first.content + 'done')
  assert.equal((await automatic(input, async () => first, signal, count)).truncated, true)
})

test('the virtual adapter keeps provider capabilities and streams the actual backend unchanged', async () => {
  const model = { provider: 'vendor', model: 'physical' }
  const info = { provider: 'vendor', id: 'physical', inputModalities: ['text', 'image'],
    context: { contextWindow: 32768 }, reasoning: { efforts: [{ id: 'on' }] } }
  const runtime = new Runtime({ resolveModelInfo: () => info, async *stream(input) {
    assert.equal(input.model, model.model)
    assert.equal(input.provider, model.provider)
    assert.equal(input.messages, short)
    assert.equal(input.signal, signal)
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }, model)
  const [entry] = await runtime.listModels()
  assert.equal(entry.id, 'rereact')
  assert.deepEqual(entry.context, info.context)
  assert.deepEqual(entry.inputModalities, info.inputModalities)
  assert.deepEqual(entry.reasoning, info.reasoning)
  assert.equal((await Array.fromAsync(runtime.stream({ messages: short, signal })))[0].reason.kind, 'stop')
  assert.throws(() => new Runtime({}, { provider: 'rereact', model: 'rereact' }), /Invalid backing/)
})

test('a single alias and isolated native profile can use exactly the same local model', () => {
  const local = { gguf: 'test.gguf', localId: 'test', web: true }
  const env = { REREACT_BASE_URL: 'http://127.0.0.1:3456/v1', REREACT_API_KEY: 'private' }
  const auto = agentModels(local, env)
  const baseline = agentModels({ ...local, strategy: 'native' }, env)
  assert.equal(auto.selection.model, 'rereact')
  assert.deepEqual(auto.backing, baseline.selection)
  const profile = agentProfile({ ...local, strategy: 'native' }, env)
  assert.doesNotMatch(JSON.stringify(profile), /rereact-(agent|runtime|panel)|private/)
  assert.deepEqual(baseline.providers['rereact-gateway'].models.map(entry => entry.id), ['test'])
  assert.throws(() => agentModels({ strategy: 'native', model: 'rereact' }, env), /automatic/)
})
