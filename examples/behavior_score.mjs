import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { blind, hash, lines } from './fix_docs.mjs'
import { verifyDocs } from './fix_docs_score.mjs'
import { paired } from './fix_score.mjs'
import { dataset } from './fix_tasks.mjs'
import { interval } from './scope_score.mjs'
import { branch, freeze, inputs } from './behavior_trials.mjs'

export async function replayBranch(task, row) {
  let index = 0
  const result = await branch(task, row.arm, request => {
    const call = row.calls[index++]
    assert.equal(digest(JSON.stringify(request)), call.request)
    assert(Number.isSafeInteger(call.ms) && call.ms >= 0)
    assert(call.reply.timeout ? call.tokens === null : Number.isSafeInteger(call.tokens) && call.tokens > 0)
    return call.reply
  }, new AbortController().signal)
  assert.equal(index, row.calls.length)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), row.result)
}

export function comparison(rows, left, right) {
  const values = arm => rows.filter(row => row.arm === arm).map(row => row.delivered)
  const baseline = values(right)
  return { ...paired(rows, left, right), interval: interval(values(left).map((value, index) => value - baseline[index])) }
}

async function score(directory, path) {
  const file = name => join(directory, name)
  const json = name => JSON.parse(readFileSync(file(name)))
  const seal = json('seal.json')
  assert.deepEqual(seal, { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')), memory: hash(file('memory.json')) })
  const protocol = freeze()
  assert.deepEqual(json('protocol.json'), protocol)
  const tasks = inputs()
  const events = lines(file('events.jsonl'))
  const pending = new Set(tasks.flatMap(task => protocol.arms.map(arm => task.index + arm)))
  for (const row of events) {
    assert(pending.delete(row.index + row.arm))
    await replayBranch(tasks[row.index], row)
  }
  assert.equal(pending.size, 0)
  const cwd = realpathSync.native('results/fix-docs164')
  assert.equal(hash(join(cwd, 'node_modules/js-md5/src/md5.js')), 'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const data = dataset(path)
  assert.equal(digest(blind(data)), protocol.input)
  const rows = [], summary = {}
  for (const [index, task] of tasks.entries()) {
    const sample = data[index]
    assert(verifyDocs(cwd, sample, sample.prompt + sample.canonical_solution))
    const cache = new Map()
    const pass = item => {
      if (!item?.code) return false
      assert.equal(item.hash, digest(item.code))
      if (!cache.has(item.hash)) cache.set(item.hash, verifyDocs(cwd, sample, item.code))
      return cache.get(item.hash)
    }
    for (const event of events.filter(row => row.index === index)) {
      for (const limit of protocol.checkpoints) {
        if (!limit && event.arm !== protocol.arms[0]) continue
        const arm = limit ? event.arm + limit : 'base'
        const steps = event.result.steps.slice(0, limit)
        const candidates = [...task.initial, ...steps.filter(step => step.code)]
        const chosen = steps.at(-1)?.selected ?? task.selected?.hash
        const selected = candidates.find(item => item.hash === chosen)
        const delivered = pass(selected)
        const checked = Boolean(selected?.checks?.every(Boolean))
        const calls = [...task.costs, ...event.calls.slice(0, limit)]
        const counts = { delivered, possible: candidates.some(pass), checked, falsePass: checked && !delivered,
          retries: steps.length, distinct: steps.filter(item => item.code).length,
          newBehavior: steps.filter(item => item.repeated === false).length,
          timeouts: calls.filter(call => !call.tokens).length,
          tokens: calls.reduce((total, item) => total + item.tokens, 0), ms: calls.reduce((total, item) => total + item.ms, 0) }
        const totals = summary[arm] ??= {}
        for (const [key, value] of Object.entries(counts)) totals[key] = (totals[key] ?? 0) + Number(value)
        rows.push({ id: sample.task_id, arm, ...counts })
      }
    }
  }
  const comparisons = [['evidence4', 'resample4'], ['evidence4', 'base'], ['resample4', 'base']]
    .map(([left, right]) => comparison(rows, left, right))
  save(file('report.json'), { seal, summary, comparisons, rows })
  console.table(summary)
  console.log(comparisons)
}

if (import.meta.main) await score(...process.argv.slice(2))
