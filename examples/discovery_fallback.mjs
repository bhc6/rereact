import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { contractExamples } from '../native/contracts.mjs'
import { documentedCalls } from '../native/example-repair.mjs'
import { checkExamples } from '../native/example-check.mjs'
import { blind, hash, lines } from './fix_docs.mjs'
import { inputs } from './behavior_trials.mjs'
import { dataset } from './fix_tasks.mjs'
import { verifyDocs } from './fix_docs_score.mjs'
import { comparison } from './behavior_score.mjs'

const json = path => JSON.parse(readFileSync(path))
const paths = ['results/behavior-a/run/events.jsonl', 'results/contrast-node24-a/events.json', 'results/discovery-a/events.jsonl']
const protocol = () => ({ inputs: paths.map(hash), code: hash(new URL(import.meta.url)), node: process.version,
  sources: ['contracts', 'example-check', 'example-repair', 'function-scope'].map(name => hash('native/' + name + '.mjs')) })

export async function fallback(task, previous, local, extra) {
  const initial = [...task.initial, ...previous.result.steps.filter(step => step.code)]
  const old = local.candidate ?? initial.find(step => step.hash === previous.result.selected)?.code
  const spec = contractExamples(task.source) ?? documentedCalls(task.source)
  const checks = new Map()
  async function passes(code) {
    if (!spec || !code) return false
    const key = digest(code)
    if (!checks.has(key)) checks.set(key, await checkExamples(spec.name, code, spec.examples, AbortSignal.timeout(2000)))
    return Boolean(checks.get(key)?.every(Boolean))
  }
  const first = await passes(old)
  let selected = old, extraTokens = 0, extraMs = 0
  if (!first && spec) {
    for (const step of extra.result.steps) {
      extraTokens = step.tokens
      extraMs = step.ms
      if (await passes(step.code)) { selected = step.code; break }
    }
  }
  const base = task.costs
  const cost = key => [...base, ...local.candidate ? [] : previous.calls].reduce((sum, call) => sum + call[key], 0)
  return { index: task.index, selected, old, first, checked: await passes(selected), checks: [...checks],
    tokens: cost('tokens') + Math.max(0, extraTokens - base.reduce((sum, call) => sum + call.tokens, 0)),
    ms: cost('ms') + Math.max(0, extraMs - base.reduce((sum, call) => sum + call.ms, 0)) }
}

async function run(out) {
  const frozen = protocol()
  assert.deepEqual(frozen.inputs, ['results/behavior-a/run', 'results/contrast-node24-a', 'results/discovery-a']
    .map(directory => json(directory + '/seal.json').events))
  mkdirSync(out)
  save(join(out, 'protocol.json'), frozen)
  const [previous, local, extra] = [lines(paths[0]).filter(row => row.arm === 'evidence'),
    json(paths[1]), lines(paths[2]).filter(row => row.arm === 'full')]
  const rows = []
  for (const task of inputs()) {
    const index = task.index
    assert.equal(previous[index].index, index)
    assert.equal(extra[index].index, index)
    rows.push(await fallback(task, previous[index], local[index], extra[index]))
  }
  save(join(out, 'predictions.json'), rows)
  assert.deepEqual(protocol(), frozen)
  save(join(out, 'seal.json'), { predictions: hash(join(out, 'predictions.json')), protocol: hash(join(out, 'protocol.json')) })
}

async function score(out) {
  const file = name => join(out, name)
  const seal = json(file('seal.json'))
  assert.equal(seal.predictions, hash(file('predictions.json')))
  assert.equal(seal.protocol, hash(file('protocol.json')))
  assert.deepEqual(json(file('protocol.json')), protocol())
  const predictions = json(file('predictions.json'))
  assert.equal(predictions.length, 164)
  const data = dataset('results/humanevalpack-fix-js.jsonl')
  assert.equal(digest(blind(data)), json('results/discovery-a/protocol.json').input)
  const cwd = realpathSync.native('results/fix-docs164')
  const rows = []
  for (const [index, task] of data.entries()) {
    const item = predictions[index]
    assert.equal(item.index, index)
    assert(verifyDocs(cwd, task, task.prompt + task.canonical_solution))
    const prior = Boolean(item.old && verifyDocs(cwd, task, item.old))
    const delivered = item.old === item.selected ? prior : verifyDocs(cwd, task, item.selected)
    rows.push({ id: task.task_id, arm: 'prior', delivered: prior },
      { id: task.task_id, arm: 'fallback', delivered, checked: item.checked, falsePass: item.checked && !delivered,
        tokens: item.tokens, ms: item.ms })
  }
  const summary = { ...comparison(rows, 'fallback', 'prior') }
  for (const key of ['delivered', 'tokens', 'ms', 'checked', 'falsePass'])
    summary[key] = rows.filter(row => row.arm === 'fallback').reduce((sum, row) => sum + Number(row[key]), 0)
  save(file('report.json'), { seal, summary, rows })
  console.log(summary)
}

if (import.meta.main) {
  if (process.argv[2] === 'run') await run(process.argv[3])
  else if (process.argv[2] === 'score') await score(process.argv[3])
  else throw Error('Expected run or score')
}
