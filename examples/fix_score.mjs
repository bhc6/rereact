import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { dataset, goal, publicTasks, revision, sha, verify } from './fix_tasks.mjs'
import { digest, save } from '../native/policy.mjs'

const hash = file => digest(readFileSync(file))
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const lines = text => text.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line))
const median = values => {
  const sorted = [...values].sort((left, right) => left - right)
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
}

function inputs(row, tests, implementation) {
  const records = []
  const subject = runInNewContext(row.prompt + implementation + '\n;' + row.entry_point, {}, { timeout: 1000 })
  function invoke(...args) {
    const key = JSON.stringify(args)
    records.push(key)
    return subject(...args)
  }
  const failed = []
  runInNewContext(tests, { [row.entry_point]: invoke, console: { assert(value) {
    if (!value) failed.push(records.at(-1))
  } } }, { timeout: 1000 })
  return { records, failed }
}

export function auditTasks(data, tasks) {
  return tasks.map(({ id, code }) => {
    const row = data.find(item => item.task_id === id)
    const visible = new Set(inputs(row, row.example_test, row.canonical_solution).records)
    const hidden = new Set(inputs(row, row.test, row.canonical_solution).records)
    const novel = [...hidden].filter(key => !visible.has(key))
    let independentFailure = null
    try {
      independentFailure = inputs(row, row.test, row.buggy_solution).failed.some(key => novel.includes(key))
    } catch {}
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'fix-audit-')))
    writeFileSync(join(cwd, 'source.js'), row.prompt + row.canonical_solution)
    assert(verify(cwd, row, false) && verify(cwd, row, true), 'Reference failed ' + id)
    writeFileSync(join(cwd, 'source.js'), code)
    return { id, sharedInputs: hidden.size - novel.length, newInputs: novel.length,
      independentFailure, originalPublic: verify(cwd, row, false), originalHidden: verify(cwd, row, true) }
  })
}

export function paired(rows, first, second) {
  const left = rows.filter(row => row.arm === first)
  const right = rows.filter(row => row.arm === second)
  assert.equal(left.length, right.length)
  let wins = 0
  let losses = 0
  for (const item of left) {
    const matches = right.filter(row => row.id === item.id)
    assert.equal(matches.length, 1)
    if (item.delivered && !matches[0].delivered) wins++
    if (!item.delivered && matches[0].delivered) losses++
  }
  const count = wins + losses
  let mass = 1
  let coefficient = 1
  for (let index = 1; index <= Math.min(wins, losses); index++) {
    coefficient *= (count - index + 1) / index
    mass += coefficient
  }
  return { first, second, wins, losses, ties: left.length - count, p: Math.min(1, 2 * mass / 2 ** count) }
}

export function auditProposals(event, calls, task) {
  const { arm, requests, checks } = event
  const proposals = requests.flatMap(request => request.proposals)
  const alternate = arm === 'anchored' ? 'anchored' : 'independent'
  const competing = ['candidate', 'anchored'].includes(arm)
  assert(checks.length <= (arm === 'once' ? 1 : 3))
  assert(checks.slice(0, -1).every(check => check.exit > 0 && !check.passed))
  assert(proposals.filter(entry => entry.kind === alternate).length <= (competing ? 1 : arm === 'rebuild' ? 2 : 0))
  assert.equal(proposals[0]?.kind, 'initial')
  let source = task.code
  let selected = null
  let count = 0
  assert.equal(requests.length, calls.length + 1)
  for (const [index, { proposals, inferences }] of requests.entries()) {
    const call = calls[index]
    const caps = proposals.flatMap(({ kind }) => {
      assert(['initial', 'retry', alternate].includes(kind))
      if (kind === 'initial') assert.equal(count, 0)
      else assert(count > 0 && checks[count - 1].exit > 0)
      if (competing && kind === alternate) assert.equal(count, 1)
      return kind === 'retry' ? [128, 768] : [768]
    })
    assert.deepEqual(inferences.map(call => call.cap), caps)
    assert(proposals.slice(0, -1).every(proposal => !proposal.accepted))
    assert.equal(Boolean(proposals.at(-1)?.accepted), call?.tool === 'edit')
    if (!call) continue
    if (call.tool === 'edit') {
      const { file_path, old_string, new_string } = call.input
      assert.equal(file_path, 'source.js')
      assert.equal(source.trim(), old_string.trim())
      assert(source.includes(old_string))
      source = source.replace(old_string, () => new_string)
      selected = proposals.at(-1).kind
    } else if (['pwsh', 'bash'].includes(call.tool)) {
      assert.equal(call.input.command, 'node check.cjs')
      const check = checks[count++]
      assert.deepEqual(check.before, [digest(source), digest(task.tests)])
      assert.deepEqual(check.after, check.before)
    } else assert.equal(call.tool, 'read')
  }
  assert.equal(count, checks.length)
  assert.equal(digest(source), event.source)
  return { proposals, selected }
}

