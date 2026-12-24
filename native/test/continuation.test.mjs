import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Continuations, evidenceTools, learnPolicy } from '../continuation.mjs'
import { generalStep } from '../general.mjs'

const tools = ['read', 'edit'].map(name => ({ function: { name,
  parameters: { properties: { path: {}, edits: {} } } } }))
const input = { messages: [{ role: 'user', content: 'Find the required amount.' }], tools }
const read = { calls: [{ functionName: 'read', params: { path: 'notes' } }] }
const resume = (id, content, path = 'notes') => [...input.messages,
  { role: 'assistant', tool_calls: [{ id, function: { name: 'read', arguments: JSON.stringify({ path }) } }] },
  { role: 'tool', tool_call_id: id, content }]
const text = content => ({ content })
test('ranking examples without a recovery trigger cannot allocate a recovery budget', () => {
  const pairs = Array.from({ length: 8 }, (_, index) => ({
    id: String(index).padStart(64, '0'), split: 'development', rankOnly: true,
    direct: { passed: true, tokens: 5, features: ['action:read'] },
    recursive: { passed: false, tokens: 20, features: ['action:grep'] },
  }))
  assert.deepEqual(learnPolicy(pairs), { ranks: { 'action:read': 0.9, 'action:grep': 0.1 } })
  assert.throws(() => learnPolicy([{ ...pairs[0], reason: 'failed' }]))
  assert.throws(() => learnPolicy([{ ...pairs[0], oracle: true }]))
})
const run = (request, answers, options, record, check) => generalStep(request, async step => {
  assert.ok(answers.length)
  if (step.messages.length > request.messages.length) assert.ok(!step.tools.some(item => item.function.name === 'delete'))
  return answers.shift()
}, new AbortController().signal, record, check, options)

test('a branch returns one real host action then rejoins only its paired observation', async () => {
  const continuations = new Continuations()
  const options = { continuations }
  const result = await run(input, [text('Unknown'), read], options)
  assert.deepEqual(result.calls, read.calls)
  continuations.save('one', result.continuation)
  assert.equal(continuations.take(resume('one', 'OK', 'elsewhere')), undefined)
  continuations.save('two', result.continuation)
  assert.equal(continuations.take([{ role: 'system', content: 'other' }, ...resume('two', 'OK')]), undefined)
  continuations.save('three', result.continuation)
  const messages = resume('three', 'cost 9')
  const events = []
  const answer = await run({ ...input, messages }, [text('cost'), text('9'), text('9')], options, event => events.push(event))
  assert.equal(answer.content, '9')
  assert.equal(events[0].resumed, true)
  assert.equal(events[0].nodes[0].children[0].evidence.length, 1)
  assert.doesNotMatch(JSON.stringify(events), /cost/)
  assert.equal(continuations.take(messages), undefined)
})

test('rejected edits are rechecked against host feedback before release', async () => {
  const messages = resume('one', 'cost: $2')
  messages[1].tool_calls[0].function.arguments = JSON.stringify({ path: 'notes', offset: 1, limit: 8 })
  messages[0] = { role: 'user', content: 'Change the amount.' }
  const edit = newText => ({ calls: [{ functionName: 'edit', params: {
    path: 'notes', edits: [{ oldText: '$2', newText }] } }] })
  const events = []
  const answers = [edit('$1'), text('NONE'), text('the amount'), text('increase'), edit('$3')]
  const result = await run({ ...input, messages }, answers, { continuations: new Continuations() },
    event => events.push(event), candidate => ({ status: candidate.candidate === 'cost: $3' ? 'pass' : 'fail' }))
  assert.deepEqual(result, edit('$3'))
  assert.deepEqual(events.map(event => event.kind), ['edit-review', 'reasoning', 'edit-review'])
})

