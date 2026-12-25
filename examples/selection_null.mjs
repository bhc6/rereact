import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { options } from './invariance_transfer.mjs'
import { withModel } from './selection_probe.mjs'
import { digest } from '../native/policy.mjs'

const dir = process.argv[2]
const path = name => join(dir,name)
const hash = file => digest(readFileSync(file))
const reg = path('registration.json'), events = path('events.jsonl')
const plan = JSON.parse(readFileSync(reg)), registration = hash(reg)
const tasks = JSON.parse(readFileSync(path('input.json')))
function verify() {
  assert.equal(hash(reg),registration)
  assert.equal(hash(path('input.json')),plan.input)
  for (const [file,h] of Object.entries(plan.files)) assert.equal(hash(file),h,file)
}
verify()
assert(!existsSync(path('seal.json')))
const done = existsSync(events) ? readFileSync(events,'utf8').trim().split('\n').map(JSON.parse) : []
for (const [i,e] of done.entries()) {
  assert.equal(e.id,tasks[i].id)
  assert.equal(e.registration,registration)
}
await withModel(async ({chat,seq,model,grammar,lib}) => {
  async function matched(prompt,seed) {
    const start = performance.now()
    await seq.clearHistory()
    const input = [...prompt,...plan.prefix]
    const before = seq.tokenMeter.getState()
    const output = []
    for await (const token of seq.evaluate(input,{seed,temperature:0,
      grammarEvaluationState:new lib.LlamaGrammarEvaluationState({model,grammar})})) {
      output.push(token)
      if (output.length === 192) break
    }
    return {reply:model.detokenize(output).trim(), stop:output.length === 192?'length':'stop',
      input,output,usage:seq.tokenMeter.diff(before),ms:Math.round(performance.now()-start)}
  }
  for (const [i,t] of tasks.entries()) {
    if (i < done.length) continue
    const calls = {}, views = options(t)
    for (const k of [...plan.views].sort((a,b)=>digest(t.id+a).localeCompare(digest(t.id+b)))) {
      const seed = plan.seed+i
      const free = await chat(views[k],false,seed)
      const bare = await chat(views[k],true,seed)
      const prompt = bare.trace[0].input
      assert.deepEqual(prompt,free.trace[0].input)
      calls[k] = {free,bare,matched:await matched(prompt,seed),hash:digest(views[k])}
    }
    appendFileSync(events,JSON.stringify({registration,id:t.id,calls})+'\n')
    if ((i+1)%20 === 0) console.log(i+1,tasks.length)
  }
  verify()
  writeFileSync(path('seal.json'),JSON.stringify({registration,events:hash(events)}),{flag:'wx'})
})
