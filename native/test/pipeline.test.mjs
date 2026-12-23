import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverPipeline, solvePipeline } from '../pipeline.mjs'

test('discover a call edge from code, ignoring filenames, file order and clause order', async () => {
  const task = { files: {
    'first.js': 'function adjust(num) { return num - delta }',
    'settings.js': 'const delta = 1, factor = 2',
    'last.js': 'function launch(raw) { return adjust(raw / factor) }',
  }, goal: 'Add delta to the intermediate result. Multiply the input by factor.', examples: [{ args: [4], value: 9 }] }
  const parts = discoverPipeline(task)
  assert.equal(parts.entry.path, 'last.js')
  assert.equal(parts.stage.path, 'first.js')
  assert.deepEqual(parts.entry.constants, ['const factor = 2'])
  assert.equal(parts.entry.goal, 'Multiply the input by factor')
  assert.deepEqual(parts.stage.constants, ['const delta = 1'])
  const result = await solvePipeline(parts, async (prompt, round, index) => {
    assert.doesNotMatch(prompt, index ? /factor|launch/ : /delta|adjust/)
    return answer(index ? 'function adjust(num) { return num + delta }' : entry)
  }, new AbortController().signal)
  assert.equal(result.visible, true)
  for (const change of [{ goal: 'Apply factor and delta.' }, { goal: 'factor; factor; delta' },
    { files: { ...task.files, 'settings.js': 'const delta = unknown(), factor = 2' } },
    { files: { ...task.files, 'first.js': 'function adjust(num) { return launch(num - delta) }' } },
    { files: { ...task.files, 'last.js': 'function launch(adjust) { return adjust(factor) }' } }])
    assert.equal(discoverPipeline({ ...task, ...change }), undefined)
})

const spec = { config: 'const factor = 2',
  entry: { source: 'function launch(raw) { return adjust(raw / factor) }',
    goal: 'Multiply by factor', constants: ['const factor = 2'] },
  stage: { source: 'function adjust(num) { return num - 1 }', goal: 'Add one' },
  examples: [{ args: [4], value: 9 }, { args: [3], value: 7 }] }
const answer = code => ({ content: '\x60\x60\x60js\n' + code + '\n\x60\x60\x60' })
const entry = 'function launch(raw) { return raw * factor }'
const stage = 'function adjust(num) { return num + 1 }'

test('whole-workspace feedback reopens only the failed file and checks the new pair', async () => {
  const calls = [], checks = []
  const task = { ...spec, entry: { ...spec.entry, path: 'main.js' }, stage: { ...spec.stage, path: 'step.js' },
    verifyEdits: async changes => {
      assert.equal(changes.length, 2)
      assert.equal(changes[0].source, spec.entry.source)
      checks.push(changes)
      return changes[1].candidate.includes('Math.abs') ?
        { status: 'fail', failedPaths: ['step.js'], feedback: 'Preserve negative numbers' } : { status: 'pass' }
    } }
  const generate = async (prompt, round, index) => {
    calls.push(index)
    if (round) {
      assert.match(prompt, /Preserve negative numbers/)
      assert.doesNotMatch(prompt, /return Math.abs|factor/)
    }
    return answer(!index ? entry : round ? stage : 'function adjust(num) { return Math.abs(num) + 1 }')
  }
  const result = await solvePipeline(task, generate, AbortSignal.timeout(5000))
  assert.equal(result.verified, true)
  assert.deepEqual(calls, [0, 1, 1])
  assert.equal(checks.length, 2)
  assert.equal(checks[0][0].candidate, checks[1][0].candidate)
  assert.equal(result.changes[1].candidate, stage)
  assert.doesNotMatch(JSON.stringify(result.trace), /Preserve negative numbers/)
  for (const status of ['unknown', 'fail']) {
    const stopped = await solvePipeline({ ...task, verifyEdits: async () => ({ status }) },
      async (prompt, round, index) => answer(index ? stage : entry), AbortSignal.timeout(5000))
    assert.equal(stopped.verified, false)
    assert.equal(stopped.changes, undefined)
  }
})

test('pipeline isolates function contracts and reuses a valid dependency after a missing proposal', async () => {
  const schedule = []
  const result = await solvePipeline(spec, async (prompt, round, index) => {
    schedule.push(index)
    assert.doesNotMatch(prompt, /raw \/ factor|num - 1/)
    assert.doesNotMatch(prompt, index ? /factor|launch/ : /adjust|Add one/)
    return answer(index ? round ? stage : 'function unrelated() {}' : entry)
  }, new AbortController().signal)
  assert.deepEqual(schedule, [0, 1, 1])
  assert.equal(result.visible, true)
  assert.equal(result.trace.at(-1).parents.length, 2)
  assert.ok(result.code.startsWith(spec.config + '\n'))
})