test('no recursion, denied observations, forced choices and simple responses preserve direct output', async () => {
  const options = { continuations: new Continuations() }
  const direct = text('Unknown')
  assert.equal(await run(input, [direct], { ...options, recursion: false }), direct)
  assert.equal(await run({ ...input, tool_choice: 'none' }, [direct], options), direct)
  assert.equal(await run(input, [text('12')], options).then(answer => answer.content), '12')
  const events = []
  const denied = { ...input, messages: resume('x', 'Permission denied') }
  const replies = [direct]
  assert.equal(await run(denied, replies, options, event => events.push(event)), direct)
  assert.equal(events.length, 0)
})

test('a truncated response after inspection can seek evidence without dispatching a write', async () => {
  const options = { continuations: new Continuations() }
  const request = { ...input, messages: resume('one', 'partial') }
  const partial = { content: 'draft', truncated: true }
  const blocked = { calls: [{ functionName: 'edit', params: {} }] }
  assert.equal(await run(request, [partial, blocked, text('other'), blocked], options), partial)
  const result = await run(request, [partial, read, text('other'), read], options)
  assert.equal(result, partial)
  const other = { calls: [{ functionName: 'read', params: { path: 'elsewhere' } }] }
  assert.deepEqual((await run(request, [partial, other], options)).calls, other.calls)
})

test('a recovery probe preserves room to merge and stops spending when a second probe would crowd it out', async () => {
  let remaining = 2000
  const options = { continuations: new Continuations(), remainingTokens: () => remaining, count: () => 100 }
  const events = []
  let calls = 0
  const result = await generalStep(input, async () => {
    calls++
    if (calls === 1) return text('Unknown')
    if (calls === 2) {
      remaining = 1000
      return text('one distinct finding')
    }
    return text('merged')
  }, new AbortController().signal, event => events.push(event), undefined, options)
  assert.equal(result.content, 'merged')
  assert.equal(calls, 3)
  assert.ok(events.some(event => event.reason === 'insufficient-budget'))
  remaining = 0
  const fallback = text('Unknown')
  assert.equal(await run(input, [fallback], options), fallback)
})

test('inference budgets are learned from outcomes while permission denials remain terminal', async () => {
  const options = { continuations: new Continuations(), policy: { unresolved: 2 } }
  const replies = [text('Unknown'), text('left'), text('right'), text('Unknown'), text('resolved')]
  assert.equal((await run(input, replies, options)).content, 'resolved')
  const disabled = { ...options, policy: { unresolved: 0 } }
  assert.equal((await run(input, [text('Unknown')], disabled)).content, 'Unknown')
})

test('offline learning requires balanced support and never receives raw evidence', () => {
  const samples = Array.from({ length: 16 }, (_, index) => ({
    reason: 'unresolved', recursive: index < 8, passed: index >= 8 }))
  assert.deepEqual(learnPolicy(samples.slice(1)), {})
  assert.deepEqual(learnPolicy(samples), { unresolved: 0 })
  assert.throws(() => learnPolicy([{ reason: 'unknown' }]))
})

test('paired feedback learns compute waste without accepting duplicates or evaluation rows', () => {
  const samples = Array.from({ length: 8 }, (_, index) => ({
    id: String(index).padStart(64, '0'), split: 'development', reason: 'truncated',
    direct: { passed: index % 2 === 0, tokens: 100 }, recursive: { passed: index % 2 === 0, tokens: 200 },
  }))
  assert.deepEqual(learnPolicy(samples), { truncated: 0 })
  assert.deepEqual(learnPolicy(samples.slice(1)), {})
  assert.throws(() => learnPolicy([...samples, samples[0]]))
  assert.throws(() => learnPolicy([{ ...samples[0], split: 'test' }]))
  for (const sample of samples) sample.recursive.passed = true
  assert.deepEqual(learnPolicy(samples), { truncated: 2 })
})

