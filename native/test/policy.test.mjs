import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checked, Budget, route, claim, localPath } from '../policy.mjs'
import { realpathSync } from 'node:fs'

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
