import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'

const [runtime, modelPath] = process.argv.slice(2)
const requireRuntime = createRequire(resolve(runtime, 'package.json'))
const { getLlama, LlamaChatSession, LlamaLogLevel } =
  await import(pathToFileURL(requireRuntime.resolve('node-llama-cpp')))
const gpu = process.env.REREACT_GPU ?? 'vulkan'
if (!['cuda', 'vulkan'].includes(gpu)) throw Error('Expected cuda or vulkan')
const llama = await getLlama({ gpu, build: 'never', skipDownload: true, logLevel: LlamaLogLevel.error })
if (llama.gpu !== gpu) throw Error('GPU backend required')
const model = await llama.loadModel({ modelPath, gpuLayers: 'max' })
const context = await model.createContext({ contextSize: 2048, batchSize: 128, sequences: 1 })
const sequence = context.getSequence()
const send = value => process.stdout.write(JSON.stringify(value) + '\n')

try {
  send({ gpu: llama.gpu, layers: model.gpuLayers, context: sequence.contextSize })
  for await (const line of createInterface({ input: process.stdin })) {
    const { prompt, system } = JSON.parse(line)
    await sequence.clearHistory()
    const session = new LlamaChatSession({ contextSequence: sequence, systemPrompt: system })
    try {
      const text = await session.prompt(prompt + '\n/no_think', {
        temperature: 0, maxTokens: 96, signal: AbortSignal.timeout(30000),
      })
      send({ text })
    } finally {
      session.dispose({ disposeSequence: false })
    }
  }
} finally {
  await context.dispose()
  await model.dispose()
  await llama.dispose()
}
