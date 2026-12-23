import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { comparison } from './behavior_score.mjs'
import { hash } from './fix_docs.mjs'

export function compare(recursive, control, arm, count) {
  const index = rows => {
    assert.equal(rows.length, count)
    for (const row of rows) {
      assert(typeof row.id === 'string' && row.id)
      assert.equal(typeof row.delivered, 'boolean')
      assert.equal(row.timeouts, 0)
      for (const key of ['tokens', 'ms']) assert(Number.isSafeInteger(row[key]) && row[key] >= 0)
    }
    const items = new Map(rows.map(row => [row.id, row]))
    assert.equal(items.size, count)
    return items
  }
  const left = index(recursive.rows)
  const right = index(control.rows.filter(row => row.arm === arm))
  const base = index(control.rows.filter(row => row.arm === 'base'))
  const pairs = []
  const rows = [...left].map(([id, row]) => {
    const other = right.get(id)
    const initial = base.get(id)
    assert(other && initial)
    assert.equal(row.baseTokens, initial.tokens)
    assert.equal(row.baseMs, initial.ms)
    assert.equal(row.tokens, row.baseTokens + row.extraTokens)
    assert.equal(row.ms, row.baseMs + row.extraMs)
    assert(other.tokens >= initial.tokens && other.ms >= initial.ms)
    pairs.push({ ...row, arm: 'recursive' }, other)
    return { id, recursive: row.delivered, control: other.delivered, recursiveTokens: row.tokens,
      controlTokens: other.tokens, recursiveMs: row.ms, controlMs: other.ms }
  })
  const sum = key => rows.reduce((total, row) => total + Number(row[key]), 0)
  const { wins, losses, ties, p, interval } = comparison(pairs, 'recursive', arm)
  const summary = { count, recursive: sum('recursive'), control: sum('control'), wins, losses, ties,
    mcnemarP: p, interval, recursiveTokens: sum('recursiveTokens'), controlTokens: sum('controlTokens'),
    recursiveMs: sum('recursiveMs'), controlMs: sum('controlMs') }
  return { arm, summary, rows }
}

function load(path) {
  const report = JSON.parse(readFileSync(path))
  const file = name => join(dirname(path), name)
  assert.deepEqual(report.seal, { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')), memory: hash(file('memory.json')) })
  return { report, protocol: JSON.parse(readFileSync(file('protocol.json'))) }
}

if (import.meta.main) {
  const [recursivePath, controlPath, arm = 'resample4'] = process.argv.slice(2)
  const recursive = load(recursivePath)
  const control = load(controlPath)
  for (const key of ['input', 'events', 'weights', 'node', 'count'])
    assert.equal(recursive.protocol[key], control.protocol[key])
  assert.equal(recursive.protocol.count, 164)
  console.log(JSON.stringify(compare(recursive.report, control.report, arm, recursive.protocol.count), null, 2))
}
