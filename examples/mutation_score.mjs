import assert from 'node:assert/strict'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { digest } from '../native/policy.mjs'
import { blind, hash } from './fix_docs.mjs'
import { dataset } from './fix_tasks.mjs'
import { verifyDocs } from './fix_docs_score.mjs'
import { parallel, pools, register } from './mutation_run.mjs'
import { canonical, mutations } from './mutation_space.mjs'

function evaluate({event,source,sample}){
  const cwd=realpathSync.native('results/fix-docs164')
  const {i,proposals,selected,accepted,tested,examples}=event
  const edits=mutations(source)
  assert.deepEqual(edits.map(({code,kind})=>({hash:digest(code),kind})),event.edits)
  assert.equal(tested.length,edits.length)
  assert.deepEqual(accepted,tested.flatMap((x,j)=>x===false?[]:[j]).slice(0,16))
  assert(tested.every(x=>examples?typeof x==='boolean':x===null))
  const keys=new Set(edits.map(e=>canonical(e.code)))
  assert(verifyDocs(cwd,sample,sample.prompt+sample.canonical_solution),'reference '+i)
  const cache=new Map()
  function judge(code){
    if(!cache.has(code)) cache.set(code,verifyDocs(cwd,sample,code))
    return cache.get(code)
  }
  const model=proposals.map(p=>{
    assert.equal(p.inside,keys.has(canonical(p.code)))
    return {pass:judge(p.code),public:p.status,inside:p.inside,selected:digest(p.code)===selected}
  })
  assert.equal(model.filter(p=>p.selected).length,selected?1:0)
  const ranks=[...new Set([...edits.slice(0,8).map((_,j)=>j),...accepted])]
  const baseline=ranks.map(rank=>({rank,pass:judge(edits[rank].code),public:tested[rank],kind:edits[rank].kind}))
  return {i,id:sample.task_id,examples,model,baseline,accepted,total:edits.length,checks:cache.size}
}

export function arms(row){
  const {model,baseline,accepted}=row
  const kept=accepted.map(rank=>baseline.find(x=>x.rank===rank))
  const selected=model.find(x=>x.selected)
  return {model,modelPublic:model.filter(x=>x.public===true),matched:baseline.filter(x=>x.rank<model.length),
    raw8:baseline.filter(x=>x.rank<8),filtered8:kept.slice(0,8),filtered16:kept,
    modelSelected:selected?[selected]:[]}
}

export function summarize(rows){
  const groups=rows.map(arms)
  const reached=list=>list.some(x=>x.pass)
  const count=f=>groups.filter(f).length
  const totals={}
  for(const name of Object.keys(groups[0])){
    const all=groups.flatMap(g=>g[name])
    totals[name]={candidates:all.length,correct:all.filter(x=>x.pass).length,
      reach:count(g=>reached(g[name])),first:count(g=>g[name][0]?.pass),
      publicPass:all.filter(x=>x.public===true).length,falsePass:all.filter(x=>x.public===true&&!x.pass).length,
      both:count(g=>reached(g.model)&&reached(g[name])),
      modelOnly:count(g=>reached(g.model)&&!reached(g[name])),
      baselineOnly:count(g=>!reached(g.model)&&reached(g[name]))}
  }
  const inside=count(g=>g.model.some(x=>x.pass&&x.inside))
  const outsideOnly=count(g=>!reached(g.filtered16)&&g.model.some(x=>x.pass&&!x.inside))
  const stop=totals.filtered16.reach>=63 || inside>=0.9*totals.model.reach
  return {n:rows.length,totals,inside,outsideOnly,
    decision:stop?'stop':totals.filtered16.reach<=40&&outsideOnly>=20?'advance':'inconclusive'}
}

async function score(dir){
  const cwd=realpathSync.native('results/fix-docs164')
  const start=performance.now()
  const file=name=>join(dir,name)
  const json=name=>JSON.parse(readFileSync(file(name)))
  const seal=json('seal.json')
  assert.equal(seal.registration,hash(file('registration.json')))
  assert.equal(seal.events,hash(file('events.json')))
  const reg=json('registration.json')
  assert.deepEqual(reg,register())
  const events=json('events.json')
  const prior='results/public-ablation-1/code/report.json'
  assert.equal(hash(prior),reg.historicalReport)
  const report=JSON.parse(readFileSync(prior))
  assert.deepEqual(report.seal,reg.seal)
  assert.equal(hash(join(cwd,'node_modules/js-md5/src/md5.js')),'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const data=dataset('results/humanevalpack-fix-js.jsonl')
  assert.equal(digest(blind(data)),reg.files['results/fix-docs164/input.jsonl'])
  assert.equal(events.length,164)
  const tasks=pools().map(({i,source,model,selected})=>{
    const event=events[i]
    assert.equal(i,event.i)
    assert.equal(selected,event.selected)
    assert.deepEqual(model,event.proposals.map(p=>p.code))
    return {i,event,source,sample:data[i]}
  })
  const rows=await parallel(tasks,new URL(import.meta.url))
  const discrepancies=[]
  for(const row of rows){
    const old=report.rows.find(x=>x.arm==='extra'&&x.id===row.id)
    if(old.possible!==row.model.some(x=>x.pass)||old.delivered!==row.model.some(x=>x.selected&&x.pass))
      discrepancies.push(row.i)
  }
  const result={seal,scorer:hash(new URL(import.meta.url)),ms:Math.round(performance.now()-start),
    discrepancies,all:summarize(rows),supported:summarize(rows.filter(r=>r.examples)),
    unsupported:summarize(rows.filter(r=>!r.examples))}
  writeFileSync(file('judgments.json'),JSON.stringify(rows),{flag:'wx'})
  writeFileSync(file('report.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'})
  console.log(result.ms,discrepancies,result.all.decision)
  console.table(result.all.totals)
  assert.equal(discrepancies.length,0)
}

if(!isMainThread && workerData?.[0]?.sample){
  for(const task of workerData) parentPort.postMessage(evaluate(task))
} else if(import.meta.main && isMainThread) await score(process.argv[2])
