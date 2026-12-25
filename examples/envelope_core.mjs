import assert from 'node:assert/strict'
import {digest} from '../native/policy.mjs'

export const unique = xs => [...new Set(xs)].sort()
export const codes = text => text.match(/\bP\d{3}\b/g) ?? []
export const summary = ids => unique(ids).join(' ')+' COUNT '+unique(ids).length
export const lines = doc => doc.split('\n').filter(x=>x.startsWith('Receipt: '))
const task = 'List distinct parcel codes that arrived in Receipt lines only. Ignore pending parcels and Archive lines. End with COUNT and the number of distinct arrivals. Format: P123 P456 COUNT 2. /no_think'
export function parse(answer) {
  if(answer.stop !== 'stop') return null
  const ids=codes(answer.reply)
  const count=answer.reply.match(/COUNT\s*:?\s*(\d+)\s*\.?$/i)
  return count && Number(count[1])===unique(ids).length ? summary(ids) : null
}
export function extract(rows,answer) {
  const ids=codes(answer.reply)
  const ok=answer.stop==='stop' && ids.length===rows.length &&
    rows.every((x,i)=>codes(x).includes(ids[i]))
  return {ok, ids:answer.stop==='stop'?ids.filter(id=>rows.some(x=>codes(x).includes(id))):[]}
}
export async function run(doc,id,ask,truncate) {
  const rows=lines(doc)
  assert.equal(rows.length,16)
  const flat = async (tag,text)=>parse(await ask(tag,text+'\n'+task))
  const out={prefix:await flat('prefix',truncate(doc)),compact:await flat('compact',rows.join('\n'))}
  const tree=new Set()
  async function visit(block,key,control=false) {
    const reply=await ask(key,block.join('\n')+'\nFor EACH line copy only the code of the parcel that arrived. Skip the pending parcel. One code per line in input order, including repeats. No explanation. /no_think')
    const {ok,ids}=extract(block,reply)
    const split=control ? tree.has(key.slice(1)) : !ok && block.length>1
    if(!split) return {raw:ids,final:ok?ids:[]}
    if(!control) tree.add(key)
    const mid=block.length/2
    const left=await visit(block.slice(0,mid),key+'L',control)
    const right=await visit(block.slice(mid),key+'R',control)
    return {raw:ids,final:[...left.final,...right.final]}
  }
  for(const control of [false,true]) {
    const order=control ? [...rows].sort((a,b)=>digest(id+a).localeCompare(digest(id+b))) : rows
    const roots=[]
    for(let i=0;i<4;i++) roots.push(await visit(order.slice(4*i,4*i+4),(control?'s':'')+'r'+i,control))
    const final=roots.flatMap(r=>r.final)
    if(control) out.shuffled=summary(final)
    else {
      out.verified=summary(final)
      out.unchecked=summary(roots.flatMap(r=>r.raw))
      out.modelMerge=parse(await ask('merge',final.join(' ')+'\nList the distinct codes above once each and their count. Format: P123 P456 COUNT 2. /no_think'))
    }
  }
  return out
}
