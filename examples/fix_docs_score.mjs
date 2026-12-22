import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { textRepair } from '../native/repair.mjs'
import { blind, hash, lines, sampling, seed, sources, weightHash } from './fix_docs.mjs'
import { paired } from './fix_score.mjs'
import { dataset, publicTasks, revision, sha } from './fix_tasks.mjs'

function execute() {
  const { createContext, runInContext } = require('node:vm')
  const { code, tests } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
  const options = { timeout: 1500 }
  const context = createContext({ require(name) {
    if (name !== 'js-md5') throw Error('Unsupported dependency')
    return require('js-md5')
  } }, { codeGeneration: { strings: false, wasm: false } })
  runInContext(code, context, options)
  let assertions = 0
  context.console = { assert(value) {
    if (!value) throw Error('Failed assertion')
    assertions++
  } }
  runInContext(tests, context, options)
  if (!assertions) throw Error('Missing assertions')
  console.log('Passed')
}

export function verifyDocs(cwd, row, code) {
  const result = spawnSync(process.execPath, ['--random-seed=91407', '--permission', '--allow-fs-read=' + join(cwd, 'node_modules', 'js-md5'),
    '--max-old-space-size=128', '-e', '(' + execute.toString() + ')()'], {
    input: JSON.stringify({ code, tests: row.test }),
    cwd, timeout: 4500, maxBuffer: 65536, windowsHide: true, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot },
  })
  return result.status === 0 && result.stdout.trim() === 'Passed' && !result.stderr
}

export async function replay(source, event, index) {
  assert.equal(event.index, index)
  let count = 0
  const result = await textRepair(source, async prompt => {
    const turn = event.turns[count]
    assert.equal(turn.seed, seed(index) + count++)
    assert.equal(turn.prompt, digest(prompt))
    return turn.answer
  }, new AbortController().signal)
  assert.equal(count, event.turns.length)
  assert.deepEqual(result, event.result)
}

function summarize(rows) {
  const results = rows.flatMap(row => ['first', 'selected'].map(arm =>
    ({ arm, id: row.id, delivered: row[arm] })))
  return { n: rows.length, first: rows.filter(row => row.first).length, selected: rows.filter(row => row.selected).length,
    retried: rows.filter(row => row.reason).length, substituted: rows.filter(row => row.substituted).length,
    comparison: paired(results, 'selected', 'first') }
}

async function score(directory, data) {
  const cwd = realpathSync.native(directory)
  const file = name => join(cwd, name)
  const json = name => JSON.parse(readFileSync(file(name)))
  const audit = json('audit.json')
  assert.deepEqual(audit, { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')) })
  const protocol = json('protocol.json')
  assert.equal(protocol.input, digest(blind(data)))
  assert.equal(protocol.input, hash(file('input.jsonl')))
  assert.equal(protocol.weights, weightHash)
  assert.deepEqual(protocol.sources, sources())
  assert.deepEqual(protocol.sampling, sampling)
  const md5Library = hash(file('node_modules/js-md5/src/md5.js'))
  assert.equal(md5Library, 'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const events = lines(file('events.jsonl'))
  assert.equal(data.length, 164)
  assert.equal(events.length, data.length)
  const seen = new Set(['dev', 'confirm', 'replicate', 'candidate'].flatMap(split =>
    publicTasks(data, split).map(item => item.id)))
  const rows = []
  for (const [index, row] of data.entries()) {
    const event = events[index]
    const source = row.prompt + row.buggy_solution
    await replay(source, event, index)
    const { first, selected, reason } = event.result
    const cache = new Map()
    const passed = code => {
      if (!cache.has(code)) cache.set(code, verifyDocs(cwd, row, code))
      return cache.get(code)
    }
    assert(passed(row.prompt + row.canonical_solution), 'Reference failed ' + row.task_id)
    rows.push({ id: row.task_id, prior: seen.has(row.task_id), original: passed(source),
      first: passed(first), selected: passed(selected), reason, substituted: first !== selected,
      firstHash: digest(first), selectedHash: digest(selected),
      tokens: event.turns.map(turn => turn.usage.total_tokens), ms: event.turns.map(turn => turn.ms) })
  }
  const usage = ['tokens', 'ms'].map(key => [key, {
    first: rows.reduce((sum, row) => sum + row[key][0], 0),
    selected: rows.flatMap(row => row[key]).reduce((sum, count) => sum + count, 0),
  }])
  return { revision, sha, protocol, audit, md5Library, scorer: hash(new URL(import.meta.url)),
    originalPasses: rows.filter(row => row.original).length, summary: summarize(rows),
    remaining: summarize(rows.filter(row => !row.prior)), ...Object.fromEntries(usage), rows }
}

if (import.meta.main) {
  const [directory, file, out] = process.argv.slice(2)
  const report = await score(directory, dataset(file))
  save(out, report)
  console.log(report.summary, report.remaining, report.tokens, report.ms, report.originalPasses)
}
