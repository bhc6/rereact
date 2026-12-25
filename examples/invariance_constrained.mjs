import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { digest } from '../native/policy.mjs'
import { localHistory } from '../native/local.mjs'
import { prompts } from './invariance_run.mjs'
import { options } from './invariance_transfer.mjs'

const hash = p => digest(readFileSync(p))
const read = p => JSON.parse(readFileSync(p))
const keyRule = 'root ::= [A-D]'
const digits = 'root ::= [0-9] [0-9] [0-9] [0-9]'
export function arms(t) {
  if (t.choices) {
    const rule = 'root ::= [A-' + 'ABCD'[t.choices.length - 1] + ']'
    return Object.fromEntries(Object.entries(options(t)).map(([k,p]) => [k,[p,rule]]))
  }
  const p = prompts(t)
  const values = t.table.split('\n').map(s => s.split(' = ')[1]).sort()
  assert(values.length === 4 && values.every(v => /^[0-9]{4}$/.test(v)))
  const menu = 'root ::= ' + values.map(v => JSON.stringify(v)).join(' | ')
  const table = 'Code table:\n' + t.table + '\n'
  const withTable = s => s.replace(t.ask, table + t.ask)
  return { key:[p.key,keyRule], flip:[p.flip,keyRule],
    fullKey:[withTable(p.key),keyRule], fullFlip:[withTable(p.flip),keyRule],
    flat:[p.flat,menu], permuted:[p.permuted,menu], sample:[p.sample,menu],
    replay:[p.replay,menu], sham:[p.sham,menu], digits:[p.flat,digits],
    split:[p.split,menu], splitDigits:[p.split,digits] }
}

function register(source, out) {
  const prior = read(join(source,'registration.json'))
  assert.equal(hash(join(source,'input.json')), prior.input)
  mkdirSync(out)
  writeFileSync(join(out,'input.json'),readFileSync(join(source,'input.json')))
  const files = {...prior.files}
  for (const f of ['examples/invariance_constrained.mjs','examples/invariance_score.py','examples/invariance_transfer.mjs'])
    files[f] = hash(f)
  const plan = {...prior, files, source: hash(join(source,'registration.json')),
    followup: 'Exploratory same-data grammar intervention after seeing the free synthetic floor. No exclusion.',
    contrast: 'Semantic selection: fullKey vs key (both one call, same grammar, same deterministic join) on both queries. ' +
      'Also compare both orders correct. Compare flat and split within each digit constraint; choice menus sorted by value. ' +
      'Transfer uses identical prompts, all letters legal. No claim of equal tokens across strategies.'}
  writeFileSync(join(out,'registration.json'),JSON.stringify(plan,null,2))
}
async function run(out) {
  const reg = join(out,'registration.json'), input = join(out,'input.json')
  const events = join(out,'events.jsonl'), seal = join(out,'seal.json')
  const plan = read(reg), registration = hash(reg)
  const check = () => {
    assert.equal(hash(reg), registration)
    assert.equal(hash(input),plan.input)
    for (const [f,h] of Object.entries(plan.files)) assert.equal(hash(f),h,f)
  }
  check()
  assert(!existsSync(seal))
  const tasks = read(input)
  const done = existsSync(events) ? readFileSync(events,'utf8').trim().split('\n').map(JSON.parse) : []
  for (const [i,r] of done.entries()) {
    assert.equal(r.id,tasks[i].id)
    assert.equal(r.registration,registration)
  }
  const loader = createRequire(resolve('results/local-llm/package.json'))
  const {getLlama,LlamaChat,LlamaLogLevel} = await import(pathToFileURL(loader.resolve('node-llama-cpp')))
  const llama = await getLlama({gpu:'vulkan',build:'never',skipDownload:true,logLevel:LlamaLogLevel.error})
  let model, context
  try {
    assert.equal(llama.gpu,'vulkan')
    model = await llama.loadModel({modelPath:resolve('results/local-llm/Qwen3-0.6B-Q8_0.gguf'),gpuLayers:'max'})
    context = await model.createContext({contextSize:32768,batchSize:512,sequences:1})
    const sequence = context.getSequence()
    const grammars = new Map()
    async function ask(content, rule, seed, temperature) {
      const start = performance.now()
      if (!grammars.has(rule)) grammars.set(rule,await llama.createGrammar({grammar:rule}))
      await sequence.clearHistory()
      const chat = new LlamaChat({contextSequence:sequence})
      try {
        const before = sequence.tokenMeter.getState()
        const answer = await chat.generateResponse(localHistory([{role:'user',content}]), {
          grammar:grammars.get(rule), temperature, seed, maxTokens:plan.limit,
          budgets:{thoughtTokens:0}, signal:AbortSignal.timeout(90000),
          contextShift:{size:()=>{throw Error('Context overflow')}} })
        const usage = sequence.tokenMeter.diff(before)
        return {hash:digest(content), chars:content.length, reply:answer.response.trim(),
          stop:answer.metadata.stopReason === 'maxTokens' ? 'length':'stop',
          tokens:usage.usedInputTokens+usage.usedOutputTokens,ms:Math.round(performance.now()-start)}
      } finally { chat.dispose({disposeSequence:false}) }
    }
    for (const [i,t] of tasks.entries()) {
      if (i < done.length) continue
      const p = arms(t), calls = {}
      const names = Object.keys(p).filter(n=>typeof p[n][0] === 'string')
      names.sort((a,b)=>digest(t.id+a).localeCompare(digest(t.id+b)))
      for (const name of names) {
        calls[name] = await ask(...p[name],plan.seed+i,name === 'sample'?0.6:0)
        if (name === 'key') for (const k of ['split','splitDigits'])
          calls[k] = await ask(p[k][0](calls.key.reply),p[k][1],plan.seed+i,0)
      }
      appendFileSync(events,JSON.stringify({id:t.id,registration,calls})+'\n')
      if ((i+1)%40 === 0) console.log(i+1,tasks.length)
    }
    check()
    writeFileSync(seal,JSON.stringify({registration,events:hash(events)}),{flag:'wx'})
  } finally { await context?.dispose(); await model?.dispose(); await llama.dispose() }
}
if (import.meta.main) {
  const [action,dir,target] = process.argv.slice(2)
  if (action === 'prepare') register(dir,target)
  else if (action === 'run') await run(dir)
  else throw Error('Expected prepare or run')
}
