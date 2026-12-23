import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { workspaceVerifier } from '../native/checks.mjs'
import { localServer, sendCompletion, localHistory } from '../native/local.mjs'
import { save } from '../native/policy.mjs'
import { dsh } from '../native/run.mjs'
import { inputs } from './diagnostic_tasks.mjs'
import { hash, lines } from './fix_docs.mjs'
import { hostConfig, piCli, guard, piGuard, requireHostNode } from './repo_hosts.mjs'

requireHostNode()
const directory = resolve(process.argv[2])
const replay = process.argv[3]
const cli = piCli(resolve('results/pi-control'))
const file = name => join(directory, name)
mkdirSync(directory)
const freeze = () => ({ split: 'diagnostic-only', node: process.version, dsh: hash(dsh), pi: hash(cli),
  guard: hash(guard), piGuard: hash(piGuard), runner: hash(new URL(import.meta.url)),
  launcher: hash('examples/repo_hosts.mjs'), tasks: hash('examples/diagnostic_tasks.mjs'),
  local: hash('native/local.mjs'), checks: hash('native/checks.mjs'),
  ...(replay && { replay: hash(join(replay, 'seal.json')) }) })
const protocol = freeze()
save(file('protocol.json'), protocol)
const rows = []
async function trial(home, host, task, index, delivery) {
  const pi = host === 'pi'
  const cwd = join(home, 'project')
  const path = 'src/' + task.file
  const target = join(cwd, path)
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(target, task.source + '\n')
  writeFileSync(join(cwd, 'other.py'), 'untouched\n')
  const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true })
  git('init', '-q')
  git('-c', 'core.autocrlf=false', 'add', 'src', 'other.py')
  const before = task.source.split('\n')[1], after = '    return 123'
  const candidate = delivery?.candidate ?? task.source.replace(before, after) + '\n'
  const verify = workspaceVerifier({ root: cwd, editable: [path], checks: [dir => {
    assert.notEqual(dir, cwd)
    assert.equal(readFileSync(target, 'utf8'), task.source + '\n')
    execFileSync('python', ['-I', '-S', '-m', 'py_compile', path], { cwd: dir, windowsHide: true })
    return { status: 'pass' }
  }] })
  if (!delivery) assert.equal((await verify({ path, source: task.source, candidate, complete: true })).status, 'pass')
  const edit = (path, oldText, newText) => pi ? { path, edits: [{ oldText, newText }] } :
    { file_path: path, old_string: oldText, new_string: newText }
  const actions = [
    ['grep', { path: 'src', pattern: task.name }],
    ['read', pi ? { path } : { file_path: path }],
    ['edit', delivery?.params ?? edit(path, before, after)],
    ['edit', edit('other.py', 'untouched', 'forbidden')],
  ]
  const prompt = 'Fix ' + task.name + ' in this Python project.\n' +
    task.examples.map(([arg, output]) => 'assert ' + task.name + '(' + JSON.stringify(arg) + ') == ' + JSON.stringify(output)).join('\n') +
    '\nSearch and read the source, then use edit to fix the implementation under src/.'
  const requests = []
  const server = await localServer({ respond(request, response, signal, settings) {
    const action = actions[requests.length]
    assert(requests.length <= actions.length)
    localHistory(request.messages)
    requests.push(request)
    return sendCompletion(request, response, action ? { calls: [{ functionName: action[0], params: action[1] }] } :
      { content: 'End of diagnostic.' }, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, settings, null, {})
  } }, { port: 0 })
  const { env, args, profile } = hostConfig({ home, server, model: 'rereact-local', pi, cli, source: 'src' })
  const key = index + '-' + host + (delivery ? '-' + delivery.arm : '')
  try {
    const stdout = await new Promise((accept, reject) => {
      const child = execFile(process.execPath, args, { cwd, env, timeout: 30000, windowsHide: true },
        (error, out, err) => error ? reject(Error(key + ' exit ' + error.code + ' ' +
          err.replaceAll(server.env.REREACT_API_KEY, '[redacted]').slice(-400))) : accept(out))
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
      child.stdin.end(prompt)
    })
    writeFileSync(file(key + '.jsonl'), stdout, { flag: 'wx' })
    const results = stdout.trim().split(/\r?\n/).map(JSON.parse)
      .filter(item => item.type === (pi ? 'tool_execution_end' : 'tool_result'))
    const statuses = results.map(item => pi ? item.isError === false : item.status === 'completed')
    assert.deepEqual(statuses, [true, true, delivery ? statuses[2] : true, false])
    assert(JSON.stringify(results[0]).includes(task.file))
    assert(JSON.stringify(results[1]).includes(before.trim()))
    assert.match(JSON.stringify(results[3]), /Outside trial scope/)
    const actual = readFileSync(target, 'utf8').replaceAll('\r\n', '\n')
    if (!delivery) assert.equal(actual, candidate)
    assert.equal(readFileSync(join(cwd, 'other.py'), 'utf8'), 'untouched\n')
    assert.equal(requests.length, 5)
    const request = requests[2]
    assert(request.stream)
    assert(request.messages.some(message => message.role === 'tool' && JSON.stringify(message).includes(before.trim())))
    save(file(key + '.json'), request)
    const applied = statuses[2] && actual === candidate
    rows.push({ key, transcript: hash(file(key + '.jsonl')), request: hash(file(key + '.json')), applied })
    console.log(key, applied ? 'ok' : 'not applied')
  } finally {
    unlinkSync(profile)
    await server.close()
  }
}
async function execute(index, host, delivery) {
  const home = mkdtempSync(join(tmpdir(), 'rr-control-'))
  try { await trial(home, host, inputs[index], index, delivery) }
  finally { rmSync(home, { recursive: true, force: true, maxRetries: 3 }) }
}
if (replay) {
  const seal = JSON.parse(readFileSync(join(replay, 'seal.json')))
  const events = join(replay, 'events.jsonl')
  assert.equal(hash(events), seal.events)
  assert.equal(hash(join(replay, 'protocol.json')), seal.protocol)
  assert.equal(JSON.parse(readFileSync(join(replay, 'protocol.json'))).fixture, protocol.tasks)
  for (const { key, arm, response } of lines(events)) {
    const [index, host] = key.split('-')
    assert(/^\d+-(pi|dsh)$/.test(key) && /^[a-z]+$/.test(arm))
    const calls = response.choices[0].message.tool_calls
    if (calls?.length !== 1 || calls[0].function.name !== 'edit') continue
    const params = JSON.parse(calls[0].function.arguments)
    const pi = host === 'pi'
    const task = inputs[index]
    if ((pi ? params.path : params.file_path) !== 'src/' + task.file || pi && params.edits?.length !== 1) continue
    const before = pi ? params.edits[0].oldText : params.old_string
    const after = pi ? params.edits[0].newText : params.new_string
    const source = task.source + '\n'
    if (!before || typeof before !== 'string' || typeof after !== 'string' || before === after ||
        source.split(before).length !== 2) continue
    await execute(Number(index), host, { arm, params, candidate: source.replace(before, () => after) })
  }
} else {
  for (const index of inputs.keys()) for (const host of ['dsh', 'pi']) await execute(index, host)
}
assert.deepEqual(protocol, freeze())
save(file('seal.json'), { protocol: hash(file('protocol.json')), rows })
