import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { textRepair } from '../native/repair.mjs'
import { sealed } from './fix_compare.mjs'
import { blind, hash, lines, sampling, seed, weightHash } from './fix_docs.mjs'
import { firstPrompt, inputHash } from './fix_docs_native.mjs'
import { verifyDocs } from './fix_docs_score.mjs'
import { paired } from './fix_score.mjs'
import { dataset, revision, sha } from './fix_tasks.mjs'

export async function predictions(directory, model, tasks, dsh, historical) {
  const { audit, protocol, events } = sealed(directory)
  assert.equal(protocol.input, inputHash)
  assert.equal(protocol.weights, weightHash)
  if (historical) assert.deepEqual(audit, historical)
  else if (!dsh) assert.equal(protocol.runner, hash(new URL('./pi_docs.mjs', import.meta.url)))
  assert.deepEqual(protocol.sampling, sampling)
  assert.equal(dsh ? protocol.backend ?? 'rereact-local' : protocol.model, model)
  if (!dsh) assert.equal(protocol.count, tasks.length)
  const answers = []
  const sessions = new Set()
  for (const [index, { source }] of tasks.entries()) {
    const event = events[index]
    const prompt = await firstPrompt(source)
    assert.equal(event.index, index)
    assert.equal(event.prompt, digest(prompt))
    assert.equal(event.seed, seed(index))
    const calls = event.calls ?? (dsh && model === 'rereact-local' ? 1 : 0)
    assert(event.request && calls > 0)
    const file = join(directory, index + '.jsonl')
    assert.equal(event.transcript, hash(file))
    const stream = lines(file)
    if (dsh) {
      const session = stream.find(item => item.type === 'session')?.sessionId
      assert(session && !sessions.has(session))
      sessions.add(session)
      assert(!stream.some(item => item.type === 'tool_call'))
      const final = stream.find(item => item.type === 'final')
      const completed = event.status === 0 && final?.reason?.kind === 'completed'
      const code = (await textRepair(source, async () => ({ content: completed ? final.text : '' }), new AbortController().signal)).first
      const tokens = stream.reduce((sum, item) => sum + (item.phase === 'step_end' ? item.usage.totalTokens : 0), 0)
      answers.push({ code, completed, calls, transcript: event.transcript, tokens })
      continue
    }
    assert(!stream.some(item => item.type === 'tool_execution_start'))
    const messages = stream.find(item => item.type === 'agent_end')?.messages
    assert.equal(messages.filter(item => item.role === 'user').length, 1)
    assert(messages.find(item => item.role === 'user').content.some(item => item.text?.includes(prompt)))
    const final = messages.at(-1)
    assert.equal(final.role, 'assistant')
    assert.equal(final.model, model)
    const completed = event.status === 0 && final.stopReason === 'stop'
    const content = completed ? final.content.filter(item => item.type === 'text').map(item => item.text).join('') : ''
    const code = (await textRepair(source, async () => ({ content }), new AbortController().signal)).first
    answers.push({ code, completed, calls: event.calls, transcript: event.transcript, tokens: final.usage.totalTokens })
  }
  return { audit, protocol, answers }
}

if (import.meta.main) {
  const [base, native, enhanced, dataFile, report, mode] = process.argv.slice(2)
  assert(mode === undefined || mode === '--dsh')
  const dsh = mode === '--dsh'
  const cwd = realpathSync.native(base)
  const input = join(cwd, 'input.jsonl')
  assert.equal(hash(input), inputHash)
  assert.equal(hash(join(cwd, 'node_modules/js-md5/src/md5.js')), 'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const tasks = lines(input)
  const arms = { native: await predictions(native, 'rereact-local', tasks, dsh), rereact: await predictions(enhanced, 'rereact', tasks, dsh) }
  for (const key of dsh ? ['dsh', 'model', 'node'] : ['pi', 'lock', 'node']) assert.equal(arms.native.protocol[key], arms.rereact.protocol[key])
  const data = dataset(dataFile)
  assert.equal(digest(blind(data)), inputHash)
  const rows = []
  for (const [index, item] of data.entries()) {
    assert(verifyDocs(cwd, item, item.prompt + item.canonical_solution))
    assert(!verifyDocs(cwd, item, tasks[index].source))
    const row = { id: item.task_id }
    for (const [arm, run] of Object.entries(arms)) {
      const { code, ...trace } = run.answers[index]
      row[arm] = { ...trace, candidate: digest(code), passed: trace.completed && verifyDocs(cwd, item, code) }
    }
    rows.push(row)
  }
  const summary = Object.keys(arms).map(arm => {
    const total = key => rows.reduce((sum, row) => sum + Number(row[arm][key]), 0)
    return { arm, passed: total('passed'), completed: total('completed'), calls: total('calls'), tokens: total('tokens') }
  })
  const comparison = paired(rows.flatMap(row => Object.keys(arms).map(arm =>
    ({ id: row.id, arm, delivered: row[arm].passed }))), 'rereact', 'native')
  save(report, { revision, sha, n: rows.length, scorer: hash(new URL(import.meta.url)),
    protocols: Object.fromEntries(Object.entries(arms).map(([arm, { protocol, audit }]) => [arm, { protocol, audit }])),
    summary, comparison, rows })
  console.table(summary)
  console.log(comparison)
}
