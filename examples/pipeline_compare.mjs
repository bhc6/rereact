import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from '../native/policy.mjs'
import { comparison } from './behavior_score.mjs'

function load(directory, mode) {
  const bytes = name => readFileSync(join(directory, name + '.json'))
  const read = name => JSON.parse(bytes(name))
  const report = read('report')
  assert.deepEqual(read('seal'), report.seal)
  for (const name of ['registration', 'protocol', 'predictions'])
    assert.equal(digest(bytes(name)), report.seal[name])
  const protocol = read('protocol')
  assert.equal(protocol.search.mode, mode)
  assert.equal(protocol.workspace, true)
  assert.equal(protocol.registration, report.seal.registration)
  assert.equal(protocol.input, digest(bytes('public')))
  const predictions = read('predictions')
  assert.equal(report.rows.length, predictions.length)
  const rows = report.rows.map(({ id, passed, tokens, calls }, index) => {
    const { pipeline, id: expected } = predictions[index]
    assert.equal(id, expected)
    assert.equal(calls, pipeline.calls.length)
    assert.equal(tokens, pipeline.calls.reduce((sum, item) => sum + item.tokens, 0))
    const delivered = pipeline.verified === true && pipeline.reverted === true
    assert.equal(delivered, Boolean(pipeline.code))
    assert(!passed || delivered)
    assert.equal(typeof passed, 'boolean')
    return { id, arm: mode, passed, delivered, calls: pipeline.calls, trace: pipeline.trace }
  })
  const { mode: strategy, ...limits } = protocol.search
  return { rows, shared: { ...protocol, search: limits, scorer: report.scorer } }
}

function prefix(rows, rounds, ceiling = Infinity) {
  return rows.map(row => {
    const calls = []
    let tokens = 0
    for (const call of row.calls) {
      if (call.round >= rounds || tokens + call.tokens > ceiling) break
      calls.push(call)
      tokens += call.tokens
    }
    const complete = calls.length === row.calls.length
    const merges = row.trace.filter(event => event.merge && event.round < rounds)
    return { id: row.id, arm: row.arm, delivered: complete && row.passed,
      falseDelivery: complete && row.delivered && !row.passed, calls: calls.length, tokens,
      ms: calls.reduce((sum, call) => sum + call.ms, 0),
      ...(ceiling === Infinity && { merges: merges.length, novel: merges.filter(event => event.novel).length }) }
  })
}

function totals(rows) {
  const sum = key => rows.reduce((total, row) => total + Number(row[key]), 0)
  return { solved: sum('delivered'), falseDelivery: sum('falseDelivery'), calls: sum('calls'),
    tokens: sum('tokens'), ms: sum('ms'), tokensPerSuccess: sum('delivered') ? sum('tokens') / sum('delivered') : null,
    ...(rows[0].merges !== undefined && { merges: sum('merges'), novel: sum('novel') }) }
}

const adaptive = load(process.argv[2], 'adaptive')
const independent = load(process.argv[3], 'independent')
assert.deepEqual(adaptive.shared, independent.shared)
assert.deepEqual(adaptive.rows.map(row => row.id), independent.rows.map(row => row.id))
const limits = adaptive.shared.rounds
const compare = (rounds, ceiling) => {
  const left = prefix(adaptive.rows, rounds, ceiling), right = prefix(independent.rows, rounds, ceiling)
  return { rounds, ceiling, adaptive: totals(left), independent: totals(right),
    paired: comparison([...left, ...right], 'adaptive', 'independent') }
}
console.log(JSON.stringify({ tasks: adaptive.rows.length,
  curve: [1, 2, 4, 8, 16, 32].filter(round => round <= limits).map(round => compare(round)),
  retrospectiveTokenCaps: [512, 1024, 2048, 4096].map(cap => compare(limits, cap)) }, null, 2))
