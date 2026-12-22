import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { textRepair } from '../native/repair.mjs'
import { sealed } from './fix_compare.mjs'
import { blind, hash, lines, seed } from './fix_docs.mjs'
import { model, nativeSources } from './fix_docs_native.mjs'
import { verifyDocs } from './fix_docs_score.mjs'
import { protocol, trial } from './fix_feedback.mjs'
import { paired } from './fix_score.mjs'
import { dataset, revision, sha } from './fix_tasks.mjs'

const arms = ['native', 'first', 'independent', 'legacy', 'feedback']
const extra = new Set(['diagnose', 'feedback'])

export async function replayFeedback(source, event, index) {
  assert.equal(event.index, index)
  let cursor = 0
  const result = await trial(index, source, async (mode, prompt, expectedSeed) => {
    const turn = event.turns[cursor++]
    assert.equal(turn.mode, mode)
    assert.equal(turn.prompt, digest(prompt))
    assert.equal(turn.seed, expectedSeed)
    assert(turn.usage.completion_tokens <= 768)
    assert.equal(turn.usage.total_tokens, turn.usage.prompt_tokens + turn.usage.completion_tokens)
    return turn.answer
  }, new AbortController().signal)
  assert.equal(cursor, event.turns.length)
  assert.deepEqual(result, event.result)
  return result
}

async function score(base, run, host, file) {
  const experiment = sealed(run)
  const native = sealed(host)
  const { runtime, ...config } = experiment.protocol
  assert.deepEqual(config, protocol())
  assert.deepEqual(native.protocol.sources, nativeSources())
  assert.equal(native.protocol.model, model)
  for (const key of ['input', 'weights', 'sampling', 'node']) assert.deepEqual(native.protocol[key], config[key])
  const cwd = realpathSync.native(base)
  assert.equal(hash(join(cwd, 'input.jsonl')), config.input)
  assert.equal(hash(join(cwd, 'node_modules/js-md5/src/md5.js')),
    'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const sessions = new Set()
  const tasks = lines(join(cwd, 'input.jsonl'))
  assert.equal(tasks.length, 164)
  const predictions = []
  for (const [index, { source }] of tasks.entries()) {
    const event = experiment.events[index]
    const { trace, ...answers } = await replayFeedback(source, event, index)
    const entry = native.events[index]
    assert.equal(entry.index, index)
    assert.equal(entry.seed, seed(index))
    assert.equal(entry.prompt, event.turns[0].prompt)
    const transcript = join(host, index + '.jsonl')
    assert.equal(entry.transcript, hash(transcript))
    const stream = lines(transcript)
    assert(!stream.some(item => item.type === 'tool_call'))
    const session = stream.find(item => item.type === 'session')?.sessionId
    assert(session && !sessions.has(session))
    sessions.add(session)
    const final = stream.find(item => item.type === 'final')
    const completed = entry.status === 0 && final?.reason?.kind === 'completed'
    const hostAnswer = await textRepair(source, async () => ({ content: completed ? final.text : '' }), new AbortController().signal)
    answers.native = hostAnswer.first
    const nativeTokens = stream.reduce((sum, item) => sum + (item.phase === 'step_end' ? item.usage.totalTokens : 0), 0)
    const costs = { native: { calls: 1, tokens: nativeTokens } }
    for (const [arm, turns] of Object.entries({
      first: event.turns.slice(0, 1), independent: event.turns.filter(turn => ['first', 'rewrite'].includes(turn.mode)),
      legacy: event.turns.filter(turn => !extra.has(turn.mode)), feedback: event.turns,
    })) costs[arm] = { calls: turns.length, tokens: turns.reduce((sum, turn) => sum + turn.usage.total_tokens, 0) }
    predictions.push({ source, answers, trace, costs, completed, modes: event.turns.map(turn => turn.mode) })
  }
  const data = dataset(file)
  assert.equal(digest(blind(data)), config.input)
  const rows = []
  for (const [index, item] of data.entries()) {
    const { source, answers, trace, costs, completed, modes } = predictions[index]
    const cache = new Map()
    const passed = code => {
      if (!cache.has(code)) cache.set(code, verifyDocs(cwd, item, code))
      return cache.get(code)
    }
    assert(passed(item.prompt + item.canonical_solution), 'Reference failed at ' + index)
    assert(!passed(source), 'Original passed at ' + index)
    const results = Object.fromEntries(arms.map(arm => [arm,
      { ...costs[arm], passed: passed(answers[arm]), candidate: digest(answers[arm]) }]))
    rows.push({ id: item.task_id, completed, modes, trace, results })
  }
  const summary = arms.map(arm => {
    const totals = field => rows.reduce((sum, row) => sum + Number(row.results[arm][field]), 0)
    return { arm, passed: totals('passed'), calls: totals('calls'), tokens: totals('tokens') }
  })
  const deliveries = rows.flatMap(row => arms.map(arm => ({ id: row.id, arm, delivered: row.results[arm].passed })))
  const comparisons = ['legacy', 'independent', 'native'].map(arm => paired(deliveries, 'feedback', arm))
  return { n: rows.length, revision, sha, protocol: experiment.protocol, nativeProtocol: native.protocol,
    audit: experiment.audit, nativeAudit: native.audit, scorer: hash(new URL(import.meta.url)),
    verifier: hash(new URL('./fix_docs_score.mjs', import.meta.url)), summary, comparisons, rows }
}

if (import.meta.main) {
  const [base, run, host, data, out] = process.argv.slice(2)
  const report = await score(base, run, host, data)
  save(out, report)
  console.table(report.summary)
  console.table(report.comparisons)
}
