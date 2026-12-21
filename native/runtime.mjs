import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { policyMessages, project } from './scaling.mjs'

export const name = 'rereact-runtime'
export const inject = ['llm']

function addUsage(previous, usage) {
  if (!previous) return usage
  const result = {}
  for (const key of new Set([...Object.keys(previous), ...Object.keys(usage)])) {
    if (key === 'totalTokens' && (previous[key] === undefined || usage[key] === undefined)) continue
    result[key] = (previous[key] ?? 0) + (usage[key] ?? 0)
  }
  return result
}

export class Runtime extends LlmAdapter {
  constructor(llm, backing, { selectEvidence } = {}) {
    super()
    if (!backing?.model || !backing.provider || backing.provider === 'rereact') throw Error('Invalid backing model')
    this.llm = llm
    this.backing = backing
    this.selectEvidence = selectEvidence
  }

  providerInfo() {
    return { id: 'rereact', name: 'ReReAct' }
  }

  providerRetryPolicy() {
    return this.llm.providerRetryPolicy(this.backing.provider)
  }

  imageRequestPricing() {
    return this.llm.imageRequestPricing(this.backing.provider, this.backing.model)
  }

  imageRequestTarget(provider, model, image) {
    return this.llm.imageRequestTarget(this.backing.provider, this.backing.model, image)
  }

  async listModels() {
    return [await this.resolveModel('rereact', 'rereact')]
  }

  async resolveModel(provider, model, signal) {
    if (provider !== 'rereact' || model !== 'rereact') throw Error('Unknown runtime model')
    const info = await this.llm.resolveModelInfo(this.backing.provider, this.backing.model, signal)
    return { ...info, id: model, provider, name: 'rereact (' + this.backing.model + ')' }
  }

  async *stream(options) {
    const { signal, messages, system } = options
    const direct = { ...options, ...this.backing }
    if (options.purpose) return yield* this.llm.stream(direct)
    let usage
    const select = async prompt => {
      const input = { ...this.backing, system, signal, maxTokens: 128,
        messages: [...policyMessages(messages), { role: 'user', content: [{ type: 'text', text: prompt }] }] }
      let text = ''
      for await (const chunk of this.llm.stream(input)) {
        signal?.throwIfAborted()
        if (chunk.type === 'text-delta') text += chunk.text
        if (chunk.type === 'usage') usage = addUsage(usage, chunk.usage)
        if (chunk.type === 'finish' && chunk.reason.kind !== 'stop') return ''
      }
      return text
    }
    const view = await project(messages, { selectEvidence: this.selectEvidence, select, signal, parallel: true })
    signal?.throwIfAborted()
    const request = { ...direct, messages: view.messages }
    if (view.stalled) {
      request.tools = []
      delete request.toolHistory
      request.messages = [...view.messages, { role: 'user', content: [{ type: 'text',
        text: 'Repeated tool calls made no progress. Report the observed evidence and any remaining blocker without claiming unverified work.' }] }]
    }
    let pending = usage
    for await (const chunk of this.llm.stream(request)) {
      if (pending && chunk.type === 'usage') {
        yield { type: 'usage', usage: addUsage(pending, chunk.usage) }
        pending = undefined
      } else {
        if (pending && chunk.type === 'finish') yield { type: 'usage', usage: pending }
        yield chunk
      }
    }
  }
}

export function apply(ctx, { backing, selectEvidence }) {
  const runtime = new Runtime(ctx.llm, backing, { selectEvidence })
  let registered = false
  function register() {
    if (registered || !ctx.llm.listProviders().some(item => item.id === backing.provider)) return
    registered = true
    ctx.llm.registerAdapter(['rereact'], runtime)
  }
  ctx.on('llm/adapters-updated', register)
  register()
}