test('a learned zero budget on a failed text observation takes the actual direct path', async () => {
  const request = { messages: resume('read1', 'Error: unavailable'), tools: [] }
  let calls = 0
  const response = await generalStep(request, async received => {
    calls++
    assert.equal(received, request)
    return text('Unknown')
  }, new AbortController().signal, undefined, undefined,
  { policy: { failed: 0 }, continuations: new Continuations() })
  assert.equal(calls, 1)
  assert.equal(response.content, 'Unknown')
})

test('text-only uncertainty can recover after a direct response without inventing host actions', async () => {
  const request = { messages: input.messages }
  const replies = [text('Unknown'), text('given'), text('verified'), text('resolved')]
  const answer = await run(request, replies, { continuations: new Continuations() })
  assert.equal(answer.content, 'resolved')
  assert.equal(replies.length, 0)
})

test('only explicit boolean read-only annotations override tool defaults', () => {
  const named = (name, hint) => ({ function: { name }, annotations: { readOnlyHint: hint } })
  const inspect = named('inspect', true)
  assert.deepEqual(evidenceTools([named('read', false), named('edit', 'false'), inspect]), [inspect])
})

test('no new finding skips the merge and preserves uncertainty', async () => {
  const replies = [text('Unknown'), text('Unknown'), text('NEED_CONTEXT')]
  const events = []
  const result = await run(input, replies, { continuations: new Continuations() }, event => events.push(event))
  assert.equal(result.content, 'Unknown')
  assert.deepEqual(events, [{ kind: 'recovery-stop', reason: 'no-new-findings' }])
})

test('a nested observation resumes its own branch and preserves finished siblings and parent merges', async () => {
  const options = { continuations: new Continuations() }
  const split = (first, second) => ({ calls: [{ functionName: 'rereact_consider', params: { first, second } }] })
  const request = { ...input, messages: [{ role: 'user', content: 'Decompose the allocation.' }] }
  const first = await run(request, [text('draft'), split('west', 'east'), text('W'),
    split('left', 'right'), text('L'), read], options)
  options.continuations.save('nested', first.continuation)
  const messages = [...request.messages, ...resume('nested', 'observed').slice(1)]
  const events = [], prompts = []
  const replies = [text('R'), text('E'), text('whole')]
  const result = await generalStep({ ...request, messages }, async step => {
    prompts.push(step.messages.at(-1).content)
    return replies.shift()
  }, new AbortController().signal, event => events.push(event), undefined, options)
  assert.equal(result.content, 'whole')
  assert.match(prompts[0], /right/)
  assert.match(prompts[1], /"answer":"L".*"answer":"R"/)
  assert.match(prompts[2], /"answer":"W".*"answer":"E"/)
  assert.equal(events[0].nodes[0].goal, events[0].nodes[1].children[1].question)
  assert.doesNotMatch(JSON.stringify(events), /observed|right|whole/)
})

test('a second recovery branch does not recompute its completed sibling after a handoff', async () => {
  const options = { continuations: new Continuations() }
  const first = await run(input, [text('Unknown'), text('prior finding'), read], options)
  options.continuations.save('rejoin', first.continuation)
  const messages = resume('rejoin', 'data')
  const replies = [text('new finding'), text('resolved')]
  const result = await generalStep({ messages, tools }, async request => {
    if (replies.length === 1) assert.match(request.messages.at(-1).content, /prior finding.*new finding/)
    return replies.shift()
  }, new AbortController().signal, undefined, undefined, options)
  assert.equal(result.content, 'resolved')
})

