import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { documentedCalls } from '../native/example-repair.mjs'
import { check, compare, inputs, sealed } from './fix_compare.mjs'
import { blind, hash } from './fix_docs.mjs'
import { verifyDocs } from './fix_docs_score.mjs'
import { paired } from './fix_score.mjs'
import { dataset, revision, sha } from './fix_tasks.mjs'

const arms = ['native', 'host', 'first', 'resample', 'independent', 'refined']
const sum = (items, metric) => items.reduce((total, item) => total + metric(item), 0)

export async function replayComparison(task, event) {
  assert.equal(task.index, event.index)
  let cursor = 0
  const result = await compare(task, async (mode, prompt, seed) => {
    const turn = event.turns[cursor++]
    assert.equal(turn.mode, mode)
    assert.equal(turn.prompt, digest(prompt))
    assert.equal(turn.seed, seed)
    assert(turn.usage.completion_tokens <= 768)
    assert.equal(turn.usage.total_tokens, turn.usage.prompt_tokens + turn.usage.completion_tokens)
    return turn.answer
  }, new AbortController().signal)
  assert.equal(cursor, event.turns.length)
  assert.deepEqual(result, event.result)
  return result
}

export function usage(task, event) {
  const [first] = task.previous.turns
  const byMode = (...names) => event.turns.filter(turn => names.includes(turn.mode))
  const native = { usage: { total_tokens: task.nativeTokens }, ms: task.nativeMs }
  const paths = {
    native: [native], host: [native, ...byMode('host')], first: [first],
    resample: [first, ...byMode('resample')], independent: task.previous.turns,
    refined: [...task.previous.turns, ...byMode('independent', 'correct')],
  }
  assert.equal(paths.independent.length, paths.resample.length)
  const verifyMs = Math.max(0, event.ms - sum(event.turns, turn => turn.ms))
  return Object.fromEntries(arms.map(arm => [arm, {
    calls: paths[arm].length, tokens: sum(paths[arm], turn => turn.usage.total_tokens),
    ms: sum(paths[arm], turn => turn.ms) + (arm === 'refined' ? verifyMs : 0),
  }]))
}

async function score(base, native, out, dataFile) {
  const { tasks, protocol } = inputs(base, native)
  const experiment = sealed(out)
  assert.deepEqual(experiment.protocol, protocol)
  const data = dataset(dataFile)
  assert.equal(digest(blind(data)), protocol.input)
  const cwd = realpathSync.native(base)
  assert.equal(hash(join(cwd, 'node_modules/js-md5/src/md5.js')),
    'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const rows = []
  for (const task of tasks) {
    const event = experiment.events[task.index]
    const item = data[task.index]
    const { refined, ...answers } = await replayComparison(task, event)
    const { selected, ...trace } = refined
    answers.refined = selected
    const reference = item.prompt + item.canonical_solution
    const cache = new Map()
    function passed(code) {
      if (!cache.has(code)) cache.set(code, verifyDocs(cwd, item, code))
      return cache.get(code)
    }
    assert(passed(reference), 'Broken reference ' + item.task_id)
    assert(!passed(task.source), 'Original passed ' + item.task_id)
    const spec = documentedCalls(task.source)
    const referenceMatches = spec ? check(spec.name, reference, spec.examples)?.every(Boolean) ?? null : null
    const costs = usage(task, event)
    rows.push({ id: item.task_id, completed: task.complete, referenceMatches, trace,
      results: Object.fromEntries(arms.map(arm => [arm, { ...costs[arm], passed: passed(answers[arm]),
        candidate: digest(answers[arm]) }])) })
  }
  const summary = arms.map(arm => {
    const entries = rows.map(row => row.results[arm])
    return { arm, passed: sum(entries, item => Number(item.passed)), calls: sum(entries, item => item.calls),
      tokens: sum(entries, item => item.tokens), ms: sum(entries, item => item.ms) }
  })
  const deliveries = rows.flatMap(row => arms.map(arm => ({ id: row.id, arm, delivered: row.results[arm].passed })))
  const comparisons = [['independent', 'resample'], ['refined', 'independent'], ['host', 'native'],
    ['independent', 'native'], ['refined', 'native'], ['native', 'first']].map(pair => paired(deliveries, ...pair))
  return { protocol, audit: experiment.audit, revision, sha, scorer: hash(new URL(import.meta.url)),
    verifier: hash(new URL('./fix_docs_score.mjs', import.meta.url)), n: rows.length, summary, comparisons, rows }
}

if (import.meta.main) {
  const [base, native, out, dataFile, report] = process.argv.slice(2)
  const result = await score(base, native, out, dataFile)
  save(report, result)
  console.table(result.summary)
  console.table(result.comparisons)
}
