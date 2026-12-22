import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localChat } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { dataset } from './fix_tasks.mjs'

export const weightHash = '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031'
export const sampling = { temperature: 0.2, top_p: 0.95, max_tokens: 768 }
export const seed = index => 91407 + index * 2
export const hash = path => digest(readFileSync(path))
export const lines = file => readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse)
export const blind = rows => rows.map(({ prompt, buggy_solution }) =>
  JSON.stringify({ source: prompt + buggy_solution }) + '\n').join('')

export const sources = () => Object.fromEntries(['./fix_docs.mjs', '../native/repair.mjs', '../native/local.mjs']
  .map(file => [file, hash(new URL(file, import.meta.url))]))

async function run(directory, runtime, weights) {
  const { textRepair } = await import('../native/repair.mjs')
  const file = name => join(directory, name)
  const input = file('input.jsonl')
  assert.equal(hash(input), '292ae2d2250208cba67f9ddafe7c2e77a6784e1b367aa8dfadc1db82fa24862a')
  assert.equal(hash(weights), weightHash)
  const protocol = { sampling, input: hash(input), weights: weightHash, sources: sources(), node: process.version,
    runtime: hash(join(runtime, 'package-lock.json')) }
  const events = file('events.jsonl')
  writeFileSync(events, '', { flag: 'wx' })
  save(file('protocol.json'), protocol)
  const engine = await localChat(runtime, weights)
  try {
    for (const [index, { source }] of lines(input).entries()) {
      const turns = []
      const signal = AbortSignal.timeout(45000)
      const infer = async prompt => {
        const request = { model: 'rereact-local', messages: [{ role: 'user', content: prompt }],
          seed: seed(index) + turns.length, ...sampling }
        const start = performance.now()
        let response
        await engine.respond(request, { writeHead(status) { assert.equal(status, 200) },
          end(body) { response = JSON.parse(body) } }, signal, { external: true })
        const choice = response.choices[0]
        const answer = { content: choice.message.content, truncated: choice.finish_reason === 'length' }
        turns.push({ prompt: digest(prompt), seed: request.seed, answer, usage: response.usage,
          ms: Math.round(performance.now() - start) })
        return answer
      }
      const result = await textRepair(source, infer, signal)
      appendFileSync(events, JSON.stringify({ index, turns, result }) + '\n', { flush: true })
      if ((index + 1) % 16 === 0) console.log(index + 1, 'complete')
    }
  } finally {
    await engine.close()
  }
  assert.deepEqual(sources(), protocol.sources)
  save(file('audit.json'), { protocol: hash(file('protocol.json')), events: hash(events) })
}

if (import.meta.main) {
  const [stage, directory, path, weights] = process.argv.slice(2)
  if (stage === 'prepare') {
    const text = blind(dataset(path))
    mkdirSync(directory)
    writeFileSync(join(directory, 'input.jsonl'), text)
    console.log(digest(text))
  } else if (stage === 'run' && weights) await run(directory, path, weights)
  else throw Error('Choose prepare or run')
}
