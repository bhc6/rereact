// New fixtures, two query swaps and two mapping swaps. No answer-based routing.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './binding_trial.mjs'
import { localChat } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'

const weights = 'results/local-llm/Qwen3-0.6B-Q8_0.gguf'
const hash = file => digest(readFileSync(file))
const files = ['examples/binding_swap.mjs', 'examples/binding_trial.mjs', 'native/local.mjs', weights,
  'results/local-llm/package-lock.json']
const settings = { n: 40, seed: 9027, limit: 48, temperature: 0,
  primary: 'All four queries correct per fixture. Secondary exact per query, key accuracy, tokens and time.',
  conditions: 'Same table. Swap key associations and requested services. Flat vs model key then model value. No exclusions.',
}
const registration = () => ({ ...settings, files: Object.fromEntries(files.map(f => [f, hash(f)])) })
const services = ['atlas', 'beacon']
export function item(i, j) {
  const { codes, key, other } = fixture(i + 400)
  const keys = [key, ...other.slice(0, 12)]
  const second = 1 + i % 12
  const rows = keys.map((k, n) => k + ' = ' + codes[n])
  rows.sort((a, b) => digest(i + a).localeCompare(digest(i + b)))
  const table = rows.join('\n')
  const order = [0, second]
  if (j & 2) order.reverse()
  const mapping = services.map((s, n) => 'service ' + s + ' uses key ' + keys[order[n]]).join('\n')
  const query = services[j & 1]
  return { table, mapping, query, key: keys[order[j & 1]], value: codes[order[j & 1]] }
}
async function run(dir) {
  const plan = registration()
  mkdirSync(dir)
  const reg = join(dir, 'registration.json')
  const path = join(dir, 'samples.jsonl')
  writeFileSync(reg, JSON.stringify(plan, null, 2), { flag: 'wx' })
  const registration = hash(reg)
  let tokens = 0
  const engine = await localChat('results/local-llm', weights, {
    generation: { outputLimit: plan.limit }, onUsage(n) { tokens += n } })
  async function ask(content) {
    tokens = 0
    let body = ''
    const start = performance.now()
    await engine.respond({ model: 'rereact-local', messages: [{ role: 'user', content }], stream: false,
      temperature: plan.temperature, seed: plan.seed, max_completion_tokens: plan.limit },
    { writeHead() {}, write(data) { body += data }, end(data = '') { body += data } },
    AbortSignal.timeout(90000), { external: true })
    const c = JSON.parse(body).choices[0]
    return { prompt: digest(content), reply: c.message.content.trim(), finish: c.finish_reason,
      tokens, ms: Math.round(performance.now() - start) }
  }
  try {
    for (let i = 0; i < plan.n; i++) for (let k = 0; k < 4; k++) {
      const j = (i + k) % 4
      const { table, mapping, query } = item(i, j)
      const suffix = '? Reply with just the six-character value. /no_think'
      const row = { i, j }
      const flat = async () => {
        row.flat = await ask(mapping + '\n' + table + '\nWhat is the value for the key used by service ' + query + suffix)
      }
      if ((i + Math.floor(i / 4) + k) % 2) await flat()
      row.key = await ask(mapping + '\nWhich key does service ' + query + ' use? Reply with just the key. /no_think')
      row.split = await ask(table + '\nWhat is the value for key ' + row.key.reply + suffix)
      if (!row.flat) await flat()
      appendFileSync(path, JSON.stringify(row) + '\n')
    }
    assert.equal(hash(reg), registration)
    for (const f of files) assert.equal(hash(f), plan.files[f])
    writeFileSync(join(dir, 'seal.json'), JSON.stringify({ registration, samples: hash(path) }), { flag: 'wx' })
  } finally { await engine.close() }
}
function score(dir) {
  const plan = registration()
  const reg = join(dir, 'registration.json')
  const path = join(dir, 'samples.jsonl')
  assert.deepEqual(JSON.parse(readFileSync(reg)), plan)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'seal.json'))), { registration: hash(reg), samples: hash(path) })
  const rows = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.length, plan.n * 4)
  const hits = { flat: [], split: [], key: [] }
  const result = {}
  for (const arm of Object.keys(hits)) {
    const a = result[arm] = { correct: 0, all: 0, tokens: 0, ms: 0, byQuery: [0, 0] }
    for (let i = 0; i < plan.n; i++) {
      const group = rows.filter(r => r.i === i).sort((x,y) => x.j - y.j)
      assert.deepEqual(group.map(r => r.j), [0,1,2,3])
      let count = 0
      for (const r of group) {
        const expected = item(i, r.j)
        const ok = r[arm].reply === expected[arm === 'key' ? 'key' : 'value']
        a.byQuery[r.j & 1] += Number(ok)
        count += Number(ok)
        for (const f of ['tokens','ms']) a[f] += r[arm][f] + (arm === 'split' ? r.key[f] : 0)
      }
      hits[arm].push(count === 4)
      a.all += Number(count === 4)
      a.correct += count
    }
  }
  result.splitWins = hits.split.filter((v,i) => v && !hits.flat[i]).length
  result.flatWins = hits.flat.filter((v,i) => v && !hits.split[i]).length
  console.log(JSON.stringify(result, null, 2))
}
if (import.meta.main) {
  const [, , mode, dir] = process.argv
  assert(['run', 'score'].includes(mode))
  if (mode === 'run') await run(dir)
  else score(dir)
}
