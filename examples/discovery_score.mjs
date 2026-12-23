import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { blind, hash, lines } from './fix_docs.mjs'
import { verifyDocs } from './fix_docs_score.mjs'
import { dataset } from './fix_tasks.mjs'
import { inputs } from './behavior_trials.mjs'
import { comparison } from './behavior_score.mjs'
import { protocol, trial } from './discovery_trials.mjs'

export async function audit(tasks, events, frozen) {
  const pending = new Set(tasks.flatMap(task => frozen.arms.map(arm => task.index + arm)))
  for (const event of events) {
    assert(pending.delete(event.index + event.arm))
    let position = 0
    const result = await trial(tasks[event.index], event.arm, frozen, request => {
      const call = event.calls[position]
      if (!call) return
      assert.equal(call.key, digest(JSON.stringify(request)))
      for (const field of ['tokens', 'ms']) assert(Number.isSafeInteger(call[field]) && call[field] > 0)
      position++
      return call
    })
    assert.equal(position, event.calls.length)
    assert.deepEqual(JSON.parse(JSON.stringify(result)), event.result)
  }
  assert.equal(pending.size, 0)
}

async function score(directory, path = 'results/humanevalpack-fix-js.jsonl') {
  const file = name => join(directory, name)
  const json = name => JSON.parse(readFileSync(file(name)))
  const frozen = protocol(), seal = json('seal.json')
  assert.deepEqual(frozen, json('protocol.json'))
  assert.deepEqual(seal, { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')), memory: hash(file('memory.json')) })
  const tasks = inputs(), events = lines(file('events.jsonl'))
  await audit(tasks, events, frozen)
  const data = dataset(path)
  assert.equal(digest(blind(data)), frozen.input)
  const cwd = realpathSync.native('results/fix-docs164')
  assert.equal(hash(join(cwd, 'node_modules/js-md5/src/md5.js')), 'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const rows = [], summary = {}
  for (const { index } of tasks) {
    const sample = data[index]
    assert(verifyDocs(cwd, sample, sample.prompt + sample.canonical_solution))
    const cache = new Map()
    const pass = step => {
      if (!step?.code) return false
      assert.equal(digest(step.code), step.hash)
      if (!cache.has(step.hash)) cache.set(step.hash, verifyDocs(cwd, sample, step.code))
      return cache.get(step.hash)
    }
    for (const event of events.filter(item => item.index === index)) {
      for (const limit of frozen.checkpoints) {
        const arm = event.arm + limit
        const steps = event.result.steps.slice(0, limit)
        const last = steps.at(-1)
        const choice = steps.find(step => step.hash === last.selected)
        assert.equal(choice?.hash ?? null, last.selected)
        const delivered = pass(choice)
        const checked = Boolean(choice?.checks?.every(Boolean))
        const totals = { delivered, possible: steps.some(pass), checked, falsePass: checked && !delivered,
          wrong: Boolean(choice) && !delivered, attempts: steps.length,
          distinct: steps.filter(step => step.code).length, observed: steps.filter(step => step.behavior).length,
          novel: steps.filter(step => step.repeated === false).length, merges: steps.filter(step => step.kind === 'merge').length,
          tools: limit > steps.length ? event.result.tools : last.tools, tokens: last.tokens, ms: last.ms }
        const aggregate = summary[arm] ??= {}
        for (const [key, value] of Object.entries(totals)) aggregate[key] = (aggregate[key] ?? 0) + Number(value)
        rows.push({ id: sample.task_id, arm, ...totals })
      }
    }
  }
  for (const item of Object.values(summary)) {
    item.tokensPerSuccess = item.delivered ? item.tokens / item.delivered : null
    item.novelRate = item.observed ? item.novel / item.observed : null
  }
  const comparisons = frozen.checkpoints.flatMap(limit => ['sample', 'verify', 'compose']
    .map(arm => comparison(rows, 'full' + limit, arm + limit)))
  save(file('report.json'), { seal, summary, comparisons, rows })
  console.table(summary)
}

if (import.meta.main) await score(...process.argv.slice(2))
