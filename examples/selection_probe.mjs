import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { localHistory } from '../native/local.mjs'

export async function withModel(fn) {
  const loader = createRequire(resolve('results/local-llm/package.json'))
  const lib = await import(pathToFileURL(loader.resolve('node-llama-cpp')))
  const llama = await lib.getLlama({gpu:'vulkan',build:'never',skipDownload:true,logLevel:lib.LlamaLogLevel.error})
  let model, context
  try {
    if (llama.gpu !== 'vulkan') throw Error('Vulkan required')
    model = await llama.loadModel({modelPath:resolve('results/local-llm/Qwen3-0.6B-Q8_0.gguf'),gpuLayers:'max'})
    context = await model.createContext({contextSize:32768,batchSize:512,sequences:1})
    const seq = context.getSequence()
    const grammar = await llama.createGrammar({grammar:'root ::= [A-B]'})
    const original = seq.evaluate.bind(seq)
    let trace
    seq.evaluate = async function* (tokens, opts) {
      const entry = {input:[...tokens], output:[]}
      trace.push(entry)
      const it = original(tokens, opts)
      try {
        let next = await it.next()
        while (!next.done) {
          entry.output.push(next.value)
          const feedback = yield next.value
          next = await it.next(feedback)
        }
      } finally { await it.return() }
    }
    async function chat(content, constrained, seed) {
      trace = []
      const start = performance.now()
      await seq.clearHistory()
      const before = seq.tokenMeter.getState()
      const session = new lib.LlamaChat({contextSequence:seq})
      try {
        const answer = await session.generateResponse(localHistory([{role:'user',content}]), {
          grammar:constrained ? grammar : undefined, temperature:0, seed, maxTokens:192,
          budgets:{thoughtTokens:0}, signal:AbortSignal.timeout(90000)})
        const usage = seq.tokenMeter.diff(before)
        return {reply:answer.response.trim(),stop:answer.metadata.stopReason === 'maxTokens'?'length':'stop',
          trace, usage, ms:Math.round(performance.now()-start)}
      } finally { session.dispose({disposeSequence:false}) }
    }
    await fn({chat,seq,model,grammar,lib})
  } finally { await context?.dispose(); await model?.dispose(); await llama.dispose() }
}

if (import.meta.main) await withModel(async ({chat,model}) => {
  for (const mode of [false,true]) {
    const c = await chat('Choose a color. A) Red B) Car. Reply with only the option letter. /no_think', mode, 123)
    console.log(JSON.stringify(c), c.trace.map(x=>[model.detokenize(x.input,true),model.detokenize(x.output,true)]))
  }
})
