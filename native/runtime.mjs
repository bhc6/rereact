import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { policyMessages, project } from './scaling.mjs'
import { recursiveView } from './recursive.mjs'
import { textOf } from './window.mjs'
import { checkedStream, recoveryPlan, recoveryRequest, sourcePlan } from './recovery.mjs'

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
  constructor(llm, backing, { selectEvidence, onTrace, reviewMode } = {}) {
    super()
    if (!backing?.model || !backing.provider || backing.provider === 'rereact') throw Error('Invalid backing model')
    this.llm = llm
    this.backing = backing
    this.selectEvidence = selectEvidence
    this.onTrace = onTrace
    this.reviewMode = reviewMode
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
    const collect = async (prompt, active, maxTokens) => {
      const input = { ...this.backing, system, signal: active, maxTokens,
        messages: [...policyMessages(messages), { role: 'user', content: [{ type: 'text', text: prompt }] }] }
      let text = ''
      for await (const chunk of this.llm.stream(input)) {
        active?.throwIfAborted()
        if (chunk.type === 'text-delta') text += chunk.text
        if (chunk.type === 'usage') usage = addUsage(usage, chunk.usage)
        if (chunk.type === 'finish') return chunk.reason.kind === 'stop' ? text : ''
      }
      return ''
    }
    const select = prompt => collect(prompt, signal, 128)
    const view = await project(messages, { selectEvidence: this.selectEvidence, select, signal, parallel: true })
    signal?.throwIfAborted()
    let plan = recoveryPlan(messages, direct.tools, direct.toolChoice, view.repeats, 'auto', { cap: direct.maxTokens })
    let request = { ...direct, messages: view.messages }
    if (view.stalled) request = recoveryRequest(request, undefined, true)
    let canRetry = !this.selectEvidence && !view.stalled && !!this.llm.resolveModelInfo
    for (;;) {
      let overflow
      try {
        for await (const chunk of checkedStream(this.llm, request, plan,
          extra => { usage = addUsage(usage, extra) }, view.stalled ? { ...direct, messages: view.messages } : request)) {
          if (canRetry && chunk.type === 'finish' && chunk.reason.kind === 'error' &&
              chunk.reason.failure?.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
            overflow = chunk
            break
          }
          canRetry = false
          if (usage && chunk.type === 'usage') {
            yield { type: 'usage', usage: addUsage(usage, chunk.usage) }
            usage = undefined
          } else {
            if (usage && chunk.type === 'finish') yield { type: 'usage', usage }
            yield chunk
          }
        }
        if (!overflow) return
      } catch (error) {
        if (!canRetry || error.code !== CONTEXT_WINDOW_EXCEEDED_CODE) throw error
        overflow = error
      }
      canRetry = false
      signal?.throwIfAborted()
      try {
        const info = await this.llm.resolveModelInfo(this.backing.provider, this.backing.model, signal)
        const window = info.context?.contextWindow
        if (!Number.isSafeInteger(window) || window < 4096) throw Error('Unknown context window')
        const count = text => Buffer.byteLength(text)
        const reserve = 1024 + count(JSON.stringify(system ?? '')) +
          policyMessages(messages).reduce((sum, item) => sum + count(textOf(item)), 0)
        const expanded = await recursiveView(messages, {
          count, window, reserve, signal, parallel: true,
          reviewMode: this.reviewMode, infer: (prompt, active, limit = 192) => collect(prompt, active, limit),
        })
        signal?.throwIfAborted()
        request.messages = expanded.messages
        this.onTrace?.(expanded.trace)
        if (!direct.tools?.length && !this.reviewMode)
          plan = sourcePlan(messages, expanded.trace, { count, window, reserve, signal, onTrace: this.onTrace })
      } catch (error) {
        signal?.throwIfAborted()
        if (error.message !== 'Local context window exceeded') throw error
        if (overflow.type === 'finish') { yield overflow; return }
        throw overflow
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
