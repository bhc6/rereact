import { Continuations } from './continuation.mjs'
import { automatic, sendCompletion, serial } from './local.mjs'
import { endpointUrl } from './models.mjs'

export function upstreamChat(env, model, options = {}) {
  const endpoint = endpointUrl(env.REREACT_BASE_URL).replace(/\/$/, '') + '/chat/completions'
  const key = env.REREACT_API_KEY?.trim()
  if (!key || key === env.REREACT_SERVE_KEY) throw Error('Set a distinct upstream REREACT_API_KEY')
  const continuations = new Continuations()
  const queue = serial(async (request, response, signal, settings) => {
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    let missing = false
    const events = []
    let trace
    const infer = async input => {
      signal.throwIfAborted()
      const body = { model, messages: input.messages, temperature: input.temperature ?? 0,
        max_tokens: input.max_completion_tokens ?? input.max_tokens ?? 768,
        top_p: input.top_p, seed: input.seed, stop: input.stop }
      if (input.tools?.length && input.tool_choice !== 'none') {
        body.tools = input.tools.map(({ type, function: fn }) => ({ type, function: fn }))
        body.tool_choice = 'auto'
      }
      const encoded = JSON.stringify(body)
      if (options.window && Buffer.byteLength(encoded) > options.window)
        throw Error('Local context window exceeded')
      const upstream = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: encoded,
      })
      if (!upstream.ok) {
        await upstream.body?.cancel()
        throw Error('Upstream request failed')
      }
      const data = await upstream.json()
      for (const field of Object.keys(usage)) {
        const count = data.usage?.[field]
        if (!Number.isSafeInteger(count) || count < 0) missing = true
        else usage[field] += count
      }
      const choice = data.choices?.[0]
      const content = choice?.message?.content ?? ''
      if (typeof content !== 'string') throw Error('Expected a text reply')
      if (choice?.finish_reason === 'length') return { content, truncated: true }
      if (!['stop', 'tool_calls'].includes(choice?.finish_reason)) throw Error('Incomplete response')
      const calls = (choice.message.tool_calls ?? []).map(call => {
        const fn = call.function
        if (call.type !== 'function' || !body.tools?.some(item => item.function.name === fn.name))
          throw Error('Tool unavailable')
        const params = JSON.parse(fn.arguments)
        if (!params || typeof params !== 'object' || Array.isArray(params)) throw Error('Invalid tool arguments')
        return { functionName: fn.name, params }
      })
      if (Boolean(calls.length) !== (choice.finish_reason === 'tool_calls')) throw Error('Incomplete tool call')
      return { content, calls }
    }
    const result = await automatic(request, infer, signal, text => Buffer.byteLength(text),
      { ...options, continuations, zeroDomain: true, onReasoning: event => events.push(event),
        onTrace: value => { trace = value } })
    signal.throwIfAborted()
    return sendCompletion(request, response, result, missing ? undefined : usage, settings, continuations,
      { trace, reasoning: events.length ? events : undefined })
  })
  return { models: ['rereact'], respond: queue.run, close: queue.drain }
}
