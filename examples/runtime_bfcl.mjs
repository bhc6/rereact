import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localChat, localServer } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'

const [stage, directory, source, weights] = process.argv.slice(2)
const checksums = {
  multiple: 'aef168155ebd74b7ac2401198b201343bc7d16d7a3d7e0d4e6d8ee82c6969b2a',
  irrelevance: '2b6ed4c2e992cdcf5f1678a701851f944bef7550ee026ed1ddb89efed5be01a6',
}
const arms = ['rereact-local', 'rereact']
const path = name => join(directory, name)
const lines = input => input.trim().split(/\r?\n/).map(line => JSON.parse(line))
const encode = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const filename = path('events.jsonl')
const blind = path('blind.jsonl')
const safeName = name => name.replaceAll('.', '_')
const key = id => digest('rr-bfcl-20261221:' + id)

function dataset(group) {
  const file = 'BFCL_v4_' + group + '.json'
  const input = readFileSync(join(source, file), 'utf8')
  if (digest(input) !== checksums[group]) throw Error('Unexpected BFCL input')
  return lines(input)
}

function schema(value, property = false) {
  const types = { dict: 'object', float: 'number', tuple: 'array', any: 'string' }
  const floating = property && value.type === 'float'
  return { ...value, type: types[value.type] ?? value.type,
    ...(floating && { format: 'float', description: value.description + ' This is a float type value.' }),
    ...(value.items && { items: schema(value.items) }),
    ...(value.properties && { properties: Object.fromEntries(Object.entries(value.properties)
      .map(([name, field]) => [name, schema(field, true)])) }) }
}

function tasks() {
  const order = (first, second) => key(first.id).localeCompare(key(second.id))
  return ['multiple', 'irrelevance'].flatMap(group => dataset(group))
    .sort(order).map(row => {
      const tools = row.function.map(fn => ({ type: 'function', function: {
        name: safeName(fn.name), description: fn.description, parameters: schema(fn.parameters),
      } }))
      if (new Set(tools.map(tool => tool.function.name)).size !== tools.length) throw Error('Function name collision')
      if (row.question.length !== 1 || row.question[0].some(({ role }) => role !== 'user'))
        throw Error('Unexpected BFCL conversation')
      return { id: key(row.id), messages: row.question[0].map(({ role, content }) => ({ role, content })), tools }
    })
}

async function run() {
  const input = readFileSync(blind, 'utf8')
  if (digest(input) !== 'd22c259c2c621f74021692df02df4d3bd0dd622dd43b1f7373ac40bfe5e4485a' || digest(readFileSync(weights)) !==
    '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031') throw Error('Blind data or model changed')
  const mode = process.argv[6]
  const options = mode ? { zeroDomain: true, recursion: mode === '--zero-domain' } : {}
  const freeze = () => JSON.stringify({ options, blind: digest(input), weights: digest(readFileSync(weights)),
    script: digest(readFileSync(new URL(import.meta.url))),
    sources: Object.fromEntries(readdirSync('native').filter(file => file.endsWith('.mjs')).sort()
      .map(file => [file, digest(readFileSync(join('native', file)))])) })
  const startProtocol = freeze()
  writeFileSync(path('protocol.json'), startProtocol, { flag: 'wx' })
  const engine = await localChat(source, weights, options)
  const token = randomUUID()
  let server
  try {
    server = await localServer(engine, { key: token, port: 0 })
    writeFileSync(filename, '', { flag: 'wx' })
    for (const [index, { id, messages, tools }] of lines(input).entries()) {
      for (const model of index % 2 ? [...arms].reverse() : arms) {
        const start = performance.now()
        const body = JSON.stringify({ model, messages, tools, max_tokens: 192, temperature: 0, rereact_trace: true })
        const response = await fetch(server.env.REREACT_BASE_URL + '/chat/completions', {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body,
        })
        const result = await response.json()
        if (response.ok && (result.model !== model || result.rereact_trace)) throw Error('Unexpected model or recursion')
        const choice = result.choices?.[0]
        appendFileSync(filename, encode([{ id, model, request: digest(body), ms: Math.round(performance.now() - start),
          usage: result.usage, reasoning: result.rereact_reasoning?.kind,
          status: choice?.finish_reason ?? result.error?.message ?? 'error',
          content: choice?.message.content, calls: choice?.message.tool_calls?.map(call => call.function) ?? [] }]),
        { flush: true })
      }
      if ((index + 1) % 16 === 0) console.log(index + 1, 'pairs complete')
    }
  } finally {
    await server?.close()
    await engine.close()
  }
  if (startProtocol !== freeze() || input !== readFileSync(blind, 'utf8')) throw Error('Trial changed')
  writeFileSync(path('seal.json'), JSON.stringify({ events: digest(readFileSync(filename)),
    protocol: digest(startProtocol) }), { flag: 'wx' })
}

if (stage === 'prepare') {
  const data = encode(tasks())
  mkdirSync(directory)
  writeFileSync(blind, data)
  console.log(digest(data))
} else if (stage === 'run' && weights && (process.argv.length === 6 ||
    process.argv.length === 7 && ['--zero-domain', '--no-recursion'].includes(process.argv[6]))) await run()
else throw Error('Expected prepare or run')
