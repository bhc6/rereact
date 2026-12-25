import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from '../native/policy.mjs'
import { withModel } from './selection_probe.mjs'

const path = name => join(process.argv[2], name)
const hash = f => digest(readFileSync(f))
const reg = path('registration.json'), events = path('events.jsonl')
const plan = JSON.parse(readFileSync(reg)), registration = hash(reg)
function verify() {
  assert.equal(hash(reg),registration)
  assert.equal(hash(path('input.json')),plan.input)
  for (const [file,h] of Object.entries(plan.files)) assert.equal(hash(file),h,file)
}
verify()
assert(!existsSync(path('seal.json')))
const tasks = JSON.parse(readFileSync(path('input.json')))
const done = existsSync(events) ? readFileSync(events,'utf8').trim().split('\n').map(JSON.parse) : []
for (const [i,e] of done.entries()) {
  assert.equal(e.id,tasks[i].id)
  assert.equal(e.registration,registration)
}
await withModel(async ({chat}) => {
  for (const [i,t] of tasks.entries()) {
    if (i < done.length) continue
    const calls = {}
    for (const arm of ['direct','extract'].sort((a,b)=>digest(t.id+a).localeCompare(digest(t.id+b)))) {
      calls[arm] = {...await chat(t[arm],false,plan.seed+i), hash:digest(t[arm])}
    }
    appendFileSync(events,JSON.stringify({registration,id:t.id,calls})+'\n')
    if ((i+1)%20 === 0) console.log(i+1,tasks.length)
  }
  verify()
  writeFileSync(path('seal.json'),JSON.stringify({registration,events:hash(events)}),{flag:'wx'})
})
