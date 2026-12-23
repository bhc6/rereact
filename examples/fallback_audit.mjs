import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from '../native/policy.mjs'
import { discoverPipeline, solvePipeline } from '../native/pipeline.mjs'
import { comparison } from './behavior_score.mjs'

const directory = process.argv[2]
const challenge = process.argv[3] === '--challenge'
const arms = challenge ? ['local', 'challenge'] : ['extra', 'local', 'isolated']
const rows = []
const shared = new Map()
const firstResults = new Map()
let registration
let baseline
for (const arm of arms) {
  const bytes = name => readFileSync(join(directory, arm, name + '.json'))
  const read = name => JSON.parse(bytes(name))
  const seal = read('seal')
  const report = read('report')
  const registered = read('registration')
  assert.deepEqual(report.seal, seal)
  assert.match(report.scorer, /^[a-f0-9]{64}$/)
  assert.equal(report.scorer, registered.sources['examples/pipeline_score.mjs'])
  for (const name of ['registration', 'protocol', 'predictions']) assert.equal(digest(bytes(name)), seal[name])
  registration ??= seal.registration
  assert.equal(seal.registration, registration)
  assert.deepEqual(registered.arms, arms)
  const protocol = read('protocol')
  assert.equal(protocol.input, digest(bytes('public')))
  assert.equal(protocol.input, registered.public)
  assert.equal(protocol.weights, registered.weights)
  assert.equal(protocol.rounds, registered.rounds)
  for (const [name, hash] of Object.entries(registered.sources)) {
    if (name === 'examples/pipeline_score.mjs') continue
    const source = name === 'examples/discovery_modules.mjs' ?
      Object.keys(protocol.sources).find(path => path.endsWith('/' + name)) : name
    assert.equal(protocol.sources[source], hash)
  }
  if (!baseline) {
    const changed = ['native/pipeline.mjs', 'native/lifting.mjs', 'native/example-check.mjs',
      'examples/pipeline_score.mjs'].filter(path => registered.sources[path] !== digest(readFileSync(path)))
    if (changed.length) console.warn('Replaying recorded calls with local code. Changed since registration:', changed)
  }
  assert.equal(protocol.registration, registration)
  const { search, ...fixed } = protocol
  baseline ??= fixed
  assert.deepEqual(fixed, baseline)
  if (challenge) assert.deepEqual(search, { mode: 'independent', deferEntry: true, lifting: true,
    localFallback: 4, fallbackStrategy: 'local', rounds: 8, maxTokens: 768, thoughtTokens: 256,
    ...(arm === 'challenge' && { challenge: true }) })
  const strategy = arm === 'extra' ? 'independent' : arm === 'challenge' ? 'local' : arm
  assert.equal(protocol.search.fallbackStrategy, strategy)
  assert.equal(Boolean(protocol.search.challenge), arm === 'challenge')
  const predictions = read('predictions')
  const tasks = read('public')
  assert.equal(tasks.length, predictions.length)
  assert.equal(tasks.length, report.rows.length)
  for (const [index, task] of tasks.entries()) {
    const { id, pipeline } = predictions[index]
    const score = report.rows[index]
    assert.equal(id, task.id)
    assert.equal(score.id, id)
    assert.equal(typeof score.passed, 'boolean')
    const calls = pipeline.calls
    const initial = calls.filter(call => call.round < protocol.rounds).map(({ ms, ...rest }) => rest)
    const comparable = challenge ? calls.map(({ ms, ...rest }) => rest) : initial
    if (arm === arms[0]) {
      assert(!shared.has(id))
      shared.set(id, comparable)
    } else assert.deepEqual(comparable.slice(0, shared.get(id).length), shared.get(id))
    let cursor = 0
    const replay = await solvePipeline({ ...discoverPipeline(task), search: protocol.search },
      async (prompt, round, side, maxTokens, options) => {
        const call = calls[cursor++]
        assert.equal(call.round, round)
        assert.equal(call.side, side)
        assert.equal(digest(prompt), call.prompt)
        assert.equal(maxTokens, protocol.search.maxTokens)
        assert.equal(options.thoughtTokens, round % 3 === 2 ? protocol.search.thoughtTokens : 0)
        return call
      }, AbortSignal.timeout(30000))
    assert.equal(cursor, calls.length)
    assert.equal(replay.visible, pipeline.verified)
    assert.equal(replay.visible, score.visible)
    assert(!score.passed || pipeline.verified)
    assert.equal(score.calls, calls.length)
    assert.equal(score.ms, calls.reduce((sum, item) => sum + item.ms, 0))
    if (challenge) {
      const first = replay.trace.findIndex(event => event.visible)
      const prefix = first < 0 ? replay.trace : replay.trace.slice(0, first + 1)
      const result = { merge: prefix.at(-1)?.merge, visible: first >= 0,
        calls: prefix.filter(event => event.part).length }
      if (arm === 'local') firstResults.set(id, result)
      else assert.deepEqual(result, firstResults.get(id))
      assert.equal(result.calls, shared.get(id).length)
      assert.deepEqual(replay.trace.filter(event => event.visible).map(event => event.merge),
        pipeline.trace.filter(event => event.visible).map(event => event.merge))
    }
    const challenges = trace => trace.filter(event => event.challenge).map(event => event.challenge)
    const reviews = challenges(replay.trace)
    assert.deepEqual(reviews, challenges(pipeline.trace))
    if (challenge && arm === 'challenge' && comparable.length > shared.get(id).length)
      assert(reviews.some(item => ['conflict', 'unknown'].includes(item.status)))
    if (replay.visible) {
      assert.equal(replay.code, pipeline.code)
      assert(pipeline.reverted)
    }
    const extra = calls.slice(initial.length)
    assert(extra.length <= protocol.search.localFallback)
    assert(extra.every((call, position) => call.round === position + protocol.rounds && call.side === 1))
    assert.equal(score.tokens, calls.reduce((sum, item) => sum + item.tokens, 0))
    rows.push({ id, arm, delivered: score.passed, falseDelivery: score.visible && !score.passed,
      extra: extra.length, calls: calls.length, ms: score.ms, tokens: score.tokens,
      probed: reviews.some(item => item.probes) ? 1 : 0,
      conflicts: reviews.filter(item => item.status === 'conflict').length,
      unresolved: pipeline.reason === 'unresolved-challenge' ? 1 : 0,
      gained: extra.length > 0 && score.passed,
      distinct: new Set(extra.map(item => item.prompt)).size,
      repeated: replay.trace.filter(item => item.fallback && ['duplicate', 'no-new-composition'].includes(item.status)).length })
  }
}
console.table(arms.map(arm => {
  const group = rows.filter(row => row.arm === arm)
  return { arm, ...Object.fromEntries(['delivered', 'falseDelivery', 'calls', 'extra', 'distinct', 'repeated',
    ...(challenge ? ['probed', 'conflicts', 'unresolved'] : []),
    'gained', 'tokens', 'ms'].map(key => [key, group.reduce((sum, row) => sum + Number(row[key]), 0)])) }
}))
for (const [first, second] of challenge ? [['challenge', 'local']] :
  [['isolated', 'extra'], ['isolated', 'local'], ['local', 'extra']])
  console.log(comparison(rows, first, second))
