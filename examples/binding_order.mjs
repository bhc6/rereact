// Follow-up on the sealed swap trials. Only change the order of the two binding lines.
import { item } from './binding_swap.mjs'
import { localChat } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'
import { readFileSync, mkdirSync, appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const [, , mode, source, out] = process.argv
const hash = f => digest(readFileSync(f))
const read = f => readFileSync(f, 'utf8').trim().split('\n').map(JSON.parse)
const reg = JSON.parse(readFileSync(join(source, 'registration.json')))
const samples = join(source, 'samples.jsonl')
const seal = JSON.parse(readFileSync(join(source, 'seal.json')))
assert.equal(hash(samples), seal.samples)
assert.equal(hash(join(source, 'registration.json')), seal.registration)
for (const [f,h] of Object.entries(reg.files)) assert.equal(hash(f), h)
const path = join(out, 'reversed.jsonl')
const plan = { seal, code: hash('examples/binding_order.mjs'),
  primary: 'Exact key on reversing line order. Report both orders correct and second-line choices.',
  secondary: 'Unique six-digit hex word in original split reply, regardless of extra prose.' }
const rows = read(samples)
assert.equal(rows.length, reg.n * 4)
const record = join(out, 'registration.json')
if (mode === 'run') {
  mkdirSync(out)
  writeFileSync(record, JSON.stringify(plan))
  let tokens = 0
  const engine = await localChat('results/local-llm', 'results/local-llm/Qwen3-0.6B-Q8_0.gguf', {
    generation: { outputLimit: reg.limit }, onUsage(n) { tokens += n } })
  try {
    for (const {i,j,key} of rows) {
      const { mapping, query } = item(i,j)
      const suffix = '\nWhich key does service ' + query + ' use? Reply with just the key. /no_think'
      assert.equal(digest(mapping + suffix), key.prompt)
      const content = mapping.split('\n').reverse().join('\n') + suffix
      tokens = 0
      let body = ''
      await engine.respond({ model: 'rereact-local', messages: [{ role: 'user', content }], stream: false,
        temperature: reg.temperature, seed: reg.seed, max_completion_tokens: reg.limit },
      { writeHead() {}, write(data) { body += data }, end(data = '') { body += data } },
      AbortSignal.timeout(90000), { external: true })
      appendFileSync(path, JSON.stringify({i,j,tokens,reply:JSON.parse(body).choices[0].message.content.trim()}) + '\n')
    }
    writeFileSync(join(out,'seal.json'),JSON.stringify({registration:hash(record),samples:hash(path)}))
  } finally { await engine.close() }
} else {
  assert.equal(mode, 'score')
  assert.deepEqual(JSON.parse(readFileSync(record)),plan)
  assert.deepEqual(JSON.parse(readFileSync(join(out,'seal.json'))),{registration:hash(record),samples:hash(path)})
  const rev = read(path)
  assert.equal(rev.length, rows.length)
  const counts = {}
  function add(k) { counts[k] = (counts[k] ?? 0) + 1 }
  for (const [n,r] of rows.entries()) {
    const { i,j } = r
    assert.deepEqual([rev[n].i,rev[n].j],[i,j])
    const t = item(i,j)
    const alt = item(i,j^1)
    const original = r.key.reply === t.key
    const reversed = rev[n].reply === t.key
    if (original && reversed) add('both')
    for (const [order,reply] of [['original',r.key.reply],['reversed',rev[n].reply]]) {
      add(order + '/' + t.query + '/' + (reply === t.key ? 'correct' : reply === alt.key ? 'opposite' : 'other'))
      if (reply === item(i, (j & 2) + Number(order === 'original')).key) add(order + '/second')
    }
    const values = new Set(r.split.reply.match(/\b[0-9A-F]{6}\b/g) ?? [])
    if (values.size === 1 && values.has(t.value)) add(original ? 'rightKeyAndValue' : 'wrongKeyButValue')
  }
  console.log(counts)
}
