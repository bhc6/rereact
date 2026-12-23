import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { verifyDocs } from './fix_docs_score.mjs'
import { dataset } from './fix_tasks.mjs'
import { blind, hash, lines } from './fix_docs.mjs'
import { inputs } from './behavior_trials.mjs'
import { branch, protocol } from './recursive_trials.mjs'

export function costs(base, extra) {
  for (const call of [...base, ...extra]) {
    assert(Number.isSafeInteger(call.ms) && call.ms >= 0)
    assert(call.reply?.timeout ? call.tokens === null : Number.isSafeInteger(call.tokens) && call.tokens > 0)
  }
  const total = (calls, key) => calls.reduce((sum, call) => sum + call[key], 0)
  const baseTokens = total(base, 'tokens'), extraTokens = total(extra, 'tokens')
  const baseMs = total(base, 'ms'), extraMs = total(extra, 'ms')
  return { baseTokens, extraTokens, tokens: baseTokens + extraTokens, baseMs, extraMs, ms: baseMs + extraMs,
    timeouts: extra.filter(call => call.reply?.timeout).length }
}

export async function replay(task, frozen, event) {
  assert.equal(event.index, task.index)
  let position = 0
  const result = await branch(task, frozen, (kind, request) => {
    const call = event.calls[position++]
    assert.equal(call.kind, kind)
    assert.equal(call.request, digest(JSON.stringify(request)))
    return call.reply
  }, new AbortController().signal)
  assert.equal(position, event.calls.length)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), event.result)
}

async function score(directory, dataPath = 'results/humanevalpack-fix-js.jsonl') {
  const file = name => join(directory, name)
  const json = name => JSON.parse(readFileSync(file(name)))
  const frozen = protocol()
  assert.deepEqual(json('protocol.json'), frozen)
  const seal = json('seal.json')
  assert.deepEqual(seal, { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')), memory: hash(file('memory.json')) })
  const events = lines(file('events.jsonl'))
  const tasks = inputs()
  assert.equal(events.length, frozen.count)
  for (const task of tasks) await replay(task, frozen, events[task.index])
  const data = dataset(dataPath)
  assert.equal(digest(blind(data)), frozen.input)
  const cwd = realpathSync.native('results/fix-docs164')
  assert.equal(hash(join(cwd, 'node_modules/js-md5/src/md5.js')), 'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const rows = [], summary = { count: tasks.length }
  for (const task of tasks) {
    const { result, calls } = events[task.index]
    const sample = data[task.index]
    assert(verifyDocs(cwd, sample, sample.prompt + sample.canonical_solution))
    const candidates = [...task.initial, ...result.steps.filter(step => step.code)]
    for (const item of candidates) assert.equal(item.hash, digest(item.code))
    const selected = candidates.find(item => item.hash === result.selected)
    assert.equal(selected?.hash ?? null, result.selected)
    const cache = new Map()
    const pass = item => {
      if (!item) return false
      if (!cache.has(item.hash)) cache.set(item.hash, verifyDocs(cwd, sample, item.code))
      return cache.get(item.hash)
    }
    const delivered = pass(selected)
    const possible = candidates.some(pass)
    const checked = Boolean(selected?.checks?.every(Boolean))
    const counts = { delivered, possible, selectionLoss: possible && !delivered, checked, falsePass: checked && !delivered,
      plannerCalls: calls.filter(call => call.kind === 'plan').length,
      solverCalls: calls.filter(call => call.kind === 'solve').length, ...costs(task.costs, calls) }
    for (const [key, value] of Object.entries(counts)) summary[key] = (summary[key] ?? 0) + Number(value)
    rows.push({ id: sample.task_id, stop: result.stop, ...counts })
  }
  save(file('report.json'), { seal, summary, rows })
  console.table(summary)
}

if (import.meta.main) await score(...process.argv.slice(2))
