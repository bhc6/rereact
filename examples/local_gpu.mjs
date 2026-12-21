import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'

const [runtime, modelPath, size = '2048'] = process.argv.slice(2)
const requireRuntime = createRequire(resolve(runtime, 'package.json'))
const { getLlama, LlamaChatSession, LlamaLogLevel } =
  await import(pathToFileURL(requireRuntime.resolve('node-llama-cpp')))
const gpu = process.env.REREACT_GPU ?? 'vulkan'
if (!['cuda', 'vulkan'].includes(gpu)) throw Error('Expected cuda or vulkan')
const llama = await getLlama({ gpu, build: 'never', skipDownload: true, logLevel: LlamaLogLevel.error })
if (llama.gpu !== gpu) throw Error('GPU backend required')
const model = await llama.loadModel({ modelPath, gpuLayers: 'max' })
const contextSize = Number(size)
if (![2048, 32768].includes(contextSize)) throw Error('Unsupported context size')
const context = await model.createContext({ contextSize, batchSize: contextSize > 2048 ? 512 : 128, sequences: 1 })
const sequence = context.getSequence()
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const grammar = {}
if (process.argv[5] === 'structured') {
  const quote = { type: 'string', maxLength: 180 }
  grammar.answer = await llama.createGrammarForJsonSchema({
    type: 'object', properties: { answer: { enum: ['A', 'B', 'C', 'D'] }, quote },
  })
  grammar.extract = await llama.createGrammarForJsonSchema({
    type: 'object', properties: { quotes: { type: 'array', items: quote, maxItems: 3 } },
  })
}

try {
  send({ gpu: llama.gpu, layers: model.gpuLayers, context: sequence.contextSize })
  for await (const line of createInterface({ input: process.stdin })) {
    const { prompt, system, maxTokens = 96 } = JSON.parse(line)
    const text = prompt + '\n/no_think'
    if (model.tokenize(text).length + maxTokens + 128 > sequence.contextSize) {
      send({ error: 'context' })
      continue
    }
    await sequence.clearHistory()
    const session = new LlamaChatSession({ contextSequence: sequence, systemPrompt: system,
      contextShift: { strategy: () => { throw Error('context') } } })
    const before = sequence.tokenMeter.getState()
    try {
      const answer = await session.prompt(text, {
        grammar: prompt.startsWith('Extract up to') ? grammar.extract : grammar.answer,
        temperature: 0, maxTokens, signal: AbortSignal.timeout(contextSize > 2048 ? 180000 : 30000),
      })
      const { usedInputTokens, usedOutputTokens } = sequence.tokenMeter.diff(before)
      send({ text: answer, input: usedInputTokens, output: usedOutputTokens })
    } catch (error) {
      if (error.message !== 'context') throw error
      send({ error: 'context' })
    } finally {
      session.dispose({ disposeSequence: false })
    }
  }
} finally {
  await context.dispose()
  await model.dispose()
  await llama.dispose()
}