test('empty or invalid alternatives still allow a verified ordinary revision', async () => {
  const messages = resume('read1', 'fee: $2')
  messages[0] = { role: 'user', content: 'Fix the invoice.' }
  messages[1].tool_calls[0].function.arguments = JSON.stringify({ path: 'notes', offset: 1, limit: 8 })
  const edit = newText => ({ calls: [{ functionName: 'edit', params: {
    path: 'notes', edits: [{ oldText: '$2', newText }] } }] })
  const revision = newText => text(JSON.stringify({ oldText: '$2', newText }))
  for (const malformed of ['[]', 'not JSON', '["$1", "$3"]']) {
    const replies = [edit('$1'), revision('$3'), text(malformed), revision('$4')]
    const checked = []
    const answer = await run({ messages, tools }, replies, { continuations: new Continuations() }, undefined,
      ({ candidate }) => {
        checked.push(candidate)
        return { status: candidate === 'fee: $4' ? 'pass' : 'fail' }
      })
    assert.deepEqual(answer, edit('$4'))
    assert.deepEqual(checked, ['fee: $1', 'fee: $3', 'fee: $4'])
  }
})

test('independent verification ignores duplicate final files even with different edit spans', async () => {
  const messages = resume('read1', 'fee: $2')
  messages[0] = { role: 'user', content: 'Fix the invoice.' }
  messages[1].tool_calls[0].function.arguments = JSON.stringify({ path: 'notes', offset: 1, limit: 8 })
  const edit = (oldText, newText) => ({ calls: [{ functionName: 'edit', params: {
    path: 'notes', edits: [{ oldText, newText }] } }] })
  const replies = [edit('$2', '$1'), text('NONE'), text('left'), text('right'), edit('2', '1')]
  const checked = []
  const result = await run({ messages, tools }, replies, { continuations: new Continuations() }, undefined,
    ({ candidate }) => { checked.push(candidate); return { status: 'fail' } })
  assert.deepEqual(checked, ['fee: $1'])
  assert.ok(!result.calls)
})

test('alternative replacements retain their anchor and require an independent pass', async () => {
  const messages = resume('read1', 'cost: $2')
  messages[0] = { role: 'user', content: 'Fix the invoice.' }
  messages[1].tool_calls[0].function.arguments = JSON.stringify({ path: 'notes', offset: 1, limit: 8 })
  const edit = newText => ({ calls: [{ functionName: 'edit', params: {
    path: 'notes', edits: [{ oldText: '$2', newText }] } }] })
  for (const status of ['pass', 'unknown']) {
    const replies = [edit('$1'), text('{"oldText":"$2","newText":"$3"}'), text('["$1","$3","$4","$5"]')]
    const checked = []
    const result = await run({ messages, tools }, replies, { continuations: new Continuations() }, undefined,
      ({ candidate }) => {
        checked.push(candidate)
        return { status: candidate === 'cost: $4' ? status : 'fail', feedback: 'wrong amount' }
      })
    assert.deepEqual(checked, ['cost: $1', 'cost: $3', 'cost: $4'])
    if (status === 'pass') assert.deepEqual(result, edit('$4'))
    else assert.ok(!result.calls)
  }
})

test('execution feedback informs both branches and the merge without appearing in trace events', async () => {
  const messages = resume('read1', 'cost: $2')
  messages[0] = { role: 'user', content: 'Fix the amount.' }
  messages[1].tool_calls[0].function.arguments = JSON.stringify({ path: 'notes', offset: 1, limit: 8 })
  const edit = newText => ({ calls: [{ functionName: 'edit', params: {
    path: 'notes', edits: [{ oldText: '$2', newText }] } }] })
  const replies = [edit('$1'), text('NONE'), text('a'), text('b'), edit('$3')]
  const feedback = 'fixture-counterexample'
  const events = []
  const answer = await generalStep({ messages, tools }, async request => {
    if (replies.length <= 3) assert.match(request.messages.at(-1).content, /fixture-counterexample/)
    return replies.shift()
  }, new AbortController().signal, event => events.push(event),
  ({ candidate }) => candidate === 'cost: $3' ? { status: 'pass' } : { status: 'fail', feedback },
  { continuations: new Continuations() })
  assert.deepEqual(answer, edit('$3'))
  assert.doesNotMatch(JSON.stringify(events), /fixture-counterexample/)
})