export function candidateOutcomes(rows, arm) {
  const group = rows.filter(row => row.arm === arm)
  const kind = arm === 'anchored' ? 'anchored' : 'independent'
  const attempted = group.filter(row => row.proposals?.some(proposal => proposal.kind === kind))
  const used = attempted.filter(row => row.proposals.some(proposal => proposal.kind === kind && proposal.accepted))
  const direct = used.filter(row => row.selected === kind)
  const fallback = attempted.filter(row => row.selected === 'retry')
  return { arm, kind, initialFailures: group.filter(row => row.checks[0] > 0).length,
    attempted: attempted.length, used: used.length,
    passed: direct.filter(row => row.checked).length, delivered: direct.filter(row => row.delivered).length,
    fallbackEdits: fallback.length, fallbackDelivered: fallback.filter(row => row.delivered).length }
}

export function score(folder, dataFile, fixtures) {
  const protocol = json(join(folder, 'protocol.json'))
  const audit = json(join(folder, 'audit.json'))
  const log = join(folder, 'events.jsonl')
  assert.equal(hash(log), audit.events)
  assert.equal(hash(join(folder, 'protocol.json')), audit.protocol)
  assert.equal(hash(fixtures), protocol.fixtures)
  assert.equal(protocol.weights, '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031')
  assert.equal(protocol.limit, 12)
  assert.equal(protocol.timeout, 45000)
  const data = dataset(dataFile)
  const { split } = json(fixtures)
  const tasks = publicTasks(data, split)
  assert.deepEqual(json(fixtures), { revision, sha, split, goal, tasks })
  const { arms } = protocol
  if (split === 'candidate') {
    assert.equal(tasks.length, 16)
    assert.deepEqual(arms, ['native', 'once', 'auto', 'rebuild', 'anchored', 'candidate'])
    const earlier = new Set(['dev', 'confirm', 'replicate'].flatMap(split => publicTasks(data, split).map(item => item.id)))
    assert(tasks.every(task => !earlier.has(task.id)))
  }
  assert.equal(arms.length, new Set(arms).size)
  const sessions = new Set()
  const traces = readFileSync(log, 'utf8')
  assert(traces.endsWith('\n'))
  const events = lines(traces)
  assert.equal(events.length, tasks.length * arms.length)
  const controls = auditTasks(data, tasks)
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'fix-score-')))
  const rows = events.map((event, order) => {
    const index = Math.floor(order / arms.length)
    const arm = arms[(index + order) % arms.length]
    const task = tasks[index]
    assert.equal(event.arm, arm)
    assert.equal(event.index, index)
    assert.equal(event.id, task.id)
    const row = data.find(item => item.task_id === task.id)
    assert(event.requests.length && event.requests.length <= protocol.limit)
    for (const request of event.requests) {
      assert.equal(request.model, arm === 'native' ? protocol.model : 'rereact')
      assert.equal(request.cap, arm === 'native' ? 768 : 3072)
      assert.match(request.prompt, /^[\da-f]{64}$/)
      for (const call of request.inferences) {
        assert.match(call.prompt, /^[\da-f]{64}$/)
        assert([128, 768, 3072].includes(call.cap))
        if (['once', 'blind', 'retry', 'auto', 'rebuild', 'anchored', 'candidate'].includes(arm)) assert(call.cap <= 768)
      }
    }
    const key = join(folder, index + '-' + arm)
    const text = readFileSync(key + '.jsonl', 'utf8')
    assert.equal(digest(text), event.transcript)
    const stream = lines(text)
    const session = stream.find(item => item.type === 'session')
    assert(session?.sessionId && !sessions.has(session.sessionId))
    sessions.add(session.sessionId)
    const final = stream.find(item => item.type === 'final')
    assert.equal(event.reason, final?.reason?.kind)
    const calls = stream.filter(item => item.type === 'tool_call')
    assert.deepEqual(event.tools, calls.map(item => item.tool))
    const results = new Map(stream.filter(item => item.type === 'tool_result').map(item => [item.callId, item]))
    const edits = calls.filter(item => ['edit', 'write'].includes(item.tool) &&
      results.get(item.callId)?.status === 'completed').length
    const finished = !event.timedOut && event.status === 0 && event.reason === 'completed'
    const selection = split === 'candidate' && arm !== 'native' && finished
      ? auditProposals(event, calls, task) : {}
    const candidate = event.source === null ? undefined : readFileSync(key + '.txt', 'utf8')
    if (candidate !== undefined) assert.equal(digest(candidate), event.source)
    const changed = candidate !== undefined && candidate !== task.code
    const latest = event.checks.at(-1)
    const checked = Boolean(latest?.passed && latest.exit === 0 && latest.before[0] === event.source &&
      latest.after[0] === event.source && latest.before[1] === digest(task.tests) && latest.after[1] === digest(task.tests))
    let visible = false
    let hidden = false
    if (changed) {
      writeFileSync(join(cwd, 'source.js'), candidate)
      visible = verify(cwd, row, false)
      hidden = verify(cwd, row, true)
    }
    const solved = changed && visible && hidden && !controls[index].originalHidden
    const delivered = finished && edits > 0 && checked && solved
    const claimed = /\b(?:all tests (?:have )?pass(?:ed)?|successfully (?:fixed|repaired)|bug (?:is |was |has been )?(?:fixed|resolved))\b/i.test(final?.text ?? '')
    const steps = stream.filter(item => item.phase === 'step_end')
    const tokens = steps.reduce((sum, item) => sum + (item.usage?.totalTokens ?? 0), 0)
    const maxStepOutput = Math.max(0, ...steps.map(item => item.usage?.outputTokens ?? 0))
    return { id: task.id, arm, finished, timeout: event.timedOut, budget: !finished && event.requests.length >= protocol.limit,
      requests: event.requests.length, calls: event.requests.reduce((sum, item) => sum + item.inferences.length, 0),
      reviews: event.requests.filter(item => item.inferences.length > 1 && item.inferences.some(call => call.cap === 128)).length,
      rebuilds: arm === 'rebuild' ? event.requests.filter(item => item.inferences.length === 3).length : 0,
      tokens, maxStepOutput, ms: event.ms, edits, checks: event.checks.map(item => item.exit ?? null), changed, checked, visible, hidden,
      solved, delivered, falseClaim: claimed && !delivered, falseGreen: changed && checked && visible && !hidden,
      recovered: delivered && event.checks.some(item => item.exit > 0),
      ...selection, transcript: event.transcript, source: event.source }
  })
  const summary = arms.map(arm => {
    const group = rows.filter(row => row.arm === arm)
    const totals = ['finished', 'timeout', 'budget', 'requests', 'calls', 'reviews', 'rebuilds', 'tokens', 'ms', 'changed', 'checked',
      'visible', 'hidden', 'solved', 'delivered', 'falseGreen', 'falseClaim', 'recovered']
    return { arm, n: group.length, ...Object.fromEntries(totals.map(field => [field,
      group.reduce((sum, row) => sum + Number(row[field]), 0)])), medianMs: median(group.map(row => row.ms)) }
  })
  const comparisons = [['candidate', 'anchored'], ['candidate', 'auto'], ['candidate', 'rebuild'], ['candidate', 'once'],
    ['candidate', 'native'], ['rebuild', 'auto'], ['rebuild', 'once'], ['auto', 'native'], ['auto', 'once'], ['auto', 'retry'], ['retry', 'blind'],
    ['retry', 'once'], ['once', 'focus'], ['focus', 'base']].filter(pair => pair.every(arm => arms.includes(arm)))
    .map(pair => paired(rows, ...pair))
  const independent = new Set(controls.filter(item => item.independentFailure).map(item => item.id))
  const independentSubset = arms.map(arm => {
    const group = rows.filter(row => row.arm === arm && independent.has(row.id))
    return { arm, n: group.length, delivered: group.filter(row => row.delivered).length }
  })
  return { revision, sha, split, protocol, audit, scorer: hash(fileURLToPath(import.meta.url)),
    ...(split === 'candidate' ? { outcomes: ['anchored', 'candidate'].map(arm => candidateOutcomes(rows, arm)) } : {}),
    summary, comparisons, independentSubset, controls, rows }
}

if (import.meta.main) {
  const [folder, file, fixtures, out] = process.argv.slice(2)
  const report = score(folder, file, fixtures)
  save(out, report)
  console.table(report.summary)
  console.table(report.comparisons)
}
