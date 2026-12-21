import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'

const input = text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const relay = text => createUserMessage({
  source: { kind: 'rereact-evidence', form: 'relay' },
  content: [{ type: 'text', text }],
})

class Fixture extends LlmAdapter {
  requests = []
  started = Promise.withResolvers()
  resume = Promise.withResolvers()

  async *stream({ messages }) {
    this.requests.push(JSON.stringify(messages))
    if (this.requests.length === 1) {
      this.started.resolve()
      await this.resume.promise
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function withLoop(run) {
  const ctx = new Context()
  const adapter = new Fixture()
  const failures = []
  const steps = []
  const handles = []
  async function create(sessionId) {
    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fixture', model: 'offline' },
    })
    handles.push(handle)
    return handle.agent
  }
  try {
    await mountAgentLoopTestDependencies(ctx)
    ctx.llm.registerAdapter(['fixture'], adapter)
    ctx.on('agent/pre-step', async ({ turn, step }, next) => {
      steps.push([turn, step])
      return next()
    })
    ctx.on('agent/error', ({ error }) => {
      adapter.started.reject(error)
      failures.push(error)
    })
    await mountAgentLoopTestHarness(ctx)
    const agent = await create('contract')
    await run({ ctx, adapter, agent, create, steps })
    assert.deepEqual(failures, [])
  } finally {
    adapter.resume.resolve()
    for (const handle of handles) await handle.dispose()
    await ctx.fiber.dispose()
  }
}

const options = { timeout: 5000 }

test('the stock loop owns the only factory', options, () =>
  withLoop(async ({ ctx, agent }) => {
    assert.throws(() => ctx.agents.setFactory({}), /already registered/)
    assert.equal(ctx.agents.get(agent.id), agent)
  }))

test('an in-flight request stays unchanged and the next step receives the evidence', options, () =>
  withLoop(async ({ adapter, agent, steps }) => {
    agent.followup(input('review'))
    await adapter.started.promise
    agent.inject(relay('evidence-123'))
    adapter.resume.resolve()
    await agent.whenIdle()
    assert.deepEqual(steps, [[1, 1], [1, 2]])
    assert.equal(adapter.requests.length, 2)
    assert.doesNotMatch(adapter.requests[0], /evidence-123/)
    assert.match(adapter.requests[1], /evidence-123/)
    assert.equal(agent.inbox.hasPending, false)
  }))

test('inject queues without waking an idle session or disclosing to another session', options, () =>
  withLoop(async ({ adapter, agent, create }) => {
    const other = await create('other')
    agent.inject(relay('scoped-fact'))
    assert.equal(agent.status, 'idle')
    assert.equal(agent.inbox.hasPending, true)
    adapter.resume.resolve()
    other.followup(input('unrelated task'))
    await other.whenIdle()
    assert.doesNotMatch(adapter.requests[0], /scoped-fact/)
    agent.followup(input('review'))
    await agent.whenIdle()
    assert.match(adapter.requests[1], /scoped-fact/)
  }))

test('a verifier can request one more step before turn closure', options, () =>
  withLoop(async ({ ctx, adapter, agent, steps }) => {
    let checks = 0
    ctx.on('agent/turn-stopping', ({ agent: subject }) => {
      if (subject === agent && ++checks === 1) agent.steer(relay('check-failed'))
    })
    adapter.resume.resolve()
    agent.followup(input('fix'))
    await agent.whenIdle()
    assert.equal(checks, 2)
    assert.deepEqual(steps, [[1, 1], [1, 2]])
    assert.match(adapter.requests[1], /check-failed/)
  }))

test('cancellation discards unclaimed evidence and leaves the next turn usable', options, () =>
  withLoop(async ({ adapter, agent }) => {
    agent.followup(input('review'))
    await adapter.started.promise
    agent.inject(relay('discard-me'))
    agent.cancel({ kind: 'user' })
    adapter.resume.resolve()
    await agent.whenIdle()
    assert.equal(agent.inbox.hasPending, false)
    assert.equal(agent.status, 'idle')
    agent.followup(input('fresh request'))
    await agent.whenIdle()
    assert.equal(adapter.requests.length, 2)
    assert.doesNotMatch(adapter.requests[1], /discard-me/)
  }))

test('pre-step rejection prevents a model call', options, () =>
  withLoop(async ({ ctx, adapter, agent }) => {
    ctx.on('agent/pre-step', async ({ agent: subject }, next) =>
      subject === agent ? { kind: 'reject' } : next())
    adapter.resume.resolve()
    agent.followup(input('over budget'))
    await agent.whenIdle()
    assert.equal(adapter.requests.length, 0)
  }))
