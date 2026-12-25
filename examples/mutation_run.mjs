import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads'
import { digest } from '../native/policy.mjs'
import { documentedCalls } from '../native/example-repair.mjs'
import { checkExamples } from '../native/example-check.mjs'
import { functionScope } from '../native/function-scope.mjs'
import { canonical, mutations } from './mutation_space.mjs'

const input='results/fix-docs164/input.jsonl'
const base='results/public-ablation-1/code/'
const hash=p=>digest(readFileSync(p))
const json=p=>JSON.parse(readFileSync(p))
const rows=p=>readFileSync(p,'utf8').trim().split('\n').map(JSON.parse)
const sources=[input,'examples/mutation_space.mjs','examples/mutation_run.mjs','native/function-scope.mjs',
  'native/example-repair.mjs','native/example-check.mjs','native/policy.mjs','native/package-lock.json',
  'native/node_modules/acorn/dist/acorn.js','examples/fix_docs_score.mjs','examples/fix_tasks.mjs']
export function register(){
  assert.equal(hash(input),'292ae2d2250208cba67f9ddafe7c2e77a6784e1b367aa8dfadc1db82fa24862a')
  const seal=json(base+'seal.json')
  assert.equal(seal.events,'e9b4509877b9332b294125aaca9cdc9993159c2cb88baf8bbb11ffd29a4d6fe4')
  assert.equal(seal.protocol,'085ab59b301333c3d82437b505373a6b4f2ad2c4543ff5d763b9addcd8ade8d1')
  assert.equal(hash(base+'protocol.json'),seal.protocol)
  assert.equal(hash(base+'events.jsonl'),seal.events)
  const prior=json(base+'protocol.json').prior
  for(const [file,h] of Object.entries(prior)) assert.equal(hash('results/'+file),h)
  return {node:process.version,files:Object.fromEntries(sources.map(f=>[f,hash(f)])),seal,prior,
    historicalReport:'8f4387fafd6833838057ccb1868894f8debf3c8aba8f2b2c7ab191e3064b2fe9',
    study:'Development screen, all 164. Compare sealed extra pool vs deterministic single edits. No new model calls.',
    arms:'Raw first N at realized distinct model candidate count, raw 8, all single edits filtered by all documented examples then first 8 and 16 (no spec: first 8/16 unfiltered). Also spec-only and model filtered. No example counts as unverified. Record first delivery, false passes and task overlap.',
    decision:'Stop if expanded 16 reaches >=63 or >=90% of model-winning tasks have a passing model candidate token-identical to a single mutation. Advance only if <=40 and at least 20 model-only tasks with a passing proposal outside full mutation set. Otherwise inconclusive. No hidden selection.'}
}

export function pools(){
  const scope=rows('results/scope-a/run/events.jsonl')
  const behavior=rows('results/behavior-a/run/events.jsonl').filter(x=>x.arm==='evidence')
  const local=json('results/contrast-node24-a/events.json')
  const extra=rows(base+'events.jsonl')
  return rows(input).map(({source},i)=>{
    const initial=scope[i].result.candidates
    const prior=[initial?.first?.code,initial?.masked?.code]
    const steps=behavior.find(x=>x.index===i).result.steps
    prior.push(...(local[i].candidate?[local[i].candidate]:steps.map(s=>s.code)))
    const {calls,result}=extra[i]
    assert.equal(result.index,i)
    const map=new Map()
    for(const code of prior.filter(Boolean)) map.set(digest(code),code)
    const merged=calls.map(c=>functionScope(source).merge(c.reply)).filter(Boolean)
    for(const id of result.candidates){
      if(!map.has(id)) map.set(id,merged.find(c=>digest(c)===id))
      assert(map.get(id))
    }
    return {source,i,model:[...map.values()],selected:result.extra}
  })
}

async function generate({source,i,model,selected}){
  const spec=documentedCalls(source)
  const edits=mutations(source)
  const keys=new Set(edits.map(x=>canonical(x.code)))
  const check=async code=>spec?Boolean((await checkExamples(spec.name,code,spec.examples,
    AbortSignal.timeout(2000)))?.every(Boolean)):null
  const tested=[]
  const accepted=[]
  for(const [rank,{code}] of edits.entries()){
    const status=await check(code)
    tested.push(status)
    if(status!==false && accepted.length<16) accepted.push(rank)
  }
  const proposals=[]
  for(const code of model) proposals.push({code,inside:keys.has(canonical(code)),status:await check(code)})
  return {i,selected,examples:spec?.examples.length??0,proposals,tested,accepted,
    edits:edits.map(({code,kind})=>({hash:digest(code),kind}))}
}

export async function parallel(tasks,url,n=5){
  const chunks=await Promise.all(Array.from({length:n},(_,j)=>new Promise((resolve,reject)=>{
    const worker=new Worker(url,{workerData:tasks.filter((_,i)=>i%n===j)})
    const out=[]
    worker.on('message',r=>out.push(r))
    worker.on('error',reject)
    worker.on('exit',code=>code?reject(Error('worker exit '+code)):resolve(out))
  })))
  const result=chunks.flat().sort((a,b)=>a.i-b.i)
  assert.deepEqual(result.map(x=>x.i),tasks.map(x=>x.i))
  return result
}

if(!isMainThread && import.meta.url===workerData?.[0]?.runner){
  for(const t of workerData) parentPort.postMessage(await generate(t))
} else if(import.meta.main && isMainThread){
  const dir=process.argv[2]
  mkdirSync(dir)
  const put=(name,value)=>writeFileSync(join(dir,name),JSON.stringify(value),{flag:'wx'})
  const start=performance.now()
  const protocol=register()
  put('registration.json',protocol)
  const tasks=pools()
  assert.equal(tasks.length,164)
  const results=await parallel(tasks.map(t=>({...t,runner:import.meta.url})),new URL(import.meta.url))
  assert.deepEqual(register(),protocol)
  put('events.json',results)
  const seal={registration:hash(join(dir,'registration.json')),events:hash(join(dir,'events.json')),ms:Math.round(performance.now()-start)}
  put('seal.json',seal)
  console.log(seal)
}
