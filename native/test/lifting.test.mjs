import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverPipeline, solvePipeline } from '../pipeline.mjs'

const task = {
  config: 'const span = 2',
  entry: { source: 'function send(data) { return compute([]) }', path: 'send.js', goal: 'Pass input through' },
  stage: { source: 'function compute(items) { return 0 }', path: 'compute.js', goal: 'Compute measures',
    constants: ['const span = 2'] },
  search: { mode: 'independent', rounds: 1, lifting: true },
}

const validationCases = [
  [[-5, 2, 7, 8], [2, 8]],
  [[3, 5, 9, -4], [5, 9]],
]
const challengeSearch = { ...task.search, challenge: true, deferEntry: true }

test('empirical component conflicts reopen search before host verification without disclosing probes', async () => {
  const verified = []
  const result = await request(validationCases, round => round ? 'Math.max(...items)' : 'Math.max(0, ...items)', {
    search: { ...challengeSearch, rounds: 2 },
    verifyEdits: changes => { verified.push(changes[1].candidate); return { status: 'pass' } },
  })
  assert.equal(verified.length, 1)
  assert.equal(result.verified, true)
  assert.doesNotMatch(verified[0], /Math.max\(0/)
  const reviews = result.trace.filter(event => event.challenge)
  assert.deepEqual(reviews.map(event => event.challenge.status), ['conflict', 'consistent'])
  assert.equal(reviews[0].verification, undefined)
  assert.equal(reviews[1].verification, 'pass')
  assert.equal(reviews[0].challenge.support, 4)
  assert(reviews[0].challenge.probes.some(probe => !probe.matches))
  assert.equal(reviews[0].challenge.evidence, reviews[1].challenge.evidence)
  assert.doesNotMatch(JSON.stringify(reviews), /-5,-5|Math.max/)
})

test('component challenges cannot approve changes or release a disputed pair when attempts run out', async () => {
  for (const expression of ['Math.max(0, ...items)', 'items[0] === items[1] ? undefined : Math.max(...items)']) {
    const conflict = await request(validationCases, () => expression, { search: challengeSearch, verifyEdits: assert.fail })
    assert.equal(conflict.reason, 'unresolved-challenge')
    assert.equal(conflict.verified, false)
    assert.equal(conflict.code, undefined)
    assert.equal(conflict.changes, undefined)
  }
  const unknown = await request(validationCases, () => 'Math.max(...items)', {
    search: challengeSearch, verifyEdits: () => ({ status: 'unknown' }),
  })
  assert.equal(unknown.reason, 'unverified')
  assert.equal(unknown.verified, false)
  const candidate = await request(validationCases, () => 'Math.max(...items)', { search: challengeSearch })
  assert.equal(candidate.verified, undefined)
  assert.equal(candidate.changes, undefined)
})

test('a sourced tie rule can correct a false challenge in either direction without authorizing edits', async () => {
  const examples = [[[2, 3, 5, 7], [3, 7]], [[4, 8, 1, 9], [8, 9]]]
  const goal = 'Take the larger value of each pair. For a tie return zero.'
  const taskOptions = { search: challengeSearch, stage: { ...task.stage, goal } }
  const correct = () => 'items[0] === items[1] ? 0 : Math.max(...items)'
  const check = async (question, signal) => {
    assert.equal(signal.aborted, false)
    assert.deepEqual(Object.keys(question).sort(), ['action', 'goal', 'inputs', 'path', 'property'])
    assert.equal(question.path, task.stage.path)
    assert.equal(question.goal, goal)
    assert.equal(question.action, 'partition')
    assert(question.inputs.every(([first, second]) => first === second))
    return { source: goal, values: question.inputs.map(() => 0) }
  }
  const blocked = await request(examples, correct, { ...taskOptions, verifyEdits: assert.fail })
  assert.equal(blocked.reason, 'unresolved-challenge')
  for (const status of ['pass', 'unknown', 'fail']) {
    const result = await request(examples, correct, { ...taskOptions, challengeExpectations: check,
      verifyEdits: () => ({ status }) })
    const event = result.trace.at(-1)
    assert.equal(event.challenge.status, 'conflict')
    assert.equal(event.challenge.host.status, 'consistent')
    assert.equal(event.verification, status)
    assert.equal(result.verified, status === 'pass')
    assert.equal(Boolean(result.changes), status === 'pass')
    assert(!JSON.stringify(event).includes(goal))
  }
  const wrong = await request(examples, () => 'Math.max(...items)', { ...taskOptions,
    challengeExpectations: check, verifyEdits: assert.fail })
  assert.equal(wrong.trace.at(-1).challenge.host.status, 'conflict')
  assert.equal(wrong.reason, 'unresolved-challenge')
})

test('host challenges require a verifier, validate evidence and honor cancellation', async () => {
  const solve = (challengeExpectations, verifyEdits) => request(validationCases,
    () => 'Math.max(0, ...items)', { search: challengeSearch, challengeExpectations, verifyEdits })
  await assert.rejects(solve(assert.fail), /require challenges and a verifier/)
  assert.equal((await solve(() => undefined, assert.fail)).reason, 'unresolved-challenge')
  for (const ruling of [{ status: 'pass' }, { source: 'rule', values: [] }, { source: 'rule', values: Array(3) }])
    await assert.rejects(solve(() => ruling, assert.fail), /one integer per component probe/)
  const controller = new AbortController()
  await assert.rejects(solvePipeline({ ...task, search: challengeSearch,
    examples: validationCases.map(([input, value]) => ({ args: [input], value })),
    challengeExpectations: () => controller.abort(), verifyEdits: assert.fail },
  async (prompt, round, side) => ({ content: '\x60\x60\x60js\n' + (side ?
    'function compute(items) { return Math.max(...items) }' : 'function send(data) { return data }') +
    '\n\x60\x60\x60' }), controller.signal), { name: 'AbortError' })
})

test('membership checks require support and are never inferred for unrelated outputs', async () => {
  const result = await request([[[1, 2, 3, 4], [3, 7]], [[5, 6, 7, 8], [11, 15]]],
    () => 'items[0] + items[1]', { search: challengeSearch })
  assert.equal(result.visible, true)
  assert.deepEqual(result.trace.at(-1).challenge, { status: 'unsupported' })
  await assert.rejects(request(validationCases, () => '0', {
    search: { ...challengeSearch, lifting: false },
  }), /require lifting/)
})
const request = (examples, generate, options = {}) => solvePipeline({ ...task, ...options,
  examples: examples.map(([input, value]) => ({ args: [input], value })) },
async (prompt, round, side) => {
  assert.doesNotMatch(prompt, /failedFunction/)
  if (round < options.search?.rounds || !options.search?.localFallback) assert.doesNotMatch(prompt, /tentative/)
  else assert.match(prompt, /ONE input/)
  return { content: '\x60\x60\x60js\n' + (side ? 'function compute(items) { return ' + generate(round) + ' }' :
    'function send(data) { return data }') + '\n\x60\x60\x60' }
}, AbortSignal.timeout(5000))

test('discovery supplies constants required only by the new contract', () => {
  const parts = discoverPipeline({ files: {
    'params.js': 'const shift = 2, capacity = 3, unrelated = 123',
    'a.js': 'function start(data) { return finish(data.map(value => value + shift)) }',
    'b.js': 'function finish(items) { return items.slice(1) }',
  }, examples: [{ args: [[1, 2]], value: [3] }], goal: 'Apply shift. In finish use capacity.' })
  assert.deepEqual(parts.entry.constants, ['const shift = 2'])
  assert.deepEqual(parts.stage.constants, ['const capacity = 3'])
})

test('active search proposes one local operation within the same budget and checks the whole edit', async () => {
  const calls = []
  const result = await solvePipeline({ ...task, search: { ...task.search, rounds: 2, deferEntry: true, localProposals: true },
    examples: [{ args: [[2, 3, 4]], value: [3, 4] }, { args: [[4, 5, 6, 7]], value: [5, 7] }],
    verifyEdits(changes) {
      assert.match(changes[1].candidate, /items.slice/)
      assert.match(changes[1].candidate, /Math.max/)
      return { status: 'pass' }
    } }, async (prompt, round, side) => {
    calls.push([round, side])
    if (round) {
      assert.match(prompt, /ONE input/)
      assert.match(prompt, /"input":\[2,3\],"output":3/)
      assert.doesNotMatch(prompt, /return 0|return items|return data|send\(/)
    }
    const code = side ? 'function compute(items) { return ' + (round ? 'Math.max(...items)' : 'items') + ' }' :
      'function send(data) { return data }'
    return { content: '\x60\x60\x60js\n' + code + '\n\x60\x60\x60' }
  }, AbortSignal.timeout(5000))
  assert.deepEqual(calls, [[0, 0], [0, 1], [1, 1]])
  assert.equal(result.verified, true)
  assert.equal(result.trace.at(-1).derived.action, 'partition')
  assert.equal(result.trace.at(-2).localAction, 'partition')
})

test('inconsistent subproblems and missing lifting never trigger local requests', async () => {
  const examples = [[[1, 1, 1], [1, 2]], [[1, 1, 1, 1], [1, 2]]]
  const search = { ...task.search, rounds: 2, localProposals: true }
  const result = await request(examples, () => 'items', { search })
  assert(!result.trace.some(event => event.localAction))
  await assert.rejects(request(examples, () => 'items', { search: { ...search, lifting: false } }), /independent lifting/)
})

test('fallback preserves deferred calls and spends extra calls only on unresolved examples', async () => {
  const examples = [[[2, 3, 4], [3, 4]], [[4, 5, 6, 7], [5, 7]]]
  const search = { ...task.search, rounds: 2, deferEntry: true, localFallback: 2 }
  for (const solved of [1, 2]) {
    const result = await request(examples, round => round === solved ? 'Math.max(...items)' : 'items', { search })
    assert.equal(result.visible, true)
    const sequence = result.trace.filter(event => event.part)
    assert.deepEqual(sequence.map(event => event.round), solved === 1 ? [0, 0, 1] : [0, 0, 1, 1, 2])
    assert.equal(sequence.filter(event => event.localAction).length, solved - 1)
  }
  await assert.rejects(request(examples, () => 'items', { search: { ...search, localFallback: 33 } }), /extra local/)
})

test('isolated proposals omit the overall goal and select another caller after a bad intermediate result', async () => {
  const search = { ...task.search, rounds: 2, deferEntry: true, localFallback: 2, fallbackStrategy: 'isolated' }
  const examples = [{ args: [[2, 3, 4]], value: [3, 4] }, { args: [[4, 5, 6, 7]], value: [5, 7] }]
  const result = await solvePipeline({ ...task, search, examples }, async (prompt, round, side) => {
    if (round >= 2) {
      assert.doesNotMatch(prompt, /Compute measures|Pass input|send\(|window|group|failedFunction/)
      assert.match(prompt, /tentative/)
    }
    const code = side ? 'function compute(items) { return ' + (round >= 2 ? 'Math.max(...items)' : 'items') + ' }' :
      'function send(data) { return ' + (round ? 'data' : 'data.map(value => value + 10)') + ' }'
    return { content: '\x60\x60\x60js\n' + code + '\n\x60\x60\x60' }
  }, AbortSignal.timeout(5000))
  const local = result.trace.filter(event => event.localAction)
  assert.equal(local.length, 2)
  assert.notEqual(local[0].caller, local[1].caller)
  assert.equal(result.visible, true)
  assert.equal(result.trace.at(-1).parents[0], local[1].caller)
})

test('the independent control spends the same extra slots without receiving tentative examples', async () => {
  const search = { ...task.search, rounds: 1, localFallback: 4, fallbackStrategy: 'independent' }
  const result = await solvePipeline({ ...task, search,
    examples: [{ args: [[2, 3, 4]], value: [3, 4] }, { args: [[4, 5, 6, 7]], value: [5, 7] }] },
  async (prompt, round, side) => {
    assert.doesNotMatch(prompt, /tentative/)
    if (round) assert.equal(side, 1)
    return { content: '\x60\x60\x60js\n' + (side ? 'function compute(items) { return items }' :
      'function send(data) { return data }') + '\n\x60\x60\x60' }
  }, AbortSignal.timeout(5000))
  assert.equal(result.trace.filter(event => event.fallback === 'independent').length, 4)
})

for (const [action, expression, first, second] of [
  ['element', 'items * items', [4, 9, 16], [25, 36, 49, 64]],
  ['prefix', 'items.length', [1, 2, 3], [1, 2, 3, 4]],
  ['suffix', 'items.length', [3, 2, 1], [4, 3, 2, 1]],
  ['partition', 'Math.max(...items)', [3, 4], [6, 8]],
  ['sliding', 'Math.min(...items)', [2, 3], [5, 6, 7]],
]) test('learns ' + action + ' from observed inputs without revealing local examples', async () => {
  const examples = [[[2, 3, 4], first], [[5, 6, 7, 8], second]]
  const result = await request(examples, () => expression)
  assert.equal(result.visible, true)
  assert.equal(result.verified, undefined)
  const merged = result.trace.at(-1)
  assert.equal(merged.derived.action, action)
  assert.equal(merged.derived.parent, result.trace[1].source)
  assert.equal(merged.credit.correct, first.length + second.length)
  assert.equal(result.trace.filter(item => item.part).length, 2)
  assert.equal((await request(examples, () => expression, {
    search: { mode: 'independent', rounds: 1 } })).visible, false)
})

test('partial credit changes the next action without approving incomplete behavior', async () => {
  const result = await request([[[1, 2, 3], [3, 2, 1]], [[4, 5, 6], [3, 2, 1]]],
    round => round ? 'items.length' : 'Math.min(items.length, 2)',
    { search: { ...task.search, deferEntry: true, rounds: 2 } })
  assert.equal(result.visible, true)
  const actions = result.trace.filter(item => item.derived)
  assert.deepEqual(actions.map(item => item.derived.action), ['element', 'prefix', 'suffix', 'suffix'])
  assert.equal(actions[2].credit.correct, 4)
  assert.equal(actions[2].visible, false)
})

test('missing support cannot authorize composition and host rejection remains final', async () => {
  const examples = [[[1, 2, 3], [2, 3]], [[4, 5, 6, 7], [5, 7]]]
  for (const insufficient of [examples.slice(0, 1), [examples[0], examples[0]]]) {
    const result = await request(insufficient, () => 'Math.max(...items)')
    assert(!result.trace.some(event => event.derived))
  }
  for (const status of ['fail', 'unknown', 'pass']) {
    const result = await request(examples, () => 'Math.max(...items)', {
      verifyEdits(changes) {
        assert.match(changes[1].candidate, /Math.max/)
        assert.equal(changes[1].source, task.stage.source)
        return { status }
      },
    })
    assert.equal(result.verified, status === 'pass')
    assert.equal(Boolean(result.changes), status === 'pass')
  }
})
