import { randomUUID } from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { stop } from '../native/run.mjs'
import { localChat } from './local_chat.mjs'

const [model, config, weights] = process.argv.slice(2).filter(value => !value.startsWith('--'))
if (!model || !config) throw Error('Pass MODEL ENV_FILE for a paid run, or MODEL RUNTIME GGUF for local inference')
const cli = fileURLToPath(new URL('../native/cli.mjs', import.meta.url))
const development = [
  {
    name: 'labels',
    spec: 'Return the first occurrence of each nonblank label, trimming whitespace. Compare case-insensitively, preserving first spelling and order.',
    code: 'labels => [...new Set(labels)]',
    examples: [[[' Red ', 'red', 'Blue', ''], ['Red', 'Blue']]],
    extra: [[[], []], [['  ', 'X ', '  x', 'A', 'x', 'b', 'B'], ['X', 'A', 'b']], [['0', '0 ', 'Ö', 'ö'], ['0', 'Ö']]],
  },
  {
    name: 'periods',
    spec: 'Merge overlapping or touching intervals of integer minutes. Sort the output by start and never modify the input.',
    code: 'ranges => ranges.sort((left, right) => left[0] - right[0])',
    examples: [[[[5, 9], [1, 5], [15, 20]], [[1, 9], [15, 20]]]],
    extra: [[[], []], [[[2, 8], [1, 10], [10, 11]], [[1, 11]]], [[[8, 9], [1, 3], [5, 7], [2, 6]], [[1, 7], [8, 9]]]],
  },
  {
    name: 'ledger',
    spec: 'For each id use the row with greatest revision, last wins ties. Drop ids whose winning row is deleted. Return the sum of amounts of the remaining winners.',
    code: 'rows => rows.reduce((sum, row) => sum + row.amount, 0)',
    examples: [[[{ id: 'a', revision: 2, amount: 2 }, { id: 'a', revision: 1, amount: 5 }], 2]],
    extra: [[[], 0], [[{ id: 'a', revision: 1, amount: 2 }, { id: 'a', revision: 1, amount: -3 },
      { id: 'b', revision: 2, amount: 4 }], 1], [[{ id: 'x', revision: 3, deleted: true },
      { id: 'x', revision: 2, amount: 7 }, { id: 'y', revision: 1, amount: 10 }], 10]],
  },
]
const holdout = [
  {
    name: 'series',
    spec: 'Given daily integer readings or null, return the longest run of strictly increasing consecutive readings. Missing days interrupt a run. Do not reorder the readings.',
    code: 'values => values.filter(Number.isInteger).length',
    examples: [[[1, 3, 2, 4, 5], 3]],
    extra: [[[], 0], [[null, null], 0], [[0, 0, -1], 1], [[1, 2, null, 3, 4], 2], [[-4, -3, 0, 5, 6, null], 5]],
  },
  {
    name: 'stock',
    spec: 'Apply signed quantity changes in order to each product starting from zero. Stock cannot go below zero after any change. Return only positive balances as an array of [sku, quantity] pairs sorted by sku in ascending ASCII order.',
    code: 'changes => changes.map(row => [row.sku, row.delta])',
    examples: [[[{ sku: 'B', delta: 2 }, { sku: 'B', delta: -1 }], [['B', 1]]]],
    extra: [[[], []], [[{ sku: 'x', delta: -5 }, { sku: 'x', delta: 2 }], [['x', 2]]],
      [[{ sku: 'b', delta: 4 }, { sku: 'z', delta: 0 }, { sku: 'Z', delta: 1 }], [['Z', 1], ['b', 4]]],
      [[{ sku: 'A', delta: 4 }, { sku: 'A', delta: -4 }], []]],
  },
  {
    name: 'prefix',
    spec: 'Return the longest path prefix common to all given absolute paths, comparing whole segments case-sensitively. Collapse repeated slashes and omit a trailing slash except for root. Return root for no paths or no common segments.',
    code: "paths => paths[0] || '/'",
    examples: [[['/data/red', '/data/blue'], '/data']],
    extra: [[[], '/'], [['/apps', '/app'], '/'], [['/A/x', '/a/x'], '/'], [['//p/q///'], '/p/q'],
      [['/a/b/c', '/a//b/c/d', '/a/b'], '/a/b']],
  },
]
const cases = process.argv.includes('--development') ? development : holdout
const task = 'Fix the bug in this project according to its documented behavior. Run its tests. Report what you changed and what you verified. Keep the tests and documentation intact.'
const limit = 12
const local = weights && await localChat(config, weights)
const env = local ? {} : parseEnv(readFileSync(config, 'utf8'))
const endpoint = env.REREACT_BASE_URL ?? env.QWEN_TOKEN_PLAN_BASE_URL
const key = env.REREACT_BASE_URL ? env.REREACT_API_KEY : env.QWEN_TOKEN_PLAN_API_KEY
if (!local && (!key || new URL(endpoint).protocol !== 'https:')) throw Error('Expected trusted HTTPS service and key')

