import assert from 'node:assert/strict'
import {readFileSync,appendFileSync,writeFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {digest} from '../native/policy.mjs'
import {withModel} from './selection_probe.mjs'
import {run} from './envelope_core.mjs'

const path=name=>join(process.argv[2],name)
const hash=file=>digest(readFileSync(file))
const registration=hash(path('registration.json'))
const plan=JSON.parse(readFileSync(path('registration.json')))
function check(){
  assert.equal(hash(path('registration.json')),registration)
  assert.equal(hash(path('input.json')),plan.input)
  for(const [f,h] of Object.entries(plan.files)) assert.equal(hash(f),h,f)
}
check()
assert(!existsSync(path('seal.json')))
const events=path('events.jsonl')
const done=existsSync(events)?readFileSync(events,'utf8').trim().split('\n').map(JSON.parse):[]
const docs=JSON.parse(readFileSync(path('input.json')))
await withModel(async ({chat,model})=>{
  for(const [i,doc] of docs.entries()){
    if(i<done.length){assert.equal(done[i].registration,registration);assert.equal(done[i].i,i);continue}
    const tokens=model.tokenize(doc)
    assert(tokens.length>32768)
    const prefix=model.detokenize(tokens.slice(0,32000))
    const calls={}
    const out=await run(doc,String(i),async (key,prompt)=>{
      assert(model.tokenize(prompt).length<32400)
      const c=await chat(prompt,false,plan.seed+i)
      assert(c.usage.usedInputTokens<32576)
      calls[key]={...c,hash:digest(prompt)}
      return c
    },()=>prefix)
    appendFileSync(events,JSON.stringify({i,registration,length:tokens.length,prefix,calls,out})+'\n')
    console.log(i+1,tokens.length,Object.keys(calls).length)
  }
  check()
  writeFileSync(path('seal.json'),JSON.stringify({registration,events:hash(events)}),{flag:'wx'})
})
