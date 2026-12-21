import { randomUUID } from 'node:crypto'

import { Inbox, agentEvents } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'

const content = text => [{ type: 'text', text }]
const append = { surfaceOp: 'append' }

export function rereactFactory(runtime, execute) {
  return {
    async createAgent(owner, options) {
      const { sessionId, meta, agentOptions, setup, signal } = options
      signal?.throwIfAborted()
      const session = runtime.sessions.prepare(sessionId, { meta })
      const agent = new CodingAgent(runtime, session, agentOptions, execute)
      let unregister, leave, disposal
      const dispose = () => disposal ??= (async () => {
        agent.cancel({ kind: 'disposed' })
        await agent.whenIdle()
        unregister?.()
        leave?.()
        await agent.scope.dispose()
      })()
      try {
        const prepared = await setup?.(agent.ctx)
        signal?.throwIfAborted()
        prepared?.commit()
        leave = agent.ctx.sessions.enter(session)
        unregister = runtime.agents.enter(agent, owner.agent)
        agent.ctx.sessions.announce(session)
        runtime.agents.announce(agent)
        agent.events.emit('agent/session-start', { source: 'startup' })
        return { agent, dispose }
      } catch (error) {
        await dispose()
        throw error
      }
    },
    async resume() {
      throw new Error('ReReAct sessions are in memory only')
    },
  }
}

class CodingAgent {
  constructor(owner, session, options = {}, execute) {
    this.id = session.id
    this.session = session
    this.options = options
    this.execute = execute
    this.scope = createScope(owner, this)
    this.ctx = this.scope.ctx.extend({ agent: this })
    this.events = agentEvents(owner, this)
    this.inbox = new Inbox(session, {
      inserted: message => this.events.emit('agent/inbox/inserted', { message }),
      discarded: message => this.events.emit('agent/inbox/discarded', { message }),
      claimed: (message, turn) => this.events.emit('agent/inbox/claimed', { message, turn }),
    })
    this.turn = 0
    this.step = 0
    this.deferred = new Map()
    this.active = new Set()
  }

  get status() { return this.step ? 'running' : 'idle' }
  get position() { return { turn: this.turn, step: this.step } }

  send(message, target, wakeup) {
    this.inbox.append(target, message)
    if (!wakeup || this.step) return
    this.done = Promise.withResolvers()
    this.abort = new AbortController()
    this.session.append('turn/start', { turn: ++this.turn })
    this.openStep()
    this.events.emit('agent/status', { status: this.status })
  }

  followup(message) { this.send(message, 'next-turn', true) }
  steer(message) { this.send(message, 'next-step', true) }
  inject(message) { this.send(message, 'next-step', false) }

  async whenIdle() {
    await this.done?.promise
    await Promise.allSettled(this.active)
  }

  async runMaintenance(job) {
    if (this.step || this.active.size) throw new Error('Agent is busy')
    this.abort = new AbortController()
    const work = this.ctx.agents.withInitiator(this, () => job(this.abort.signal))
    this.active.add(work)
    try {
      return await work
    } finally {
      this.active.delete(work)
    }
  }

  openStep() {
    const messages = this.inbox.claim(this.step ? 'next-step' : 'next-turn', this.turn)
    this.step++
    this.session.append('step/start', this.position)
    for (const message of messages) this.session.append('user/message', message, append)
    return messages.map(message => message.content[0].text)
  }

  start(task) {
    if (this.step) throw new Error('Turn already active')
    this.followup(createUserMessage({ source: { kind: 'user' }, content: content(task) }))
    return this.session.deriveMessages().at(-1).content[0].text
  }

  answer({ text, calls, model }) {
    if (!this.step || this.calls) throw new Error('No open model request')
    const blocks = calls.map(call => ({
      type: 'tool-call', id: randomUUID(), name: call.name, arguments: JSON.stringify(call.arguments),
    }))
    const message = createAssistantMessage({
      source: { provider: 'rereact', model },
      content: [...(text ? content(text) : []), ...blocks],
    })
    this.session.append('assistant/message', { ...this.position, message }, append)
    this.calls = new Map()
    for (const block of blocks) {
      const { id: callId, name, arguments: raw } = block
      const { seq } = this.session.append('tool/call', { ...this.position, callId, name, arguments: raw })
      this.calls.set(callId, { seq, callId, name, args: JSON.parse(raw) })
    }
    return [...this.calls.keys()]
  }

  async dispatch(id) {
    const entry = this.calls?.get(id) ?? this.deferred.get(id)
    if (!entry || entry.started) throw new Error('Unknown or reused call id')
    if (this.deferred.size && entry.args.command !== 'view') throw new Error('Views still pending')
    entry.started = true
    const work = this.ctx.agents.withInitiator(this, () => this.execute(this, entry, this.abort.signal))
    this.active.add(work)
    try {
      entry.result = await work
      if (this.deferred.has(id)) this.relay(entry)
      return entry.result
    } finally {
      this.active.delete(work)
    }
  }

  relay({ callId, args, result }) {
    this.inject(createUserMessage({
      source: { kind: 'plugin', plugin: 'rereact', form: 'relay' },
      content: content(JSON.stringify({ callId, path: args.path, ...result })),
    }))
  }

  closeStep(pending = []) {
    for (const entry of this.calls?.values() ?? []) {
      const { seq, callId, result } = entry
      const deferred = pending.includes(callId)
      if (deferred) this.deferred.set(callId, entry)
      const text = deferred ? 'View pending' : result?.text ?? 'Skipped by scheduler'
      const message = createToolResultMessage({
        callId, content: content(text), isError: !deferred && !result?.ok,
      })
      this.session.append('tool/result', {
        ...this.position, message, meta: { deferred, version: deferred ? null : result?.version ?? null },
      }, { ...append, sourceEventSeqs: [seq] })
    }
    this.calls = undefined
    this.session.append('step/end', this.position)
  }

  advance({ pending = [], delivered = [], feedback = '', check }) {
    if (!this.calls) throw new Error('Missing model reply')
    this.closeStep(pending)
    if (check) this.session.append('rereact/check', check)
    for (const callId of delivered) {
      const entry = this.deferred.get(callId)
      if (!entry?.result) throw new Error('Missing deferred view')
      this.deferred.delete(callId)
    }
    if (feedback) this.inject(createUserMessage({
      source: { kind: 'plugin', plugin: 'rereact', form: 'instructions' }, content: content(feedback),
    }))
    const messages = this.openStep()
    for (const callId of pending) {
      const entry = this.deferred.get(callId)
      if (entry?.result) this.relay(entry)
    }
    return messages
  }

  finish(reason, check) {
    if (!this.step) return
    if (reason.kind === 'completed' && (this.deferred.size || this.active.size || this.calls?.size)) {
      throw new Error('Cannot finish with outstanding actions')
    }
    this.closeStep()
    if (check) this.session.append('rereact/check', check)
    this.session.append('turn/end', { turn: this.turn, reason })
    this.deferred.clear()
    this.step = 0
    this.done.resolve()
    this.events.emit('agent/status', { status: this.status })
  }

  cancel(cause, { keepInbox = false } = {}) {
    this.abort?.abort(cause)
    if (!keepInbox) this.inbox.clear()
    this.finish({ kind: 'aborted', reason: cause })
  }
}
