import { randomUUID } from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseEnv } from 'node:util'
import { deserialize } from 'node:v8'
import { stop } from '../native/run.mjs'
import { localChat } from '../native/local.mjs'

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
const fresh = [
  {
    name: 'balance',
    spec: 'Return the sum of the absolute values of the negative numbers in an array of signed integers. Zero and positive numbers contribute nothing.',
    code: 'amounts => amounts.reduce((sum, amount) => sum + amount, 0)',
    examples: [[[4, -3, 2, -6], 9]],
    extra: [[[], 0], [[0, 4, 5], 0], [[-2, -2, 3], 4], [[-1, 2, 0, -4], 5]],
  },
  {
    name: 'duration',
    spec: 'Convert nonnegative integer seconds into a string of total minutes followed by a colon and exactly two digits for the remaining seconds. Do not wrap at an hour.',
    code: "seconds => String(seconds / 60) + ':00'",
    examples: [[65, '1:05']],
    extra: [[0, '0:00'], [59, '0:59'], [3601, '60:01'], [125, '2:05'], [6000, '100:00']],
  },
  {
    name: 'events',
    spec: 'Collapse each consecutive run of equal strings into a single copy. Keep non-adjacent duplicates in order. Do not change the input.',
    code: 'items => Array.from(new Set(items))',
    examples: [[['a', 'a', 'b', 'a'], ['a', 'b', 'a']]],
    extra: [[[], []], [['', '', 'x', ''], ['', 'x', '']], [['X', 'x', 'x'], ['X', 'x']], [['y', 'y', 'y'], ['y']]],
  },
  {
    name: 'median',
    spec: 'Return the numeric median of a list of finite numbers, averaging the two central values when the length is even. Return null for an empty list. Leave the input unchanged.',
    code: 'values => values[Math.floor(values.length / 2)]',
    examples: [[[1, 8, 3], 3]],
    extra: [[[], null], [[-1, 8, 7, 2], 4.5], [[32, 2, 10], 10], [[1, 1], 1]],
  },
]
const transfer = [
  {
    name: 'batches',
    spec: 'Return the minimum number of boxes needed for a nonnegative integer count of items. Each box holds at most 12 items. Zero items need zero boxes.',
    code: 'count => Math.floor(count / 12)',
    examples: [[13, 2]],
    extra: [[0, 0], [1, 1], [12, 1], [36, 3], [121, 11]],
  },
  {
    name: 'initials',
    spec: 'Given a name in ASCII, return the uppercase first character of each whitespace-separated word, concatenated. Ignore surrounding and repeated whitespace.',
    code: "name => name.slice(0, 1)",
    examples: [['Ada Lovelace', 'AL']],
    extra: [['', ''], ['   ', ''], ['  al   bo  cy ', 'ABC'], ['one', 'O'], ['abc\tde\nxy', 'ADX']],
  },
  {
    name: 'rotate',
    spec: 'Move the first element of the array to the end. Return the resulting array without changing the original. Empty arrays stay empty.',
    code: 'values => values.slice(1)',
    examples: [[[5, 7, 1], [7, 1, 5]]],
    extra: [[[], []], [[0], [0]], [[null, 1], [1, null]], [[2, 2, 3, 2], [2, 3, 2, 2]]],
  },
  {
    name: 'peaks',
    spec: 'Return the indices of all interior elements of the integer array that are strictly larger than both immediate neighbors. Preserve index order.',
    code: 'samples => samples.filter(value => value > 0)',
    examples: [[[1, 7, 3], [1]]],
    extra: [[[], []], [[3, 2], []], [[5, 5, 4, 1], []], [[-9, -3, -4, 0, -1], [1, 3]], [[9, 1, 8, 1, 9], [2]]],
  },
  {
    name: 'backlog',
    spec: 'Each record has a boolean done field and an integer priority. Return the id of the first unfinished record with the highest priority, or null if none are unfinished.',
    code: 'records => records[0]?.id ?? null',
    examples: [[[{ id: 1, done: true, priority: 5 }, { id: 2, done: false, priority: 3 }], 2]],
    extra: [[[], null], [[{ id: 0, done: true, priority: 0 }], null],
      [[{ id: 0, done: false, priority: -2 }, { id: 3, done: false, priority: -2 }], 0],
      [[{ id: 1, done: false, priority: 2 }, { id: 2, done: false, priority: 4 }, { id: 3, done: true, priority: 6 }], 2]],
  },
  {
    name: 'gaps',
    spec: 'Return the largest absolute difference between consecutive numbers in the given order. Return zero when there are fewer than two numbers.',
    code: 'values => Math.max(...values) - Math.min(...values)',
    examples: [[[1, 4, 9], 5]],
    extra: [[[], 0], [[-7], 0], [[5, 5, 5], 0], [[7, -3, -5], 10], [[0, -5, -8, -10], 5]],
  },
]
const independent = [
  {
    name: 'clamp',
    spec: 'Clamp an integer percentage into the inclusive range from 0 to 100. Keep values already within the range unchanged.',
    code: 'function clamp(percent) { return Math.min(100, percent) }',
    examples: [[-5, 0], [51, 51]],
    extra: [[0, 0], [-120, 0], [100, 100], [101, 100], [99, 99]],
  },
  {
    name: 'suffix',
    spec: 'Return the text after the last colon, leaving spaces and letter case unchanged. If there is no colon return the original string.',
    code: "text => text.split(':')[0]",
    examples: [['team:alpha:Blue', 'Blue'], ['ok', 'ok']],
    extra: [['', ''], ['x:', ''], [':hello', 'hello'], ['group: A B ', ' A B '], ['x::0', '0']],
  },
  {
    name: 'nonzero',
    spec: 'Count how many nonzero integers occur in the input array. Count negative numbers and duplicates too. Never mutate the input.',
    code: 'function count(values) { return values.filter(n => n > 0).length }',
    examples: [[[1, -1, 0, 2], 3], [[0, 0], 0]],
    extra: [[[], 0], [[-3, -3, -3], 3], [[0, -1, 0, -1, 1], 3], [[3], 1]],
  },
  {
    name: 'year',
    spec: 'Given a positive integer year return a boolean indicating whether it is a Gregorian leap year. It must be divisible by four and must also be either not divisible by 100 or divisible by 400.',
    code: 'year => year % 4 === 0',
    examples: [[1900, false], [2024, true]],
    extra: [[2000, true], [2025, false], [2100, false], [4, true], [2400, true]],
  },
  {
    name: 'swap',
    spec: 'Return a copy of the array with the first and last items exchanged. Leave all interior items in their original positions. Keep empty arrays and singletons unchanged. Do not mutate the input.',
    code: 'function swap(items) { return items.slice().reverse() }',
    examples: [[[1, 2, 3, 4], [4, 2, 3, 1]], [[], []]],
    extra: [[[0], [0]], [[null, 2], [2, null]], [['a', 'b', 'c', 'd', 'e'], ['e', 'b', 'c', 'd', 'a']]],
  },
  {
    name: 'discount',
    spec: 'Compute the final price in integer cents. Give a 10 percent discount if the original price is at least 1000 cents. Round the discounted price down. Return the original price below the threshold.',
    code: 'cents => Math.floor(cents * 0.9)',
    examples: [[500, 500], [2000, 1800]],
    extra: [[0, 0], [999, 999], [1000, 900], [1001, 900], [1039, 935]],
  },
]
const blind = process.argv.includes('--independent')
const held = blind || process.argv.includes('--transfer')
const paired = held || process.argv.includes('--grounding')
const cases = blind ? independent : held ? transfer : process.argv.includes('--development') ? development : paired ? fresh : holdout
const preserve = new Set(['periods', 'events', 'median', 'rotate', 'nonzero', 'swap'])
const task = 'Fix the bug in this project according to its documented behavior. Run its tests. Report what you changed and what you verified. Keep the tests and documentation intact.'
const limit = Number(process.argv.find(value => value.startsWith('--limit='))?.slice(8) ?? 12)
if (!Number.isInteger(limit) || limit < 1 || limit > 256) throw Error('Expected --limit=1..256')
const local = weights && await localChat(config, weights)
const env = local ? {} : parseEnv(readFileSync(config, 'utf8'))
const endpoint = env.REREACT_BASE_URL ?? env.QWEN_TOKEN_PLAN_BASE_URL
const key = env.REREACT_BASE_URL ? env.REREACT_API_KEY : env.QWEN_TOKEN_PLAN_API_KEY
if (!local && (!key || new URL(endpoint).protocol !== 'https:')) throw Error('Expected trusted HTTPS service and key')

