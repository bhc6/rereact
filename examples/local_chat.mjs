import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function localChat(runtime, weights) {
  const loader = createRequire(resolve(runtime, 'package.json'))
  const { getLlama, LlamaChatSession, LlamaLogLevel } =
    await import(pathToFileURL(loader.resolve('node-llama-cpp')))
  const gpu = process.env.REREACT_GPU ?? 'vulkan'
  const llama = await getLlama({ gpu, build: 'never', skipDownload: true, logLevel: LlamaLogLevel.error })
  if (llama.gpu !== gpu) throw Error('Requested GPU unavailable')
  const model = await llama.loadModel({ modelPath: resolve(weights), gpuLayers: 'max' })
  const context = await model.createContext({ contextSize: 32768, batchSize: 512, sequences: 1 })
  const sequence = context.getSequence()
  let busy = false
  async function respond(request, response, signal) {
    if (busy) throw Error('Only one local inference at a time')
    busy = true
    let session
    try {
      const tools = request.tools.map(tool => tool.function)
      const finish = { name: 'finish', parameters: { type: 'object', required: ['text'],
        properties: { text: { type: 'string' } } } }
      const grammar = await llama.createGrammarForJsonSchema({ oneOf: [...tools, finish].map(tool => {
        const required = tool.parameters.required ?? []
        const properties = Object.fromEntries(required.map(name => [name, tool.parameters.properties[name]]))
        return { type: 'object', properties: { name: { const: tool.name },
          arguments: { type: 'object', properties,
            additionalProperties: Object.keys(tool.parameters.properties ?? {}).length > required.length } } }
      }) })
      const history = request.messages.map(message => {
        const text = Array.isArray(message.content) ? message.content.map(item => item.text).join('\n') : message.content
        return message.role + ' ' + (text ?? '') + (message.tool_calls ?? []).map(call =>
          JSON.stringify({ name: call.function.name, arguments: JSON.parse(call.function.arguments) })).join('\n')
      }).join('\n')
      const system = 'Choose the next action in a coding session. Return a JSON object with name and arguments. '
        + 'Call an available tool using its parameters or use finish with {"text":"your final answer"}. '
        + 'Do not claim an edit or a test succeeded without seeing the tool result.'
      const prompt = 'Available tools for this step\n' + JSON.stringify(tools) + '\nSession\n' + history
        + '\nChoose the next action now. /no_think'
      if (model.tokenize(prompt).length + 1152 > sequence.contextSize) throw Error('Local context exceeded')
      await sequence.clearHistory()
      session = new LlamaChatSession({ contextSequence: sequence, systemPrompt: system,
        contextShift: { strategy: () => { throw Error('Local context exceeded') } } })
      const before = sequence.tokenMeter.getState()
      const answer = await session.prompt(prompt, { grammar, temperature: 0, maxTokens: 768, signal })
      const { usedInputTokens, usedOutputTokens } = sequence.tokenMeter.diff(before)
      const action = JSON.parse(answer)
      const finished = action.name === 'finish'
      const delta = finished ? { content: String(action.arguments.text ?? '') }
        : { tool_calls: [{ index: 0, id: 'call-' + request.messages.length, type: 'function',
          function: { name: action.name, arguments: JSON.stringify(action.arguments) } }] }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const send = chunk => response.write('data: ' + JSON.stringify({ id: 'local', model: request.model,
        object: 'chat.completion.chunk', created: 1, ...chunk }) + '\n\n')
      send({ choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: finished ? 'stop' : 'tool_calls' }] })
      send({ choices: [], usage: { prompt_tokens: usedInputTokens, completion_tokens: usedOutputTokens,
        total_tokens: usedInputTokens + usedOutputTokens } })
      response.end('data: [DONE]\n\n')
    } finally {
      session?.dispose({ disposeSequence: false })
      busy = false
    }
  }
  return { respond, async close() {
    await context.dispose()
    await model.dispose()
    await llama.dispose()
  } }
}
