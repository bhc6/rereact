import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { contrastEdit } from '../native/contrast.mjs'
import { functionScope } from '../native/function-scope.mjs'
import { checkExamples } from '../native/example-check.mjs'
import { documentedCalls } from '../native/example-repair.mjs'
import { digest, save } from '../native/policy.mjs'
import { blind, hash, lines } from './fix_docs.mjs'
import { inputs, freeze } from './behavior_trials.mjs'

const json = path => JSON.parse(readFileSync(path))
function protocol(prior) {
  const seal = json(join(prior, 'seal.json'))
  for (const [key, expected] of Object.entries(seal))
    assert.equal(hash(join(prior, key === 'events' ? 'events.jsonl' : key + '.json')), expected)
  const current = freeze()
  const previous = json(join(prior, 'protocol.json'))
  for (const name of ['input', 'events', 'weights', 'node']) assert.equal(previous[name], current[name])
  return { prior: seal, sources: { ...current.sources, 'examples/contrast_trials.mjs': hash(new URL(import.meta.url)) },
    input: current.input, budget: 16, arms: ['base', 'resample', 'evidence'] }
}

async function generate(task, budget) {
  const { source, selected } = task
  const scope = functionScope(source)
  const spec = documentedCalls(source)
  if (!scope || !spec || spec.examples.length > 16 || selected?.checks?.every(Boolean)) return { stop: 'skip' }
  const signal = AbortSignal.timeout(15000)
  return contrastEdit({ source, start: scope.start, end: scope.end, budget, signal, verify: async code => {
    const checks = await checkExamples(spec.name, code, spec.examples, signal)
    return { status: !checks ? 'unknown' : checks.every(Boolean) ? 'pass' : 'fail' }
  } })
}

async function run(directory, prior) {
  const frozen = protocol(prior)
  mkdirSync(directory)
  const file = name => join(directory, name + '.json')
  save(file('protocol'), frozen)
  const results = []
  for (const task of inputs()) results.push(await generate(task, frozen.budget))
  save(file('events'), results)
  assert.deepEqual(frozen, protocol(prior))
  save(file('seal'), { protocol: hash(file('protocol')), events: hash(file('events')) })
  console.log('Frozen', results.length, 'tasks')
}

async function score(directory, prior, dataPath) {
  const file = name => join(directory, name + '.json')
  const seal = json(file('seal'))
  assert.deepEqual(seal, { protocol: hash(file('protocol')), events: hash(file('events')) })
  const frozen = protocol(prior)
  assert.deepEqual(frozen, json(file('protocol')))
  const events = json(file('events'))
  const tasks = inputs()
  const branches = lines(join(prior, 'events.jsonl'))
  assert.equal(events.length, tasks.length)
  assert.equal(branches.length, tasks.length * 2)
  const { verifyDocs } = await import('./fix_docs_score.mjs')
  const { dataset } = await import('./fix_tasks.mjs')
  const { comparison } = await import('./behavior_score.mjs')
  const data = dataset(dataPath)
  assert.equal(digest(blind(data)), frozen.input)
  const cwd = realpathSync.native('results/fix-docs164')
  assert.equal(hash(join(cwd, 'node_modules/js-md5/src/md5.js')), 'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const rows = [], summary = {}, stops = {}
  for (const task of tasks) {
    const { index, selected } = task
    const event = events[index]
    const sample = data[index]
    assert(verifyDocs(cwd, sample, sample.prompt + sample.canonical_solution))
    stops[event.stop] = (stops[event.stop] ?? 0) + 1
    const cache = new Map()
    const pass = code => {
      if (!code) return false
      if (!cache.has(code)) cache.set(code, verifyDocs(cwd, sample, code))
      return cache.get(code)
    }
    const record = (arm, code, tokens) => {
      const delivered = pass(code)
      rows.push({ id: sample.task_id, arm, delivered })
      const totals = summary[arm] ??= { delivered: 0, tokens: 0, count: 0 }
      totals.delivered += Number(delivered)
      totals.tokens += tokens
      totals.count++
    }
    record('operator', event.candidate, 0)
    for (const arm of frozen.arms) {
      const matches = branches.filter(row => row.index === index && row.arm === arm)
      if (arm !== 'base') assert.equal(matches.length, 1)
      const branch = matches[0]
      const picked = branch?.result.steps.find(step => step.hash && step.hash === branch.result.selected) ?? selected
      const cost = calls => calls.reduce((total, call) => total + call.tokens, 0)
      const baseTokens = cost(task.costs)
      const extra = cost(branch?.calls ?? [])
      record(arm, picked?.code, baseTokens + extra)
      record(arm + '+local', event.candidate ?? picked?.code, baseTokens + (event.candidate ? 0 : extra))
    }
  }
  const comparisons = frozen.arms.map(arm => comparison(rows, arm + '+local', arm))
  comparisons.push(comparison(rows, 'evidence+local', 'base'), comparison(rows, 'resample+local', 'base'))
  save(file('report'), { seal, summary, stops, attempts: events.reduce((sum, item) => sum + (item.attempts?.length ?? 0), 0),
    comparisons, rows })
  console.table(summary)
  console.log(stops, comparisons)
}

if (import.meta.main) {
  const [stage, ...args] = process.argv.slice(2)
  if (stage === 'run') await run(...args)
  else if (stage === 'score') await score(...args)
  else throw Error('Choose run or score')
}