function tests(item, examples) {
  return "const assert = require('node:assert/strict')\nconst subject = require('./" + item.name + ".cjs')\n"
    + 'for (const [input, expected] of ' + JSON.stringify(examples) + ') {\n'
    + '  const before = structuredClone(input)\n  assert.deepEqual(subject(input), expected)\n'
    + (preserve.has(item.name) ? '  assert.deepEqual(input, before)\n' : '') + '}\n'
}

function verify(cwd, code, item) {
  mkdirSync(cwd)
  writeFileSync(join(cwd, item.name + '.cjs'), code)
  const runner = [
    "const { serialize } = require('node:v8')",
    "const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))",
    "const subject = require('./" + item.name + ".cjs')",
    "process.stdout.write(serialize([subject(input), input]))",
  ].join('\n')
  return [...item.examples, ...item.extra].every(([input, expected]) => {
    const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + cwd, '-e', runner], {
      cwd, env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, timeout: 5000,
      input: JSON.stringify(input), maxBuffer: 128 * 1024,
    })
    if (result.status !== 0 || !result.stdout.length) return false
    try {
      const [actual, after] = deserialize(result.stdout)
      return isDeepStrictEqual(actual, expected) &&
        (!preserve.has(item.name) || isDeepStrictEqual(after, input))
    } catch {
      return false
    }
  })
}

