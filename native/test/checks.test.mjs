import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { workspaceVerifier } from '../checks.mjs'
import { transfer } from '../workspace.mjs'
import { learnPairedPolicy, rankByPolicy, Continuations } from '../continuation.mjs'
import { generalStep } from '../general.mjs'

test('batch verification uses original offsets, a single reviewable patch and reversible transfer', async context => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rr-batch-')))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  const before = ['one\r\ntwo\r\nthree\r\n', 'original\n']
  const after = ['A\r\nB\r\ntwo\r\nC\r\n', 'changed\n']
  const paths = ['module', 'caller']
  const contents = cwd => paths.map(path => readFileSync(join(cwd, path), 'utf8'))
  paths.forEach((path, index) => writeFileSync(join(root, path), before[index]))
  git('add', ...paths)
  const calls = []
  const verify = workspaceVerifier({ root, editable: paths, checks: [cwd => {
    const values = contents(cwd)
    calls.push(values)
    return { status: values.every((value, index) => value === after[index]) ? 'pass' : 'fail' }
  }] })
  const changes = [{ path: 'module', offset: 3, source: 'three', candidate: 'C' },
    { path: 'module', source: 'one', candidate: 'A\nB' },
    { path: 'caller', source: 'original', candidate: 'changed', complete: true }]
  assert.equal((await verify({ ...changes[0], anchor: 'e' })).status, 'fail')
  assert.equal((await verify({ ...changes[0], anchor: 'absent' })).status, 'unknown')
  for (const invalid of [[], [...changes, changes[1]], [...changes, { ...changes[0], path: 'other' }],
    [changes[0], { ...changes[2], source: 'stale' }]]) {
    assert.equal((await verify.review(invalid)).status, 'unknown')
    assert.deepEqual(contents(root), before)
  }
  assert.equal(calls.length, 0)
  assert.deepEqual(await verify(changes), { status: 'pass' })
  const result = await verify.review(changes)
  assert.equal(result.status, 'pass')
  context.after(() => rmSync(result.directory, { recursive: true, force: true }))
  assert.deepEqual(calls, [after, before, after])
  assert.deepEqual(contents(root), before)
  transfer(root, result.directory, false)
  assert.deepEqual(contents(root), after)
  transfer(root, result.directory, true)
  assert.deepEqual(contents(root), before)
})

test('checks see only the copied edit and reject stale windows, disallowed files and inconclusive results', async context => {
  const root = mkdtempSync(join(tmpdir(), 'rr-test-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root })
  git('init', '-q')
  writeFileSync(join(root, 'file'), 'one\r\ntwo\r\n')
  git('add', 'file')
  const candidate = { path: 'file', source: 'two', candidate: 'changed', offset: 2, complete: false }
  let copy
  const verify = workspaceVerifier({ root, editable: ['file'], checks: [cwd => {
    copy = cwd
    if (readFileSync(join(cwd, 'file'), 'utf8') !== 'one\r\nchanged\r\n') return { status: 'fail' }
    return { status: 'pass' }
  }] })
  assert.equal((await verify(candidate)).status, 'pass')
  assert(!existsSync(copy))
  assert.equal(readFileSync(join(root, 'file'), 'utf8'), 'one\r\ntwo\r\n')
  for (const change of [{ source: 'stale' }, { path: '../file' }, { complete: true }])
    assert.equal((await verify({ ...candidate, ...change })).status, 'unknown')
  await assert.rejects(verify(candidate, AbortSignal.abort()))
  const unknown = workspaceVerifier({ root, editable: ['file'], checks: [() => undefined] })
  assert.equal((await unknown(candidate)).status, 'unknown')
})

test('development outcomes rank generic features without granting extra actions', () => {
  const pairs = Array.from({ length: 8 }, (_, index) => ({
    id: String(index).padStart(64, '0'), reason: 'failed', split: 'development',
    direct: { passed: false, tokens: 12, features: ['action:grep'] },
    recursive: { passed: true, tokens: 22, features: ['action:read'] } }))
  const policy = learnPairedPolicy(pairs)
  assert.deepEqual(rankByPolicy(['grep', 'read'], policy, action => 'action:' + action), ['read', 'grep'])
  assert.equal(policy.failed, 2)
  for (const change of [{ split: 'test' }, { oracle: true }, { diagnostic: true }])
    assert.throws(() => learnPairedPolicy([{ ...pairs[0], ...change }]))
})

test('unfinished edits require new evidence, disjoint branch views and no false completion', async () => {
  const tools = ['read', 'edit'].map(name => ({ function: { name } }))
  const messages = [{ role: 'user', content: 'Fix the issue in this project.' }]
  for (const id of ['one', 'two']) messages.push(
    { role: 'assistant', tool_calls: [{ id, function: { name: 'read', arguments: JSON.stringify({ path: id }) } }] },
    { role: 'tool', tool_call_id: id, content: id })
  const calls = [], events = []
  const answer = await generalStep({ messages, tools }, async request => {
    calls.push(request.messages.filter(message => message.role === 'tool').map(message => message.content))
    return { content: ['Done', 'first observation', 'second observation', 'Done'][calls.length - 1] }
  }, AbortSignal.timeout(2000), event => events.push(event), undefined, { continuations: new Continuations() })
  assert.match(answer.content, /no edit/)
  assert.deepEqual(calls, [['one', 'two'], ['one'], ['two'], ['one', 'two']])
  assert.equal(events.at(-1).state.observations.length, 2)
})
