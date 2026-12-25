import test from 'node:test'
import assert from 'node:assert/strict'
import { mutations, canonical } from './mutation_space.mjs'
import { arms, summarize } from './mutation_score.mjs'

test('single edits keep documentation and signatures and are token-distinct',()=>{
  const src='/* example: x <= 3 */\nconst f = (x,y) => { if (x < y) return x-y; return Math.max(x,y) }'
  const edits=mutations(src)
  const keys=new Set(edits.map(e=>canonical(e.code)))
  assert.equal(keys.size,edits.length)
  assert(!keys.has(canonical(src)))
  assert(edits.every(e=>e.code.startsWith(src.split('{')[0])))
  for(const code of ['x <= y','Math.abs(x-y)','Math.min(x,y)','Math.max(y, x)'])
    assert(edits.some(e=>e.code.includes(code)),code)
  assert.equal(canonical('x + y'),canonical('x /* note */ + y'))
  assert.notEqual(canonical('x <= y'),canonical('x >= y'))
  assert.deepEqual(mutations('const x ='),[])
})

test('raw, filtered, unsupported and hidden successes stay distinct',()=>{
  const row={model:[{pass:true,inside:false,public:false,selected:true}],
    accepted:[1,2],baseline:[{rank:0,pass:true,public:false},
      {rank:1,pass:false,public:true},{rank:2,pass:true,public:true}]}
  assert.equal(arms(row).matched.length,1)
  const r=summarize([row])
  assert.equal(r.totals.filtered8.first,0)
  assert.equal(r.totals.filtered8.reach,1)
  assert.equal(r.totals.filtered8.falsePass,1)
  assert.equal(r.totals.modelPublic.reach,0)
  assert.equal(r.totals.modelSelected.first,1)
  const noExamples={...row,accepted:[0],baseline:[{rank:0,pass:false,public:null}]}
  assert.equal(summarize([noExamples]).totals.filtered16.falsePass,0)
})