async function trial(item, strategy) {
  const base = mkdtempSync(join(tmpdir(), 'rereact-coding-'))
  const cwd = join(base, 'repo')
  mkdirSync(cwd)
  const source = item.name + '.cjs'
  const original = 'module.exports = ' + item.code + '\n'
  const testFile = held ? 'spec-' + item.name + '.cjs' : 'test.cjs'
  const files = { 'README.md': item.spec + '\n\nRun node ' + testFile + ' to check the project.\n',
    [testFile]: tests(item, item.examples) }
  for (const [name, data] of Object.entries({ ...files, [source]: original })) writeFileSync(join(cwd, name), data)
  execFileSync('git', ['init', '--quiet'], { cwd })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd })
  const token = randomUUID()
  let calls = 0
  let focused = 0
  let splits = 0
  let depth = 0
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
      if (local) {
        const last = request.messages.at(-1)
        if (last.role === 'user') {
          const note = Array.isArray(last.content) ? last.content.at(-1)?.text : last.content
          depth = Math.max(depth, Number(/^Focused step at depth (\d+)/.exec(note)?.[1] ?? 0))
        }
        return await local.respond(request, res, signal, { ground: paired && strategy !== 'native',
          recursive: strategy !== 'flat' })
      }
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
  const child = spawn(process.execPath, [cli, '--agent', '--model', model, '--strategy',
    strategy === 'flat' ? 'native' : strategy, '--json', task], {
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
  const results = new Map(events.filter(event => event.type === 'tool_result').map(event => [event.callId, event]))
  let edits = 0
  let checks = 0
  let checked = false
  let reads = 0
  for (const call of events.filter(event => event.type === 'tool_call')) {
    const result = results.get(call.callId)
    if (result?.status !== 'completed') continue
    if (call.tool === 'rereact_split' && call.input.steps?.length) splits++
    if (call.tool === 'read') reads++
    if (['edit', 'write', 'apply_patch'].includes(call.tool)) {
      edits++
      checked = false
    }
    if (edits && ['pwsh', 'bash'].includes(call.tool) &&
        call.input.command?.trim().replace(/^node \.[/\\]/, 'node ') === 'node ' + testFile) {
      checks++
      checked = !/\[exit code: -?[1-9]\d*\]|AssertionError|timed out|aborted/i.test(result.result)
    }
  }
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
  return { model, task: item.name, strategy, limit, calls, tokens, seconds, actions, toolErrors: denied, focused,
    splits, depth, reads, edits, checks, checked, reason, passed,
    delivered: passed && checked && reason === 'completed' }
}

const strategies = process.argv.includes('--baseline') ? ['native']
  : process.argv.includes('--auto') ? ['auto'] : paired && local ? ['native', 'flat', 'auto'] : ['native', 'auto', 'atomic']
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
