import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { discoverPipeline, solvePipeline } from '../native/pipeline.mjs'
import { digest } from '../native/policy.mjs'
import { comparison } from './behavior_score.mjs'

function load(directory, enabled) {
  const bytes = name => readFileSync(join(directory, name + '.json'))
  const read = name => JSON.parse(bytes(name))
  const seal = read('seal')
  for (const name of ['protocol', 'predictions', 'registration']) assert.equal(digest(bytes(name)), seal[name])
  const protocol = read('protocol')
  assert.equal(protocol.input, digest(bytes('public')))
  assert.equal(protocol.registration, seal.registration)
  assert.equal(protocol.workspace, true)
  assert.equal(protocol.search.mode, 'independent')
  assert.equal(protocol.search.deferEntry, true)
  assert.equal(Boolean(protocol.search.lifting), enabled)
  const report = read('report')
  assert.deepEqual(seal, report.seal)
  const predictions = read('predictions')
  const tasks = read('public')
  assert.equal(tasks.length, predictions.length)
  assert.equal(tasks.length, report.rows.length)
  return { tasks, predictions, rows: report.rows, protocol }
}

const fallback = process.argv[4] === '--fallback'
const active = process.argv[4] === '--active' || fallback
const baseline = load(process.argv[2], active)
const treatment = load(process.argv[3], true)
for (const key of ['input', 'registration', 'weights', 'node', 'rounds'])
  assert.equal(baseline.protocol[key], treatment.protocol[key])
assert.deepEqual({ ...baseline.protocol.search, lifting: true,
  ...(fallback ? { localFallback: 4 } : active && { localProposals: true }) },
  treatment.protocol.search)
if (active) assert.deepEqual(baseline.protocol.sources, treatment.protocol.sources)
const paired = [], actions = {}
let saved = 0, proposals = 0, reordered = 0, identical = 0, local = 0, selected = 0
for (const [index, task] of baseline.tasks.entries()) {
  const { id } = task
  for (const [arm, data] of [['baseline', baseline], ['lifting', treatment]]) {
    const row = data.rows[index]
    assert.equal(row.id, id)
    assert.equal(data.predictions[index].id, id)
    assert.equal(typeof row.passed, 'boolean')
    paired.push({ arm, id, delivered: row.passed })
  }
  const original = baseline.predictions[index].pipeline
  const observed = treatment.predictions[index].pipeline
  if (fallback) {
    const comparable = calls => calls.map(({ ms, ...rest }) => rest)
    assert.deepEqual(comparable(original.calls), comparable(observed.calls.slice(0, original.calls.length)))
    if (original.verified) assert.equal(original.code, observed.code)
  }
  const parts = discoverPipeline(task)
  let cursor = 0
  const source = active ? observed : original
  const replay = await solvePipeline({ ...parts, search: treatment.protocol.search },
    async (prompt, round, side, limit, budget) => {
      const previous = source.calls[cursor]
      assert(previous)
      assert.equal(previous.round, round)
      assert.equal(previous.side, side)
      assert.equal(previous.prompt, digest(prompt))
      const event = source.trace.find(item => item.part && item.round === round && item.prompt === previous.prompt)
      assert.equal(event.maxTokens, limit)
      assert.equal(event.thoughtTokens, budget.thoughtTokens)
      const fresh = observed.calls[cursor++]
      assert.equal(fresh?.content, previous.content)
      assert.equal(fresh.truncated, previous.truncated)
      return previous
    }, AbortSignal.timeout(30000))
  assert.equal(cursor, observed.calls.length)
  assert.equal(replay.visible, observed.verified)
  if (replay.visible) assert.equal(replay.code, observed.code)
  const localCalls = replay.trace.filter(event => event.localAction)
  local += localCalls.length
  if (replay.visible && replay.trace.at(-2)?.localAction) selected++
  saved += original.calls.length - cursor
  if (original.code === observed.code) identical++
  const groups = new Set()
  for (const event of replay.trace.filter(item => item.derived)) {
    proposals++
    const action = event.derived.action
    const group = event.derived.parent + event.derived.evidence
    if (!groups.has(group) && ['prefix', 'suffix'].includes(action)) reordered++
    groups.add(group)
    if (event.visible) actions[action] = (actions[action] ?? 0) + 1
  }
}
function summary(data) {
  const sum = key => data.rows.reduce((total, row) => total + Number(row[key]), 0)
  return { solved: sum('passed'), falseDelivery: sum('visible') - sum('passed'), calls: sum('calls'),
    tokens: sum('tokens'), inferenceMs: sum('ms'), merges: sum('merges') }
}
console.log({ baseline: summary(baseline), lifting: summary(treatment), saved, identical, proposals, local, selected,
  actions, reordered, paired: comparison(paired, 'lifting', 'baseline') })
