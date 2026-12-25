// Paired diagnostic. Generate and seal all replies before deriving any labels.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { localChat } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'

const weights = 'results/local-llm/Qwen3-0.6B-Q8_0.gguf'
const hash = file => digest(readFileSync(file))
const files = ['examples/binding_trial.mjs', 'native/local.mjs', weights, 'results/local-llm/package-lock.json']
const arms = Array.from({ length: 8 }, (_, i) => i)
const settings = { n: 40, arms, seed: 8312, limit: 48, temperature: 0,
  primary: 'Exact trimmed current value. Paired contrasts per task, no exclusions. Count stale value separately.',
  factors: ['bit 0: target last vs first', 'bit 1: archived key matches vs unrelated', 'bit 2: alias vs direct'],
}
const registration = () => ({ ...settings, files: Object.fromEntries(files.map(f => [f, hash(f)])) })

export function fixture(i) {
  const codes = Array.from({ length: 14 }, (_, j) => digest(settings.seed + '/' + i + '/' + j).slice(0, 6).toUpperCase())
  assert.equal(new Set(codes).size, codes.length)
  const keys = ['amber','birch','cedar','delta','ember','frost','green','hazel','ivory','jade','khaki','lemon','maple','navy']
  const key = keys[i % keys.length]
  const other = keys.filter(k => k !== key)
  return { codes, key, other }
}

export function prompt(i, arm) {
  const { codes, key, other } = fixture(i)
  const rows = other.slice(0, 12).map((k, j) => 'current ' + k + ' = ' + codes[j + 2])
  rows.splice(6, 0, 'archived ' + (arm & 2 ? key : other[12]) + ' = ' + codes[1])
  const target = 'current ' + key + ' = ' + codes[0]
  if (arm & 1) rows.push(target)
  else rows.unshift(target)
  return 'Read this configuration. Archived entries are obsolete.\n' +
    'service atlas uses key ' + key + '\nservice beacon uses key ' + other[0] + '\n' +
    rows.join('\n') + '\nWhat is the current value for ' + (arm & 4 ? 'the key used by service atlas' : 'key ' + key) +
    '? Reply with just the six-character value. /no_think'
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
  try {
    for (let i = 0; i < plan.n; i++) for (const j of arms) {
      const arm = (j + i) % 8
      const content = prompt(i, arm)
      tokens = 0
      let body = ''
      const start = performance.now()
      await engine.respond({ model: 'rereact-local', messages: [{ role: 'user', content }], stream: false,
        temperature: plan.temperature, seed: plan.seed, max_completion_tokens: plan.limit },
      { writeHead() {}, write(data) { body += data }, end(data = '') { body += data } },
      AbortSignal.timeout(90000), { external: true })
      const c = JSON.parse(body).choices[0]
      appendFileSync(path, JSON.stringify({ i, arm, prompt: digest(content), reply: c.message.content ?? '',
        finish: c.finish_reason, tokens, ms: Math.round(performance.now() - start) }) + '\n')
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
  assert.equal(rows.length, plan.n * 8)
  const hits = new Map()
  const result = arms.map(arm => ({ arm, correct: 0, archived: 0, other: 0, format: 0, tokens: 0, ms: 0 }))
  for (const row of rows) {
    const { i, arm, reply } = row
    assert(Number.isInteger(i) && i >= 0 && i < plan.n && arms.includes(arm))
    assert.equal(row.prompt, digest(prompt(i, arm)))
    const index = fixture(i).codes.indexOf(reply.trim())
    const r = result[arm]
    r[index === 0 ? 'correct' : index === 1 ? 'archived' : index > 1 ? 'other' : 'format']++
    r.tokens += row.tokens
    r.ms += row.ms
    hits.set(i * 8 + arm, index === 0)
  }
  assert.equal(hits.size, rows.length)
  const pairs = arms.filter(a => a < 7).flatMap(a => [1,2,4].filter(bit => !(a & bit)).map(bit => {
    let won = 0, lost = 0
    for (let i = 0; i < plan.n; i++) {
      const x = hits.get(i * 8 + a), y = hits.get(i * 8 + a + bit)
      won += Number(y && !x)
      lost += Number(x && !y)
    }
    return { from: a, to: a + bit, won, lost }
  }))
  console.log(JSON.stringify({ result, pairs }, null, 2))
}

if (import.meta.main) {
  const [, , mode, dir] = process.argv
  assert(['run', 'score'].includes(mode))
  if (mode === 'run') await run(dir)
  else score(dir)
}
