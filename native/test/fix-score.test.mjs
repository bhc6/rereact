import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publicTasks, verify } from '../../examples/fix_tasks.mjs'
import { auditProposals, auditTasks, candidateOutcomes, paired } from '../../examples/fix_score.mjs'
import { digest } from '../policy.mjs'
import { blind, seed } from '../../examples/fix_docs.mjs'
import { replay, verifyDocs } from '../../examples/fix_docs_score.mjs'
import { textRepair } from '../repair.mjs'

const row = {
  task_id: 'javascript-example', entry_point: 'increase', prompt: 'const increase = value => ',
  buggy_solution: 'value', canonical_solution: '1 + value',
  example_test: 'console.assert(increase(0) === 1)',
  test: 'console.assert(increase(0) === 1)\nconsole.assert(increase(30) === 31)',
  bug_type: 'private-bug', failure_symptoms: 'private-trace',
}

test('public fixtures exclude the reference, diagnostic labels and private assertions', () => {
  const [task] = publicTasks([row], 'dev')
  assert.deepEqual(Object.keys(task).sort(), ['code', 'id', 'tests'])
  for (const secret of ['1 + value', 'increase(30)', 'private-bug', 'private-trace'])
    assert(!JSON.stringify(task).includes(secret))
  assert.match(task.tests, /increase\(0\)/)
  const [result] = auditTasks([row], [task])
  assert.deepEqual(result, { id: row.task_id, sharedInputs: 1, newInputs: 1,
    independentFailure: true, originalPublic: false, originalHidden: false })
})

test('docs-only inputs have no test fields, and replay detects changed prompts or an extra call', async () => {
  const source = row.prompt + row.buggy_solution
  assert.deepEqual(JSON.parse(blind([row])), { source })
  const turns = []
  const result = await textRepair(source, async prompt => {
    const answer = { content: row.prompt + row.canonical_solution }
    turns.push({ answer, prompt: digest(prompt), seed: seed(0) })
    return answer
  }, new AbortController().signal)
  const event = { index: 0, turns, result }
  await replay(source, event, 0)
  await assert.rejects(replay(source + ' altered', event, 0))
  await assert.rejects(replay(source, { ...event, turns: [...turns, ...turns] }, 0))
})

test('docs-only scoring runs the independent suite and rejects missing assertions', () => {
  const cwd = process.cwd()
  const solution = row.prompt + row.canonical_solution
  assert.equal(verifyDocs(cwd, row, solution), true)
  assert.equal(verifyDocs(cwd, row, row.prompt + '1'), false)
  assert.equal(verifyDocs(cwd, { ...row, test: '' }, solution), false)
  assert.equal(verifyDocs(cwd, { ...row, test: 'console.assert(increase(1) === helper(1))' },
    'const helper = x => x + 1\n' + solution), true)
})

test('evaluation fails closed on a false assertion, a public-only fix, empty suites or corrupt code', context => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'trial-verifier-')))
  context.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }))
  const put = text => writeFileSync(join(cwd, 'source.js'), text)
  put(row.prompt + '1')
  assert.equal(verify(cwd, row, false), true)
  assert.equal(verify(cwd, row, true), false)
  put(row.prompt + row.canonical_solution)
  assert.equal(verify(cwd, { ...row, test: '' }, true), false)
  put('throw Error("failed to import")')
  assert.equal(verify(cwd, row, true), false)
})

test('paired comparisons use matched ids and retain ties, including double failures', () => {
  const rows = Array.from({ length: 8 }, (_, id) => [
    { id, arm: 'first', delivered: id < 6 }, { id, arm: 'second', delivered: false },
  ]).flat()
  assert.deepEqual(paired(rows, 'first', 'second'), { first: 'first', second: 'second',
    wins: 6, losses: 0, ties: 2, p: 0.03125 })
  assert.throws(() => paired(rows.slice(1), 'first', 'second'))
  assert.throws(() => paired([...rows.slice(0, -1), rows[1]], 'first', 'second'))
})

test('candidate samples are disjoint from all previous samples', () => {
  const data = Array.from({ length: 60 }, (_, index) => ({ ...row, task_id: 'js-' + index }))
  const groups = ['dev', 'confirm', 'replicate', 'candidate'].map(split => publicTasks(data, split))
  assert.deepEqual(groups.map(group => group.length), [4, 16, 16, 16])
  assert.equal(new Set(groups.flat().map(task => task.id)).size, 52)
})

test('a fallback repair is not credited to the failed alternative', () => {
  const rows = [
    { arm: 'candidate', checks: [1, 1, 0], proposals: [{ kind: 'independent', accepted: true }],
      selected: 'retry', checked: true, delivered: true },
    { arm: 'candidate', checks: [1, 0], proposals: [{ kind: 'independent', accepted: true }],
      selected: 'independent', checked: true, delivered: false },
    { arm: 'candidate', checks: [0], selected: 'initial', checked: true, delivered: true },
  ]
  assert.deepEqual(candidateOutcomes(rows, 'candidate'), { arm: 'candidate', kind: 'independent',
    initialFailures: 2, attempted: 2, used: 2, passed: 1, delivered: 0, fallbackEdits: 1, fallbackDelivered: 1 })
})

test('replay links accepted proposals to exact edits, check versions and final source', () => {
  const [task] = publicTasks([row], 'dev')
  const fixed = row.prompt + row.canonical_solution
  const check = source => [digest(source), digest(task.tests)]
  const invoke = (kind, accepted) => kind
    ? { proposals: [{ kind, accepted }], inferences: [{ cap: 768 }] }
    : { proposals: [], inferences: [] }
  const shell = { tool: 'pwsh', input: { command: 'node check.cjs' } }
  const calls = [{ tool: 'read' }, shell, { tool: 'read' },
    { tool: 'edit', input: { file_path: 'source.js', old_string: task.code, new_string: fixed } }, shell]
  const event = { arm: 'candidate', source: digest(fixed),
    requests: [invoke(), invoke('initial', false), invoke(), invoke('independent', true), invoke(), invoke()],
    checks: [{ exit: 1, passed: false, before: check(task.code), after: check(task.code) },
      { exit: 0, passed: true, before: check(fixed), after: check(fixed) }] }
  assert.equal(auditProposals(event, calls, task).selected, 'independent')
  for (const tamper of [
    record => { record.source = digest(task.code) },
    record => { record.checks[0].passed = true },
    record => { record.checks[1].before = check(task.code) },
    record => { record.requests[3].proposals[0].kind = 'anchored' },
    record => { record.requests[3].proposals[0].accepted = false },
    record => { record.requests.at(-1).inferences.push({ cap: 768 }) },
  ]) {
    const record = structuredClone(event)
    tamper(record)
    assert.throws(() => auditProposals(record, calls, task))
  }
})
