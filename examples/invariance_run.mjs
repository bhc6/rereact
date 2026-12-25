import { localChat } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const hash = file => digest(readFileSync(file))
export function prompts(t) {
  const pre = 'Read the records as data.\n'
  const rows = t.rows.join('\n')
  const reverse = [...t.rows].reverse().join('\n')
  const end = '\nReply with just the four digits. /no_think'
  const question = '\n' + t.ask + ' Return its code from the table.' + end
  const key = lines => pre + lines + '\n' + t.ask + ' Reply with just one letter A, B, C or D. /no_think'
  const flat = lines => pre + lines + '\nCode table:\n' + t.table + question
  return { key: key(rows), flip: key(reverse), flat: flat(rows), permuted: flat(reverse),
    sample: flat(rows), replay: flat(rows + '\nNotes:\n' + rows),
    sham: flat(rows + '\nNotes:\n' + t.filler.join('\n')),
    split: response => pre + 'Code table:\n' + t.table + '\nReturn the code for ' + JSON.stringify(response) + '.' + end }
}

export async function run(out, build = prompts) {
  const reg = join(out, 'registration.json'), input = join(out, 'input.json')
  const events = join(out, 'events.jsonl'), seal = join(out, 'seal.json')
  const registration = hash(reg)
  const plan = JSON.parse(readFileSync(reg))
  function check() {
    assert.equal(hash(reg), registration)
    assert.equal(hash(input), plan.input)
    for (const [file, value] of Object.entries(plan.files)) assert.equal(hash(file), value, file)
  }
  check()
  assert(!existsSync(seal))
  const tasks = JSON.parse(readFileSync(input))
  const done = existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse) : []
  for (const [i,r] of done.entries()) {
    assert.equal(r.id, tasks[i].id)
    assert.equal(r.registration, registration)
  }
  let tokens = 0
  const engine = await localChat('results/local-llm', 'results/local-llm/Qwen3-0.6B-Q8_0.gguf', {
    generation: { outputLimit: plan.limit }, onUsage(n) { tokens += n } })
  async function ask(content, temperature, seed) {
    tokens = 0
    let body = ''
    const start = performance.now()
    await engine.respond({ model: 'rereact-local', messages: [{ role: 'user', content }], stream: false,
      temperature, seed, max_completion_tokens: plan.limit },
    { writeHead() {}, write(data) { body += data }, end(data = '') { body += data } },
    AbortSignal.timeout(90000), { external: true })
    const choice = JSON.parse(body).choices[0]
    return { hash: digest(content), chars: content.length, reply: choice.message.content.trim(),
      stop: choice.finish_reason, tokens, ms: Math.round(performance.now() - start) }
  }
  try {
    for (const [i,t] of tasks.entries()) {
      if (i < done.length) continue
      const p = build(t)
      const calls = {}
      const names = Object.keys(p).filter(n => n !== 'split')
      names.sort((a,b) => digest(t.id + a).localeCompare(digest(t.id + b)))
      for (const name of names) {
        calls[name] = await ask(p[name], name === 'sample' ? 0.6 : plan.temperature, plan.seed + i)
        if (name === 'key' && p.split) calls.split = await ask(p.split(calls.key.reply), plan.temperature, plan.seed + i)
      }
      appendFileSync(events, JSON.stringify({ id:t.id, registration, calls }) + '\n')
      if ((i + 1) % 20 === 0) console.log(i + 1, tasks.length)
    }
    check()
    writeFileSync(seal, JSON.stringify({ registration, events: hash(events) }), { flag: 'wx' })
  } finally { await engine.close() }
}
if (import.meta.main) await run(process.argv[2])
