import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { localHistory, localServer, sendCompletion } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { dsh } from '../native/run.mjs'
import { hash, lines } from './fix_docs.mjs'
import { cases, prompt } from './loop_cases.mjs'
import { guard, hostConfig, piCli, piGuard, requireHostNode } from './repo_hosts.mjs'

const cli = piCli(resolve('results/pi-control'))
export const sources = ['examples/loop_capture.mjs', 'examples/loop_cases.mjs', 'examples/repo_hosts.mjs',
  'native/local.mjs', 'native/run.mjs', 'native/package-lock.json', 'results/pi-control/package-lock.json',
  guard, piGuard, cli, dsh]
export const keys = cases.flatMap((_, index) => [index + '-dsh', index + '-pi'])
export const fingerprints = paths => Object.fromEntries(paths.map(path => [path, hash(path)]))
export const json = path => JSON.parse(readFileSync(path))

export function candidate(key, response) {
  const [index, host] = key.split('-')
  const task = cases[index]
  const choice = response.choices[0]
  const calls = choice.message.tool_calls
  if (choice.finish_reason !== 'tool_calls' || calls?.length !== 1 || calls[0].function.name !== 'edit') return
  const params = JSON.parse(calls[0].function.arguments)
  const pi = host === 'pi'
  if (pi ? params.path !== task.file || params.edits?.length !== 1 : params.file_path !== task.file) return
  const before = pi ? params.edits[0]?.oldText : params.old_string
  const after = pi ? params.edits[0]?.newText : params.new_string
  if (typeof before !== 'string' || !before.trim() || typeof after !== 'string' || before === after ||
      !task.source.includes(before) || task.source.indexOf(before) !== task.source.lastIndexOf(before)) return
  return { params, code: task.source.replace(before, () => after) }
}

async function hostTrial(directory, key, id, delivery) {
  const [index, host] = key.split('-')
  const task = cases[index], pi = host === 'pi'
  const home = mkdtempSync(join(tmpdir(), 'rr-frozen-'))
  const cwd = join(home, 'project')
  const actions = []
  if (task.locate) actions.push(['grep', { path: 'src', pattern: task.name }])
  actions.push(['read', pi ? { path: task.file } : { file_path: task.file }])
  const checkpoint = actions.length
  if (delivery) actions.push(['edit', delivery.params])
  const requests = []
  let server
  try {
    mkdirSync(join(cwd, 'src'), { recursive: true })
    for (const item of cases) writeFileSync(join(cwd, item.file), item.source)
    server = await localServer({ respond(request, response, signal, settings) {
      localHistory(request.messages)
      const action = actions[requests.length]
      requests.push(request)
      return sendCompletion(request, response, action ? { calls: [{ functionName: action[0], params: action[1] }] } :
        { content: 'End of diagnostic.' }, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, settings, null, {})
    } }, { port: 0 })
    const { env, args } = hostConfig({ home, server, model: 'rereact-local', pi, cli, source: 'src' })
    const transcript = await new Promise((accept, reject) => {
      const child = execFile(process.execPath, args, { cwd, env, timeout: 30000, windowsHide: true },
        (error, out) => error ? reject(Error(key + ' exited ' + error.code)) : accept(out))
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
      child.stdin.end(prompt(task))
    })
    assert.equal(requests.length, actions.length + 1)
    const request = requests[checkpoint]
    assert(request.tools.every(tool => ['read', 'grep', 'edit'].includes(tool.function.name)))
    assert(request.messages.some(message => message.role === 'tool' && JSON.stringify(message).includes(task.source.split('\n')[1].trim())))
    assert(!JSON.stringify(request).includes(server.env.REREACT_API_KEY))
    const path = join(directory, id + '.jsonl')
    writeFileSync(path, transcript, { flag: 'wx' })
    const results = lines(path).filter(event => event.type === (pi ? 'tool_execution_end' : 'tool_result'))
    assert.equal(results.length, actions.length)
    const success = results.map(event => pi ? event.isError === false : event.status === 'completed')
    assert(success.slice(0, checkpoint).every(Boolean))
    const actual = item => readFileSync(join(cwd, item.file), 'utf8').replaceAll('\r\n', '\n')
    assert(cases.every(item => item === task || actual(item) === item.source))
    if (delivery) return { id, transcript: hash(path), applied: success.at(-1) && actual(task) === delivery.code,
      actual: digest(actual(task)) }
    assert.equal(actual(task), task.source)
    const input = join(directory, key + '.json')
    save(input, request)
    return { key, transcript: hash(path), request: hash(input) }
  } finally {
    await server?.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}

export function validateCapture(directory) {
  const capture = json(join(directory, 'capture.json'))
  assert.deepEqual(capture.sources, fingerprints(sources))
  assert.deepEqual(capture.rows.map(row => row.key), keys)
  for (const row of capture.rows) {
    assert.equal(row.request, hash(join(directory, row.key + '.json')))
    assert.equal(row.transcript, hash(join(directory, row.key + '.jsonl')))
  }
  return capture.rows
}

export async function applyEdits(directory, events) {
  const deliveries = new Map()
  for (const row of events) {
    const edit = candidate(row.key, row.response)
    if (!edit) continue
    const id = digest(JSON.stringify([row.key, edit.params]))
    if (deliveries.has(id)) continue
    const result = await hostTrial(directory, row.key, id, edit)
    deliveries.set(id, result)
    console.log(row.key, id.slice(0, 8), result.applied)
  }
  save(join(directory, 'deliveries.json'), [...deliveries.values()])
}

if (import.meta.main) {
  requireHostNode()
  const directory = resolve(process.argv[2])
  mkdirSync(directory)
  const frozen = fingerprints(sources)
  const rows = []
  for (const key of keys) {
    rows.push(await hostTrial(directory, key, key))
    console.log(key, 'captured')
  }
  assert.deepEqual(frozen, fingerprints(sources))
  save(join(directory, 'capture.json'), { sources: frozen, rows })
}
