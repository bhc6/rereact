#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'
import { digest, integer, save } from './policy.mjs'
import { dsh, execute, profile, settings, setup, stop } from './run.mjs'
import { transfer } from './workspace.mjs'

const help = [
  'rereact-dsh [--cwd DIR] [--calls 16] [--parallel 2] [--json] "task"',
  '  --web [--no-open] [--port N]   start the local DSH Web session panel',
  '  --env FILE --model ID      use REREACT_BASE_URL + REREACT_API_KEY or Qwen token plan',
  '  --resume SESSION           continue a read-only DSH session in this directory',
  '  --print-patch              print the read-only DSH headless profile overlay',
  '  --single                   disable investigations for a single-session baseline',
  '  --edit PATH --check CMD    work on a private copy of tracked files, repeat --edit as needed',
  '  --apply RUN                apply a reviewed, verified patch',
  '  --undo RUN                 revert a matching applied patch',
  'Without --edit, tools are read-only. DSH credentials are inherited unless a provider is specified.',
].join('\n')

async function serve(root, home, values, env, signal) {
  setup(root, home)
  if (values.model) profile(settings(values), values.model, env)
  const port = values.port === undefined ? 0 : integer(values.port, 0, 65535)
  const file = join(home, 'web-' + randomUUID() + '.yml')
  const config = { ...settings(values), root, home, model: values.model }
  const name = fileURLToPath(new URL('./web.mjs', import.meta.url))
  save(file, [{ insert: [{ id: 'rereact-panel', name, config }] }])
  const args = [dsh, 'web', '--patch', file, '--host', '127.0.0.1', '--port', String(port)]
  if (values['no-open']) args.push('--no-open')
  const child = spawn(process.execPath, args, {
    cwd: root, windowsHide: true, stdio: 'inherit',
    env: { ...env, DSH_HOME: join(home, 'web-' + digest(root).slice(0, 20)), DSH_TELEMETRY_DISABLED: '1' },
  })
  signal.addEventListener('abort', () => stop(child), { once: true })
  const code = await new Promise((resolveExit, reject) => {
    child.once('error', reject)
    child.once('close', resolveExit)
  }).finally(() => unlinkSync(file))
  if (code !== 0 && !signal.aborted) throw Error('DSH Web exited with ' + code)
}

async function main() {
  const string = { type: 'string' }
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    cwd: string, env: string, model: string, calls: string, parallel: string, resume: string,
    check: string, edit: { ...string, multiple: true }, apply: string, undo: string,
    single: { type: 'boolean' }, json: { type: 'boolean' },
    web: { type: 'boolean' }, port: string, 'no-open': { type: 'boolean' },
    'print-patch': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return console.log(help)
  const [major, minor, patch] = process.versions.node.split('.').map(Number)
  if (!(major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
    || (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))))
    throw Error('This DSH release requires Node ^24.22.3 or >=26.13.1')
  const root = realpathSync.native(resolve(values.cwd ?? '.'))
  const home = resolve(process.env.REREACT_HOME ?? join(homedir(), '.rereact', 'native'))
  const operation = values.apply ?? values.undo
  if (operation !== undefined) {
    if (!/^[0-9a-f-]{36}$/.test(operation) || positionals.length ||
      Object.keys(values).some(key => !['cwd', values.apply ? 'apply' : 'undo'].includes(key))) throw Error(help)
    transfer(root, join(home, operation), Boolean(values.undo))
    return console.log(values.undo ? 'Reverted' : 'Applied', operation)
  }
  const editable = values.edit ?? []
  const writing = editable.length > 0
  const task = positionals.join(' ').trim()
  if (!values.web && (values.port !== undefined || values['no-open'])) throw Error(help)
  if (values.web) {
    if (task || values.resume || values.json || values['print-patch'] || writing !== Boolean(values.check?.trim()))
      throw Error(help)
  } else if (values['print-patch']) {
    if (task || writing || values.resume || values.check || values.env) throw Error(help)
  } else if (!task || writing !== Boolean(values.check?.trim()) || (writing && values.resume)) throw Error(help)
  if (values.resume && !/^session-[a-f0-9-]{36}$/.test(values.resume)) throw Error('Invalid session ID')
  const env = { ...process.env }
  if (values.env) {
    const parsed = parseEnv(readFileSync(values.env, 'utf8'))
    for (const key of ['REREACT_BASE_URL', 'REREACT_API_KEY', 'QWEN_TOKEN_PLAN_BASE_URL', 'QWEN_TOKEN_PLAN_API_KEY', 'DEEPSEEK_API_KEY'])
      if (parsed[key]) env[key] = parsed[key]
  }
  if (values['print-patch']) return console.log(JSON.stringify(profile(settings(values), values.model, env), null, 2))
  const control = new AbortController()
  const cancel = () => control.abort()
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  if (values.web) return serve(root, home, values, env, control.signal)
  const { result, changes } = await execute({
    root, home, task, values, env, signal: control.signal, onStart: id => console.error('ReReAct run', id),
  })
  if (values.json) return console.log(JSON.stringify(result))
  console.log(result.text)
  if (changes) process.stdout.write(changes)
  console.error(result.status, result.session, result.calls, 'calls,', result.tokens, 'reported tokens')
}

main().catch(error => {
  console.error('rereact-dsh:', error.message)
  process.exitCode = 1
})
