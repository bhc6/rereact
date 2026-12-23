import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { blind, hash, lines } from './fix_docs.mjs'
import { verifyDocs } from './fix_docs_score.mjs'
import { paired } from './fix_score.mjs'
import { dataset } from './fix_tasks.mjs'
import { protocol, trial } from './scope_trials.mjs'

export function interval(pairs) {
  let state = 91407
  const samples = Array.from({ length: 5000 }, () => {
    let sum = 0
    for (let index = 0; index < pairs.length; index++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      sum += pairs[Math.floor(state / 2 ** 32 * pairs.length)]
    }
    return sum / pairs.length
  }).sort((left, right) => left - right)
  return [samples[125], samples[4874]]
}

export async function replay(source, row, index) {
  assert.equal(row.index, index)
  let position = 0
  const result = await trial(source, index, (arm, request) => {
    const call = row.calls[position++]
    assert.equal(call.arm, arm)
    assert.equal(call.key, digest(JSON.stringify(request)))
    assert(Number.isSafeInteger(call.ms) && call.ms >= 0)
    assert(call.reply.timeout ? call.tokens === null : Number.isSafeInteger(call.tokens) && call.tokens > 0)
    return call.reply
  })
  assert.equal(row.calls.length, position)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), row.result)
}

async function score(directory, datasetPath) {
  const file = name => join(directory, name)
  const json = name => JSON.parse(readFileSync(file(name)))
  const seal = json('seal.json')
  assert.deepEqual(seal, { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')), memory: hash(file('memory.json')) })
  const frozen = json('protocol.json')
  assert.deepEqual(frozen, protocol())
  const events = lines(file('events.jsonl'))
  const sources = lines('results/fix-docs164/input.jsonl')
  assert.equal(events.length, frozen.count)
  assert.equal(sources.length, frozen.count)
  for (const [index, row] of events.entries()) await replay(sources[index].source, row, index)

  const cwd = realpathSync.native('results/fix-docs164')
  assert.equal(hash(join(cwd, 'node_modules/js-md5/src/md5.js')), 'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const tasks = dataset(datasetPath)
  assert.equal(digest(blind(tasks)), frozen.input)
  const rows = [], summary = {}
  for (const [index, task] of tasks.entries()) {
    const { calls, result } = events[index]
    const { candidates, selected, status } = result
    assert(verifyDocs(cwd, task, task.prompt + task.canonical_solution), 'Failed reference ' + index)
    const cache = new Map()
    for (const { hash, code } of Object.values(candidates ?? {})) {
      if (code && !cache.has(hash)) cache.set(hash, verifyDocs(cwd, task, code))
    }
    for (const arm of frozen.arms) {
      const turns = calls.filter(call => call.arm === 'first' || call.arm === arm)
      const delivered = cache.get(selected?.[arm]) === true
      const possible = turns.some(call => cache.get(candidates[call.arm].hash))
      const checked = Object.values(candidates ?? {}).some(item => item.hash && item.hash === selected[arm] && item.checks?.every(Boolean))
      const counts = { count: 1, unsupported: status === 'unsupported', examples: status === 'examples',
        returned: Boolean(selected?.[arm]), checked, falsePass: checked && !delivered, delivered, possible,
        branchOnly: cache.get(candidates?.[arm].hash) === true, usableBranch: Boolean(candidates?.[arm].hash),
        timeouts: turns.filter(call => call.reply.timeout).length,
        tokens: turns.reduce((sum, call) => sum + call.tokens, 0), ms: turns.reduce((sum, call) => sum + call.ms, 0) }
      const totals = summary[arm] ??= {}
      for (const [key, value] of Object.entries(counts)) totals[key] = (totals[key] ?? 0) + Number(value)
      rows.push({ id: task.task_id, arm, status, ...counts })
    }
  }
  const comparison = ['repeat', 'first'].map(arm => {
    const values = name => rows.filter(row => row.arm === name).map(row => row.delivered)
    const baseline = values(arm)
    return { ...paired(rows, 'masked', arm), interval: interval(values('masked').map((pass, index) => pass - baseline[index])) }
  })
  save(file('report.json'), { seal, summary, comparison, rows })
  console.table(summary)
  console.log(comparison)
}

if (import.meta.main) await score(...process.argv.slice(2))
