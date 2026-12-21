import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { panel, routeFor, apply } from '../web.mjs'
import { modelPlan } from '../models.mjs'

function config(context) {
  const dir = mkdtempSync(join(tmpdir(), 'rr-web-'))
  const root = join(dir, 'repository')
  mkdirSync(root)
  context.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return { root, home: join(dir, 'runs'), calls: 9, parallel: 2, model: 'fixture' }
}

test('DSH requires the owner, matching origin and explicit request headers', async context => {
  await assert.rejects(apply({ webServer: { host: '0.0.0.0' } }), /loopback/)
  const service = panel(config(context), async () => { throw Error('provider details') })
  let kind = 'owner'
  const route = routeFor(service, { getOrigin: () => origin })
  assert.equal(route.auth, 'required')
  assert.equal(route.kind, 'exact')
  const server = createServer((req, res) => route.handler(req, res, { principal: { kind } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  context.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.address().port
  const headers = { 'X-ReReAct': '1', Origin: origin, 'Content-Type': 'application/json' }
  const request = options => fetch(origin + route.path, { headers, ...options })
  assert.equal((await request({ headers: {} })).status, 403)
  kind = 'guest'
  assert.equal((await request()).status, 403)
  kind = 'owner'
  assert.equal((await request({ headers: { ...headers, Origin: 'https://other.invalid' } })).status, 403)
  assert.equal((await request({ method: 'POST', headers: { 'X-ReReAct': '1' } })).status, 403)
  assert.equal((await request({ method: 'DELETE' })).status, 405)
  assert.equal((await request({ method: 'POST', body: 'x'.repeat(65537) })).status, 413)
  for (const key of ['root', 'env', 'model', 'check', 'editable']) {
    const body = JSON.stringify({ action: 'start', task: 'inspect', [key]: 'other' })
    assert.equal((await request({ method: 'POST', body })).status, 400)
  }
  const response = await request()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const result = await request({ method: 'POST', body: JSON.stringify({ action: 'start', task: 'inspect' }) })
  assert.equal(result.status, 200)
  await setImmediate()
  const state = await (await request()).json()
  assert.equal(state.current.status, 'failed')
  assert.ok(!JSON.stringify(state).includes('provider details'))
})

test('the launcher owns budgets, resume identity, edit scope and the verification command', async context => {
  const options = config(context)
  const session = 'session-' + randomUUID()
  const seen = []
  const start = { action: 'start', task: 'inspect' }
  const run = async ({ values }) => {
    seen.push(values)
    return { result: { status: 'read-only', session, text: 'done' } }
  }
  const service = panel(options, run)
  for (const extra of [{ write: true }, { calls: 10 }, { parallel: 3 }, { calls: true },
    { write: 'false' }, { parallel: 0 }, { task: ' ' }, { resume: session }]) {
    assert.throws(() => service.change({ ...start, ...extra }), /invalid|Expected integer/)
  }
  const id = service.change(start)
  assert.throws(() => service.change(start), /invalid/)
  await setImmediate()
  assert.ok(!JSON.stringify(service.snapshot(id)).includes(session))
  const writer = panel({ ...options, check: 'private-command', editable: ['answer.cjs'] }, run)
  assert.throws(() => writer.change({ ...start, resume: id, write: true }), /invalid/)
  writer.change({ ...start, resume: id })
  await setImmediate()
  assert.equal(seen[1].resume, session)
  assert.deepEqual(seen[1].edit, [])
  assert.equal(seen[1].check, undefined)
  const saved = writer.change({ ...start, write: true })
  await setImmediate()
  assert.equal(seen[2].check, 'private-command')
  assert.ok(!JSON.stringify(writer.snapshot(saved)).includes('private-command'))
  const other = join(options.home, '..', 'another')
  mkdirSync(other)
  assert.deepEqual(panel({ ...options, root: other }, run).snapshot().history, [])
})

test('review selection binds the provider, model and endpoint through resume', async context => {
  const env = { QWEN_TOKEN_PLAN_API_KEY: 'private', OPENROUTER_API_KEY: 'other',
    QWEN_TOKEN_PLAN_BASE_URL: 'https://example.org/v1' }
  const options = { ...config(context), plan: modelPlan({}, env) }
  const calls = []
  const run = async ({ values }) => {
    calls.push(values)
    return { result: { status: 'read-only', session: 'session-' + randomUUID(), text: 'done' } }
  }
  const service = panel(options, run)
  const start = { action: 'start', task: 'inspect', choice: 'qwen-token-plan/qwen3.6-flash' }
  assert.throws(() => service.change({ ...start, choice: 'unknown/model' }), /invalid/)
  const resume = service.change(start)
  await setImmediate()
  assert.deepEqual(calls[0].plan.selection, { provider: 'qwen-token-plan', model: 'qwen3.6-flash' })
  assert.deepEqual(Object.keys(calls[0].plan.providers), ['qwen-token-plan'])
  assert.doesNotMatch(JSON.stringify(service.snapshot()), /example\.org|private|API_KEY/)
  assert.throws(() => service.change({ ...start, resume, choice: 'openrouter/openai/gpt-4o-mini' }), /invalid/)
  const moved = panel({ ...options, plan: modelPlan({}, { ...env, QWEN_TOKEN_PLAN_BASE_URL: 'https://other.test' }) }, run)
  assert.equal(moved.snapshot(resume).current.canResume, false)
  assert.equal(service.snapshot(resume).current.canResume, true)
  assert.throws(() => moved.change({ ...start, resume }), /invalid/)
  service.change({ action: 'start', task: 'continue', resume })
  await setImmediate()
  assert.deepEqual(calls[1].plan.selection, calls[0].plan.selection)
})

test('cancel, shutdown and interrupted history cannot turn late replies into successful runs', async context => {
  const options = config(context)
  const run = async ({ signal }) => {
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return { result: { status: 'read-only', text: 'late' } }
  }
  const service = panel(options, run)
  const start = { action: 'start', task: 'inspect' }
  const id = service.change(start)
  assert.equal(panel(options, run).snapshot().current.status, 'interrupted')
  assert.throws(() => service.change({ action: 'cancel', id: randomUUID() }), /unknown/)
  service.change({ action: 'cancel', id })
  await setImmediate()
  assert.equal(service.snapshot().current.status, 'canceled')
  service.change(start)
  await service.close()
  assert.equal(service.snapshot().current.status, 'canceled')
  assert.equal(service.snapshot().busy, undefined)
  assert.equal(panel(options, run).snapshot().history.length, 2)
})