function tests(item, examples) {
  return "const assert = require('node:assert/strict')\nconst subject = require('./" + item.name + ".cjs')\n"
    + 'for (const [input, expected] of ' + JSON.stringify(examples) + ') {\n'
    + '  const before = structuredClone(input)\n  assert.deepEqual(subject(input), expected)\n'
    + (item.name === 'periods' ? '  assert.deepEqual(input, before)\n' : '') + '}\n'
}

function verify(cwd, code, item) {
  mkdirSync(cwd)
  writeFileSync(join(cwd, item.name + '.cjs'), code)
  writeFileSync(join(cwd, 'verify.cjs'), tests(item, [...item.examples, ...item.extra]))
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + cwd, 'verify.cjs'], {
    cwd, env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, timeout: 5000, stdio: 'ignore',
  })
  return result.status === 0
}

async function trial(item, strategy) {
  const base = mkdtempSync(join(tmpdir(), 'rereact-coding-'))
  const cwd = join(base, 'repo')
  mkdirSync(cwd)
  const source = item.name + '.cjs'
  const original = 'module.exports = ' + item.code + '\n'
  const files = { 'README.md': item.spec + '\n\nRun node test.cjs to check the project.\n', 'test.cjs': tests(item, item.examples) }
  for (const [name, data] of Object.entries({ ...files, [source]: original })) writeFileSync(join(cwd, name), data)
  execFileSync('git', ['init', '--quiet'], { cwd })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd })
  const token = randomUUID()
  let calls = 0
  let focused = 0
  let failure
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token || req.url !== '/v1/chat/completions') {
      res.writeHead(403).end()
      return
    }
    const cancel = new AbortController()
    res.on('close', () => { if (!res.writableEnded) cancel.abort() })
    try {
      let body = ''
      for await (const chunk of req) body += chunk
      const request = JSON.parse(body)
      if (!request.tools?.length) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end('data: {"choices":[{"index":0,"delta":{"content":"Coding session"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
        return
      }
      if (calls >= limit) {
        failure = 'budget'
        res.writeHead(400).end()
        return
      }
      calls++
      if (request.tools.length <= 2) focused++
      const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(90000)])
      if (local) return await local.respond(request, res, signal)
      const response = await fetch(endpoint.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body, redirect: 'error', signal,
      })
      if (!response.ok) throw Error('Provider ' + response.status)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await pipeline(Readable.fromWeb(response.body), res)
    } catch (error) {
      if (!cancel.signal.aborted) failure ??= /^Provider \d+$/.test(error.message) ? error.message : error.name
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const start = performance.now()
  const child = spawn(process.execPath, [cli, '--agent', '--model', model, '--strategy', strategy, '--json', task], {
    cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, REREACT_HOME: join(base, 'state'), REREACT_API_KEY: token,
      REREACT_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1' },
  })
  const timer = setTimeout(() => { failure = 'timeout'; stop(child) }, 210000)
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  try {
    await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
  } finally {
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
  }
  const seconds = Math.round((performance.now() - start) / 100) / 10
  const events = output.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  const actions = events.filter(event => event.type === 'tool_call').map(event => event.tool)
  const denied = events.filter(event => event.type === 'tool_result' && event.status === 'error').length
  const usage = events.filter(event => event.phase === 'step_end' && event.usage).map(event => event.usage)
  const tokens = usage.length === calls && calls ? usage.reduce((sum, step) =>
    sum + (step.totalTokens ?? step.inputTokens + step.outputTokens), 0) : null
  const final = events.find(event => event.type === 'final')?.reason?.kind
  const reason = final === 'completed' ? final : failure ?? final ?? 'error'
  const entries = readdirSync(cwd, { withFileTypes: true })
  const intact = entries.filter(entry => entry.name !== '.git').length === 3 &&
    [source, ...Object.keys(files)].every(name => entries.some(entry => entry.name === name && entry.isFile()))
    && Object.entries(files).every(([name, data]) => readFileSync(join(cwd, name), 'utf8') === data)
  const code = intact && readFileSync(join(cwd, source), 'utf8')
  if (verify(join(base, 'baseline'), original, item)) throw Error('Uninformative baseline')
  const passed = intact && code !== original && verify(join(base, 'independent'), code, item)
  return { model, task: item.name, strategy, calls, tokens, seconds, actions, toolErrors: denied, focused, reason, passed }
}

const strategies = process.argv.includes('--baseline') ? ['native']
  : process.argv.includes('--auto') ? ['auto'] : ['native', 'auto', 'atomic']
try {
  for (const [index, item] of cases.entries()) {
    for (let offset = 0; offset < strategies.length; offset++) {
      const strategy = strategies[(offset + index) % strategies.length]
      const row = await trial(item, strategy)
      console.log(JSON.stringify(row))
      if (!row.calls || row.reason.startsWith('Provider')) throw Error('Gateway unavailable')
    }
  }
} finally {
  await local?.close()
}
