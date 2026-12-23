import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { checked, Budget, route, claim, localPath, modelReadable } from '../policy.mjs'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../plugin.mjs'

const init = () => ({ calls: 0, peak: 0, tokens: 0, cached: 0 })
async function drain(stream) {
  for await (const chunk of stream) assert.equal(chunk.type, 'usage')
}

test('a queued cancellation releases no extra slot and no request', async () => {
  const stats = init()
  const budget = new Budget({ parallel: 1, calls: 3 }, stats, () => {})
  const start = Promise.withResolvers()
  const stop = Promise.withResolvers()
  async function *request() {
    start.resolve()
    await stop.promise
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 1 } }
  }
  const first = drain(budget.stream({}, request, true))
  await start.promise
  const controller = new AbortController()
  const cancelled = drain(budget.stream({ signal: controller.signal }, request, false))
  const last = drain(budget.stream({}, request, false))
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(budget.active, 1)
  stop.resolve()
  await Promise.all([first, last])
  assert.equal(budget.active, 0)
  assert.deepEqual(stats, { calls: 2, peak: 1, tokens: 12, cached: 2 })
  await assert.rejects(drain(budget.stream({}, request, true)), /exhausted/)
  await drain(budget.stream({}, request, false))
  await assert.rejects(drain(budget.stream({}, request, false)), /exhausted/)
})

test('a failed stream is charged and releases its slot', async () => {
  const stats = init()
  const budget = new Budget({}, stats, () => {})
  await assert.rejects(drain(budget.stream({}, () => { throw Error('transport') }, false)), /transport/)
  assert.equal(budget.active, 0)
  assert.equal(stats.calls, 1)
})

test('only explicit terminal check results can pass', () => {
  const valid = { exitCode: 0, aborted: false, timedOut: false }
  assert.equal(checked({ isError: false, value: valid }), 'passed')
  for (const delta of [{ timedOut: true }, { aborted: true }, { exitCode: null }, { exitCode: -1 }]) {
    assert.equal(checked({ isError: false, value: { ...valid, ...delta } }), 'unknown')
  }
  assert.equal(checked({ isError: true, value: valid }), 'unknown')
  assert.equal(checked({ isError: false, value: { exitCode: 0 } }), 'unknown')
})

test('claim races only retry stale revisions in the same run', async () => {
  const seen = []
  const board = {
    listTasks: () => ['foreign', 'taken', 'local'].map(id => ({ id, revision: 4, ready: true, status: 'pending' })),
    async updateTask(agent, request) {
      assert.equal(request.expectedRevision, 4)
      seen.push(request.taskId)
      if (request.taskId === 'taken') throw Object.assign(Error('race'), { code: 'TEAM_TASK_STALE_REVISION' })
      return request.taskId
    },
  }
  const ids = new Set(['taken', 'local'])
  assert.equal(await claim(board, {}, ids, new AbortController().signal), 'local')
  assert.deepEqual(seen, ['taken', 'local'])
  board.updateTask = async () => { throw Error('Permission denied') }
  await assert.rejects(claim(board, {}, ids, new AbortController().signal), /denied/)
})

test('routing respects cost, concurrent work and recursion limits', () => {
  const fixture = { available: 4, parallel: 2, tasks: 1, pending: 1, depth: 1, history: { tried: 0, passed: 0 } }
  assert.equal(route(fixture), 'split')
  assert.equal(route({ ...fixture, pending: 2 }), 'wait')
  assert.equal(route({ ...fixture, history: { tried: 5, passed: 0 } }), 'solve')
  assert.equal(route({ ...fixture, depth: 3 }), 'solve')
  assert.equal(route({ ...fixture, available: 1 }), 'solve')
})

test('paths are bounded by the canonical workspace', () => {
  const root = realpathSync.native(process.cwd())
  for (const path of ['..', '.git/config', '.env', '.env.local', '.git', '.env:stream']) {
    assert.throws(() => localPath(root, path))
  }
})

test('workspace aliases preserve valid files and still reject escapes', context => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rereact-policy-root-')))
  const alias = join(tmpdir(), 'rereact-policy-alias-' + randomUUID())
  const outside = join(tmpdir(), 'rereact-policy-outside-' + randomUUID())
  context.after(() => {
    rmSync(alias, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'file'), 'fixture')
  mkdirSync(outside)
  symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(localPath(alias, 'src/file'), 'src/file')
  assert.throws(() => localPath(alias, '../' + outside.split(/[\\/]/).at(-1)))
})

test('credential files inside the workspace are not shown to the model', context => {
  // localPath admits anything under the workspace root -- workspace.mjs needs
  // that to copy a repository that tracks a certificate. The model-facing
  // guard is narrower: same list the Python-side DSH host refuses.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rereact-policy-')))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['.ssh', '.aws', 'certs', 'src']) mkdirSync(join(root, dir))
  for (const file of ['server.key', 'certs/tls.pem', '.ssh/id_ed25519', '.aws/credentials',
    '.npmrc', 'secrets.json', 'cert.pfx', 'src/app.js', 'README.md']) {
    writeFileSync(join(root, file), 'x')
  }
  for (const file of ['server.key', 'certs/tls.pem', '.ssh/id_ed25519', '.aws/credentials',
    '.npmrc', 'secrets.json', 'cert.pfx']) {
    assert.throws(() => modelReadable(localPath(root, file)), file)
  }
  for (const file of ['src/app.js', 'README.md', '.']) {
    assert.doesNotThrow(() => modelReadable(localPath(root, file)), file)
  }
})

test('review filters protected search hits before DSH renders text and metadata', async context => {
  const root = realpathSync.native(mkdtempSync(join(process.cwd(), 'review-search-')))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = ['app.js', 'tls.pem', '.env'].map(file => join(root, file))
  for (const file of paths) writeFileSync(file, 'fixture')
  const hooks = {}
  const agent = { id: 'review', session: { header: {} }, ctx: { tools: { restrict() {} } } }
  apply({
    on(event, handler) { hooks[event] = handler },
    tools: { guard(handler) { hooks.guard = handler }, register() {} },
  }, { single: true })
  hooks['agent/created']({ agent })
  assert.match(hooks.guard({ agent, name: 'read', arguments: { file_path: paths[1] } }), /Credential/)
  for (const name of ['grep', 'glob']) {
    const exec = { name, agent, arguments: { path: root } }
    assert.equal(hooks.guard(exec), undefined)
    const field = name === 'grep' ? 'matches' : 'paths'
    const entries = name === 'grep' ? paths.map(path => ({ path, text: 'fixture' })) : paths
    const result = await hooks['tools/execute'](exec, async () => ({
      isError: false, value: { [field]: entries }, content: ['unfiltered'], meta: { paths },
    }))
    assert.deepEqual(result, { isError: false, value: { [field]: entries.slice(0, 1) } })
  }
})