test('conditional feedback is tentative and merging always reruns the full function', async () => {
  const result = await solvePipeline(spec, async (prompt, round, index) => {
    if (round && index) assert.match(prompt, /tentativeExampleFromCaller/)
    return answer(index ? round ? stage : 'function adjust(num) { return num }' : entry)
  }, new AbortController().signal)
  assert.equal(result.trace.filter(event => event.merge).length, 2)
  assert.equal(result.visible, true)
  const invalid = await solvePipeline(spec, async (_, round, index) =>
    answer(index ? stage : 'function launch(raw) { return raw }'), new AbortController().signal)
  assert.equal(invalid.visible, false)
})

test('pipeline never executes a truncated function or releases an untested candidate on cancellation', async () => {
  const controller = new AbortController()
  const result = await solvePipeline(spec, async () => ({ ...answer(entry), truncated: true }), controller.signal)
  assert.equal(result.code, undefined)
  await assert.rejects(solvePipeline(spec, async () => {
    controller.abort()
    return answer(entry)
  }, controller.signal), { name: 'AbortError' })
})

test('expanded search isolates fresh attempts, detects equal behavior and revisits only rejected code', async () => {
  const signal = AbortSignal.timeout(5000)
  const calls = []
  const task = { ...spec, entry: { ...spec.entry, path: 'main.js' }, stage: { ...spec.stage, path: 'step.js' },
    search: { mode: 'adaptive', rounds: 6, maxTokens: 1024, thoughtTokens: 288 },
    verifyEdits: async changes => changes[1].candidate.includes('abs') ?
      { status: 'fail', failedPaths: ['step.js'], feedback: 'Check negative input' } : { status: 'pass' } }
  const result = await solvePipeline(task, async (prompt, round, side, maxTokens, options) => {
    assert.equal(options.signal, signal)
    assert.equal(maxTokens, 1024)
    calls.push([round, side, options.thoughtTokens])
    if (round > 0) assert.match(prompt, /Check negative input/)
    if (round === 3) assert.match(prompt, /failedFunction.*Math.abs/)
    else assert.doesNotMatch(prompt, /Math.abs/)
    return answer(!side ? entry : round === 3 ? stage :
      'function adjust(num) { return Math.abs(num) + 1' + ' '.repeat(round) + ' }')
  }, signal)
  assert.equal(result.verified, true)
  assert.deepEqual(calls, [[0, 0, 0], [0, 1, 0], [1, 1, 0], [2, 1, 288], [3, 1, 0]])
  assert.deepEqual(result.trace.filter(event => event.merge).map(event => event.novel), [true, false, false, false])
  assert.doesNotMatch(JSON.stringify(result.trace), /Check negative input|Math.abs/)
})

test('independent resampling never sees rejection feedback and stops at the configured limit', async () => {
  const task = { ...spec, entry: { ...spec.entry, path: 'main.js' }, stage: { ...spec.stage, path: 'step.js' },
    search: { mode: 'independent', rounds: 4 },
    verifyEdits: async () => ({ status: 'fail', failedPaths: ['step.js'], feedback: 'additional constraint' }) }
  const result = await solvePipeline(task, async (prompt, round, side) => {
    assert.doesNotMatch(prompt, /additional constraint|tentative|retry|failedFunction/)
    return answer(side ? stage : entry)
  }, AbortSignal.timeout(5000))
  assert.equal(result.verified, false)
  assert.equal(result.stop, 'round-limit')
  assert.equal(result.trace.filter(event => event.part).length, 8)
  assert.equal(result.trace.filter(event => event.merge).length, 1)
  assert.equal(result.changes, undefined)
})

test('expanded search rejects invalid budgets before inference and stops on unknown verification', async () => {
  const signal = AbortSignal.timeout(5000)
  for (const override of [{ rounds: 0 }, { rounds: 33 }, { mode: 'other' }, { maxTokens: -1 },
    { thoughtTokens: 768 }, { thoughtTokens: 0.5 }]) {
    await assert.rejects(solvePipeline({ ...spec, search: { mode: 'adaptive', rounds: 3, ...override } },
      assert.fail, signal), /Expected|Thought tokens/)
  }
  const result = await solvePipeline({ ...spec, entry: { ...spec.entry, path: 'main.js' },
    stage: { ...spec.stage, path: 'step.js' }, search: { mode: 'adaptive', rounds: 32 },
    verifyEdits: async () => ({ status: 'unknown' }) }, async (_, round, side) => {
    assert.equal(round, 0)
    return answer(side ? stage : entry)
  }, signal)
  assert.equal(result.reason, 'unverified')
  assert.equal(result.changes, undefined)
})

test('deferred entry search still repairs the caller after exhausting downstream alternatives', async () => {
  const schedule = []
  const search = { mode: 'independent', rounds: 3, deferEntry: true }
  const result = await solvePipeline({ ...spec, search }, async (_, round, side) => {
    schedule.push([round, side])
    return answer(side ? stage : round ? entry : 'function launch(raw) { return raw }')
  }, AbortSignal.timeout(5000))
  assert.equal(result.visible, true)
  assert.deepEqual(schedule, [[0, 0], [0, 1], [1, 1], [2, 1], [1, 0]])
  await assert.rejects(solvePipeline({ ...spec, search: { ...search, mode: 'adaptive' } }, assert.fail,
    AbortSignal.timeout(5000)), /independent search/)
})
